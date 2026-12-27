/**
 * Human-in-the-loop and external-system approval gates for extension lifecycle actions.
 *
 * A gate is consulted before a lifecycle action reaches the upstream manager, so
 * an install can require an approval before a single byte is downloaded and a
 * rolling update can wait for an external change-management system. The gate is
 * a port: a deployment injects an implementation that answers `allow`, `deny`
 * or `pending`, and `pending` opens an approval record that a human or another
 * system later approves or rejects through the control routes.
 *
 * `createWebhookExtensionGate` is the built-in HTTP adapter: it POSTs the
 * approval request as JSON to an external system and reads its decision back.
 * Transport failures, non-2xx answers and malformed decisions are thrown as
 * gate errors and surface as `E_EXTENSION_APPROVAL_GATE_FAILED`, so a gate that
 * cannot answer never silently lets an action through.
 *
 * The ledger keeps approval records in insertion order. When it reaches its
 * record cap the oldest already-decided or expired record is evicted; a ledger
 * full of pending approvals refuses a new request with
 * `E_EXTENSION_APPROVAL_LIMIT` rather than dropping a decision that has not
 * happened yet. A pending request older than the configured TTL projects as
 * `expired`, so an approver cannot act on a request that waited past its change
 * window; approve and reject answer `409 E_EXTENSION_APPROVAL_STATE` with
 * `context.state` set to `expired`.
 *
 * Governance is configured on the same record: `requiredApprovals` freezes the
 * quorum a request must collect, `approvers` narrows who may decide at all and
 * `forbidSelfApproval` keeps the requester from approving its own request. A
 * gated request with a quorum above one collects one signature per distinct
 * actor and stays `pending` until the quorum is met; a reject is immediate and
 * one vote vetoes. Every approval carries its collected signatures, so a
 * restart keeps both partial quorums and the complete audit trail.
 *
 * Named approver groups may reference other groups (`@name`), so roles can be
 * composed without repeating actor lists. Groups are expanded recursively with
 * cycle, unknown-reference and size checks, and policies can be shared through
 * named templates bound to slots: a slot mapped to a template resolves its
 * actions from that template's defaults and per-action overrides, while
 * unmapped slots keep the deployment-wide defaults and policies.
 *
 * A pending approval can be reminded through the gate's optional `remind`
 * port. The built-in webhook gate POSTs the same request JSON with reminder
 * headers, an optional periodic reminder re-sends overdue requests up to a
 * bounded attempt count, and the control API can trigger one manually. Each
 * delivered reminder is counted on the record.
 *
 * Approval policy can be routed dynamically: `roles` declares inheritable roles
 * that resolve alongside groups, and ordered `routing` rules match a request's
 * slot, action, version or requester to a template before slot bindings apply.
 * When a reminder budget is exhausted, a configured `escalateTo` template takes
 * over the pending record through the gate's `escalate` port: its quorum can
 * only rise, its TTL starts a fresh window at the escalation time, and the
 * control API can also escalate one record manually. `escalationChain` turns
 * the single hand-off into ordered levels: each level grants the same reminder
 * budget again before advancing to the next template, the record stamps its
 * escalation count, and the chain stops once its last template is active.
 * `levels` overlays per-level cadence and policy on the chain: each escalation
 * level may override `intervalMs`, `maxAttempts`, `ttlMs` and
 * `requiredApprovals`, and `escalateAfterMs` gates entry on the request's age;
 * the reminder timer ticks at the smallest configured interval so faster
 * levels are not held back by the base cadence.
 *
 * When a ledger file is configured, every mutation is written through an
 * atomically replaced JSON document before memory changes, so a restart keeps
 * pending requests and the full decision history. A missing file starts an
 * empty ledger; a file that is unreadable, malformed or holds an invalid record
 * fails startup with `E_EXTENSION_APPROVAL_STORE_FAILED` or
 * `E_EXTENSION_APPROVAL_STORE_CORRUPT` rather than silently forgetting which
 * actions were approved. Schemas 1 through 9 still load; a schema-1 single
 * decision is projected into one signature, schema-5 escalations count as level
 * one, schema-6 ledgers lack alarm delivery markers, schema-7 ledgers lack
 * alarm retry state, schema-8 ledgers lack alarm acknowledgements and snooze
 * windows and schema-9 ledgers lack the bounded alarm activity timeline; the
 * next write upgrades the file to the current schema.
 *
 * An alarm that fails records its retry on the ledger: the attempt count grows
 * inside the deadline window, the next attempt waits for an exponential backoff
 * and the window stops retrying once its attempt budget is spent. A restart
 * continues the budget from the stored state instead of starting over. An
 * operator can acknowledge a delivered window once, or snooze an undelivered
 * window for a bounded duration; snoozes suppress delivery until they elapse
 * and both records are keyed by the deadline window, so decisions, escalations,
 * deliveries and expiry projections drop stale entries.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError, isNovaErrorCode, type NovaErrorCode } from '../errors.ts';
import type { ExtensionLifecycleAction } from '@agentix-e/db-node/extension';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';
import { EXTENSION_SLOT_IDS } from './extension-upgrades.ts';
import { EXTENSION_VERSION_PATTERN } from './upgrade-lease.ts';
import {
  ExtensionApprovalAlarmOutbox,
  type ExtensionApprovalAlarmOutboxEntry,
} from './extension-alarm-outbox.ts';
import {
  ExtensionApprovalAlarmStream,
  type ExtensionApprovalAlarmEventInput,
} from './extension-alarm-stream.ts';

export type { ExtensionLifecycleAction } from '@agentix-e/db-node/extension';

/** Every lifecycle action a gate can intercept, in upstream spelling. */
export const EXTENSION_LIFECYCLE_ACTIONS: readonly ExtensionLifecycleAction[] = Object.freeze([
  'install',
  'load',
  'start',
  'stop',
  'unload',
  'restart',
  'uninstall',
  'rollingUpdate',
]);

/** Timeout the built-in webhook gate uses when none is configured. */
export const DEFAULT_EXTENSION_APPROVAL_TIMEOUT_MS = 10_000;

/** Largest timeout the built-in webhook gate accepts. */
export const MAX_EXTENSION_APPROVAL_TIMEOUT_MS = 60_000;

/** Largest number of approval records one node keeps in its ledger. */
export const MAX_EXTENSION_APPROVAL_RECORDS = 500;

/** File inside `dataDir` holding the durable approval ledger. */
export const EXTENSION_APPROVAL_FILE = 'extension-approvals.json';

/** Schema version written to a ledger file. */
export const EXTENSION_APPROVAL_STORE_SCHEMA = 11;

/** Oldest ledger schema still accepted on read; schema 1 records gain a derived single signature. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA = 1;

/** Schema 2 ledgers lack per-record TTLs and read with the ledger default. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V2 = 2;

/** Schema 3 ledgers lack reminder counters and read with none recorded. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V3 = 3;

/** Schema 4 ledgers lack escalation stamps and read with none recorded. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V4 = 4;

/** Schema 5 ledgers lack an escalation count and read stamped escalations as level one. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V5 = 5;

/** Schema 6 ledgers lack alarm delivery markers and read with none recorded. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V6 = 6;

/** Schema 7 ledgers lack alarm retry state and read with no attempts recorded. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V7 = 7;

/** Schema 8 ledgers lack alarm acknowledgements and snooze windows and read with neither recorded. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V8 = 8;

/** Schema 9 ledgers lack the bounded alarm activity timeline and read with none recorded. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V9 = 9;

/** Schema 10 ledgers hold an unsequenced alarm activity timeline; reads number entries oldest first. */
const LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V10 = 10;

/** How long a pending approval stays actionable when no TTL is configured. */
export const DEFAULT_EXTENSION_APPROVAL_TTL_MS = 86_400_000;

/** Shortest pending-approval TTL a deployment may configure. */
export const MIN_EXTENSION_APPROVAL_TTL_MS = 1_000;

/** Longest pending-approval TTL a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_TTL_MS = 604_800_000;

/** Default lead time before a deadline at which a pending approval counts as near due. */
export const DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS = 300_000;

/** Longest lead time before a deadline that a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_NEAR_DUE_MS = MAX_EXTENSION_APPROVAL_TTL_MS;

/** Smallest number of distinct approvals a gated action can require. */
export const MIN_EXTENSION_APPROVAL_QUORUM = 1;

/** Largest number of distinct approvals a gated action can require. */
export const MAX_EXTENSION_APPROVAL_QUORUM = 5;

/** Longest approver allowlist a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_APPROVERS = 64;

/** Most named approver groups an approval policy may define. */
export const MAX_EXTENSION_APPROVAL_GROUPS = 32;

/** Most named approval templates a deployment may define. */
export const MAX_EXTENSION_APPROVAL_TEMPLATES = 16;

/** Most named approver roles a deployment may define. */
export const MAX_EXTENSION_APPROVAL_ROLES = 16;

/** Most conditional approval routing rules a deployment may define. */
export const MAX_EXTENSION_APPROVAL_ROUTES = 32;

/** Longest ordered escalation chain a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN = 8;

/** Largest minimum request age a level may require before escalation, in milliseconds. */
export const MAX_EXTENSION_APPROVAL_ESCALATION_AFTER_MS = MAX_EXTENSION_APPROVAL_TTL_MS;

/** Default interval between reminders for one overdue pending approval. */
export const DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS = 300_000;

/** Shortest reminder interval a deployment may configure. */
export const MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS = 100;

/** Longest reminder interval a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS = 86_400_000;

/** Default number of automatic reminders a request may receive. */
export const DEFAULT_EXTENSION_APPROVAL_REMIND_ATTEMPTS = 3;

/** Smallest automatic reminder budget. */
export const MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS = 1;

/** Largest automatic reminder budget. */
export const MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS = 10;

/** Largest reminder counter a stored record may carry. */
const MAX_STORED_APPROVAL_REMINDERS = 1_000;

/** Largest failed alarm attempt counter a stored record may carry. */
const MAX_STORED_APPROVAL_ALARM_ATTEMPTS = 1_000;

/** Longest a shared approval-ledger mutation waits for its lock when none is configured. */
export const DEFAULT_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS = DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;

/** Longest approval-ledger lock wait a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS = MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;

/** Age after which a leftover approval-ledger lock is reclaimed when none is configured. */
export const DEFAULT_EXTENSION_APPROVAL_LOCK_STALE_MS = DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS;

/** Oldest approval-ledger lock age a deployment may configure before reclaiming it. */
export const MAX_EXTENSION_APPROVAL_LOCK_STALE_MS = MAX_EXTENSION_LEDGER_LOCK_STALE_MS;

/** Default interval between approval SLA alarm scans. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_INTERVAL_MS = 30_000;

/** Shortest approval SLA alarm scan interval a deployment may configure. */
export const MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS = 100;

/** Longest approval SLA alarm scan interval a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS = 3_600_000;

/** Default failed-delivery budget per alarm window. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS = 3;

/** Smallest failed-delivery budget per alarm window a deployment may configure. */
export const MIN_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS = 1;

/** Largest failed-delivery budget per alarm window a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS = 10;

/** Default base delay before retrying a failed alarm. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_BACKOFF_MS = 1_000;

/** Longest base delay before retrying a failed alarm a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS = 3_600_000;

/** Shortest duration an approval alarm snooze may suppress delivery for. */
export const MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS = 1;

/** Longest duration an approval alarm snooze may suppress delivery for. */
export const MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS = MAX_EXTENSION_APPROVAL_TTL_MS;

/** Default snooze duration applied when a request omits `snoozeMs`. */
export const DEFAULT_EXTENSION_APPROVAL_ALARM_SNOOZE_MS = 300_000;

/** Largest number of recurring quiet windows a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_QUIET_WINDOWS = 16;

/** Largest number of alarm activity entries a ledger retains, oldest evicted first. */
export const MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY = 500;

/** Default interval between background approval-expiry sweeps. */
export const DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS = 60_000;

/** Shortest background approval-expiry sweep interval a deployment may configure. */
export const MIN_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS = 100;

/** Longest background approval-expiry sweep interval a deployment may configure. */
export const MAX_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS = 3_600_000;

const MAX_DECIDER_LENGTH = 128;
const MAX_REASON_LENGTH = 1024;
const MAX_APPROVAL_ID_LENGTH = 128;
const MAX_NODE_ID_LENGTH = 214;
const MAX_WEBHOOK_URL_LENGTH = 2048;
const MAX_WEBHOOK_TOKEN_LENGTH = 4096;
/** Shape of a named approver group, so `@name` references stay unambiguous. */
const APPROVER_GROUP_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const APPROVAL_SETTINGS_KEYS = new Set([
  'gate',
  'actions',
  'ttlMs',
  'nearDueMs',
  'requiredApprovals',
  'approvers',
  'approverGroups',
  'policies',
  'forbidSelfApproval',
  'templates',
  'slotTemplates',
  'roles',
  'routing',
  'reminder',
  'alarms',
]);
const APPROVAL_ALARM_KEYS = new Set([
  'intervalMs',
  'nearDue',
  'expired',
  'maxAttempts',
  'backoffMs',
  'defaultSnoozeMs',
  'snoozeTemplates',
  'quietWindows',
]);
const QUIET_WINDOW_KEYS = new Set(['slot', 'days', 'startMinute', 'endMinute']);
const APPROVAL_POLICY_KEYS = new Set([
  'requiredApprovals',
  'approvers',
  'ttlMs',
  'forbidSelfApproval',
]);
const APPROVAL_TEMPLATE_KEYS = new Set([
  'requiredApprovals',
  'approvers',
  'ttlMs',
  'forbidSelfApproval',
  'policies',
]);
const APPROVAL_REMINDER_KEYS = new Set([
  'intervalMs',
  'maxAttempts',
  'escalateTo',
  'escalationChain',
  'levels',
]);
const REMINDER_LEVEL_KEYS = new Set([
  'intervalMs',
  'maxAttempts',
  'escalateAfterMs',
  'ttlMs',
  'requiredApprovals',
]);
const APPROVAL_ROLE_KEYS = new Set(['inherits', 'members']);
const APPROVAL_ROUTE_KEYS = new Set(['when', 'template']);
const APPROVAL_ROUTE_CONDITION_KEYS = new Set(['slotId', 'action', 'version', 'requestedBy']);
const DECISION_BODY_KEYS = new Set(['decidedBy', 'reason']);
const ALARM_ACK_BODY_KEYS = new Set(['kind', 'deadlineAt', 'acknowledgedBy']);
const ALARM_SNOOZE_BODY_KEYS = new Set(['kind', 'deadlineAt', 'snoozeMs', 'snoozedBy']);
const GATE_DECISION_KEYS = new Set(['decision', 'reason']);
const WEBHOOK_OPTION_KEYS = new Set(['url', 'token', 'timeoutMs', 'fetch']);
const GATE_DECISIONS: readonly string[] = ['allow', 'deny', 'pending'];
const APPROVAL_STATES: readonly string[] = ['pending', 'approved', 'rejected', 'failed', 'expired'];
const STORED_APPROVAL_KEYS = new Set([
  'id',
  'slotId',
  'action',
  'version',
  'nodeId',
  'details',
  'state',
  'requestedAt',
  'requestReason',
  'requestedBy',
  'requiredApprovals',
  'ttlMs',
  'signatures',
  'decidedAt',
  'decidedBy',
  'reason',
  'executedAt',
  'failureCode',
  'expiredAt',
  'reminders',
  'lastRemindedAt',
  'escalatedAt',
  'escalatedTemplate',
  'escalationCount',
  'nearDueAlarmDeadlineAt',
  'expiredAlarmDeadlineAt',
  'nearDueAlarmRetry',
  'expiredAlarmRetry',
  'nearDueAlarmAck',
  'expiredAlarmAck',
  'nearDueAlarmSnooze',
  'expiredAlarmSnooze',
]);
const STORED_SIGNATURE_KEYS = new Set(['approver', 'decidedAt', 'reason']);

/** Lifecycle of one approval record. */
export type ExtensionApprovalState = 'pending' | 'approved' | 'rejected' | 'failed' | 'expired';

/** One collected approval signature on a record. */
export interface ExtensionApprovalSignature {
  /** Actor that signed; required once more than one approval is required. */
  readonly approver?: string;
  readonly decidedAt: number;
  readonly reason?: string;
}

/** What a gate is told before a lifecycle action runs. */
export interface ExtensionLifecycleApprovalRequest {
  readonly id: string;
  readonly slotId: string;
  readonly action: ExtensionLifecycleAction;
  readonly version: string;
  readonly nodeId: string;
  readonly requestedAt: number;
  readonly details: Readonly<Record<string, unknown>>;
  /** Authenticated actor that requested the action, when the caller has one. */
  readonly requestedBy?: string;
}

/** A gate's answer: run the action, refuse it, or wait for a decision. */
export interface ExtensionGateDecision {
  readonly decision: 'allow' | 'deny' | 'pending';
  readonly reason?: string;
}

/** Context handed to a gate along with each reminder for a pending request. */
export interface ExtensionLifecycleApprovalReminder {
  /** The pending approval being reminded about. */
  readonly approvalId: string;
  /** One-based reminder attempt, counting every delivered reminder on the record. */
  readonly attempt: number;
  /** Epoch ms when the action was first requested. */
  readonly requestedAt: number;
  /** Epoch ms when this reminder is being delivered. */
  readonly remindedAt: number;
}

/** Context handed to a gate when a pending approval escalates to another template. */
export interface ExtensionLifecycleApprovalEscalation {
  /** The pending approval being escalated. */
  readonly approvalId: string;
  /** Approval template the request escalates to. */
  readonly template: string;
  /** One-based level of the escalation chain that `template` occupies. */
  readonly level: number;
  /** Reminder deliveries recorded before the escalation, which exhausted the budget. */
  readonly attempt: number;
  /** Epoch ms when the action was first requested. */
  readonly requestedAt: number;
  /** Epoch ms when the escalation is being delivered. */
  readonly escalatedAt: number;
}

/** Which SLA threshold an approval alarm reports. */
export type ExtensionApprovalAlarmKind = 'near-due' | 'expired';

/** Context handed to a gate when a pending approval nears or passes its deadline. */
export interface ExtensionLifecycleApprovalAlarm {
  /** The approval the alarm is about. */
  readonly approvalId: string;
  /** Whether the active deadline is approaching or already passed. */
  readonly kind: ExtensionApprovalAlarmKind;
  /** Epoch ms when the action was first requested. */
  readonly requestedAt: number;
  /** Epoch ms of the deadline window this alarm covers. */
  readonly deadlineAt: number;
  /** Epoch ms when this alarm is being delivered. */
  readonly emittedAt: number;
  /** Milliseconds left until the deadline at emission time; negative once expired. */
  readonly remainingMs: number;
}

/** Retry state of an alarm whose delivery failed inside its deadline window. */
export interface ExtensionApprovalAlarmRetry {
  /** Deadline window these failed attempts belong to. */
  readonly deadlineAt: number;
  /** Failed deliveries recorded for this window; starts at one. */
  readonly attempts: number;
  /** Epoch ms when the next attempt may run; earlier attempts are suppressed. */
  readonly retryAt: number;
}

/** Operator acknowledgement of one delivered alarm window. */
export interface ExtensionApprovalAlarmAck {
  /** Deadline window this acknowledgement covers. */
  readonly deadlineAt: number;
  /** Epoch ms when the delivered alarm was acknowledged. */
  readonly acknowledgedAt: number;
  /** Actor that acknowledged the alarm, when named. */
  readonly acknowledgedBy?: string;
}

/** Operator snooze suppressing delivery of one alarm window until an instant. */
export interface ExtensionApprovalAlarmSnooze {
  /** Deadline window this snooze covers. */
  readonly deadlineAt: number;
  /** Epoch ms until which delivery of this window is suppressed. */
  readonly snoozedUntil: number;
  /** Actor that snoozed the alarm, when named. */
  readonly snoozedBy?: string;
}

/** Which operator action one alarm activity timeline entry records. */
export type ExtensionApprovalAlarmActivityKind = 'acknowledged' | 'snoozed';

/** One durable entry of the approval alarm activity timeline. */
export interface ExtensionApprovalAlarmActivity {
  /** Monotonic ledger-wide sequence number; newer entries have larger values. */
  readonly sequence: number;
  /** Operator action recorded by this entry. */
  readonly activity: ExtensionApprovalAlarmActivityKind;
  /** Alarm kind the operator acted on. */
  readonly kind: ExtensionApprovalAlarmKind;
  /** Approval the alarm belongs to. */
  readonly approvalId: string;
  /** Slot the approval belongs to. */
  readonly slotId: string;
  /** Deadline window the operator acted on. */
  readonly deadlineAt: number;
  /** Epoch ms when the operator action happened. */
  readonly at: number;
  /** Actor that acted, when named. */
  readonly actor?: string;
  /** Epoch ms the alarm is suppressed until, on `snoozed` entries. */
  readonly snoozedUntil?: number;
}

/** Per-actor counts of alarm acknowledgements and snoozes. */
export interface ExtensionApprovalAlarmActorCount {
  /** Actor name, or `null` for actions recorded without one. */
  readonly actor: string | null;
  readonly acknowledgements: number;
  readonly snoozes: number;
  /** Sum of acknowledgements and snoozes for this actor. */
  readonly total: number;
}

/** Alarm activity totals and their per-actor breakdown. */
export interface ExtensionApprovalAlarmMetrics {
  /** Every acknowledgement retained in the activity timeline. */
  readonly acknowledgements: number;
  /** Every snooze retained in the activity timeline. */
  readonly snoozes: number;
  /** Per-actor counts ordered by total descending, then actor ascending with `null` last. */
  readonly actors: readonly ExtensionApprovalAlarmActorCount[];
}

/** Filter fields shared by alarm activity pages and exports. */
export interface ExtensionApprovalAlarmActivityFilter {
  /** Operator action to include; omitted includes both. */
  readonly activity?: ExtensionApprovalAlarmActivityKind;
  /** Alarm kind to include; omitted includes both. */
  readonly kind?: ExtensionApprovalAlarmKind;
  /** Slot to include; omitted includes every slot. */
  readonly slotId?: string;
  /** Approval id to include; omitted includes every approval. */
  readonly approvalId?: string;
  /** Exact actor to include; omitted includes named and unnamed actions. */
  readonly actor?: string;
  /** Inclusive lower bound on the activity timestamp. */
  readonly since?: number;
  /** Inclusive upper bound on the activity timestamp. */
  readonly until?: number;
}

/** Query for one cursor page of alarm activity, oldest first within the page. */
export interface ExtensionApprovalAlarmActivityPageQuery
  extends ExtensionApprovalAlarmActivityFilter {
  /** Page size; defaults to and may not exceed `MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY`. */
  readonly limit?: number;
  /** Exclusive sequence upper bound for walking toward older entries. */
  readonly before?: number;
  /** Exclusive sequence lower bound for walking toward newer entries. */
  readonly after?: number;
}

/** Cursor metadata of one alarm activity page. */
export interface ExtensionApprovalAlarmActivityPageInfo {
  readonly limit: number;
  /** Matching retained entries before cursor bounds are applied. */
  readonly total: number;
  readonly before: number | null;
  readonly after: number | null;
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  /** Pass as `before` to fetch entries older than this page, or `null`. */
  readonly olderCursor: number | null;
  /** Pass as `after` to fetch entries newer than this page, or `null`. */
  readonly newerCursor: number | null;
}

/** One filtered, cursor-bounded page of alarm activity plus whole-timeline metrics. */
export interface ExtensionApprovalAlarmActivityPage {
  readonly activity: readonly ExtensionApprovalAlarmActivity[];
  readonly metrics: ExtensionApprovalAlarmMetrics;
  readonly page: ExtensionApprovalAlarmActivityPageInfo;
}

/** Serialisation formats accepted by alarm activity exports. */
export const EXTENSION_APPROVAL_ALARM_ACTIVITY_EXPORT_FORMATS = Object.freeze([
  'csv',
  'ndjson',
] as const);

/** One serialisation format for an alarm activity export. */
export type ExtensionApprovalAlarmActivityExportFormat =
  (typeof EXTENSION_APPROVAL_ALARM_ACTIVITY_EXPORT_FORMATS)[number];

/** Parsed export query: filters plus the selected serialisation format. */
export interface ExtensionApprovalAlarmActivityExportQuery
  extends ExtensionApprovalAlarmActivityFilter {
  readonly format: ExtensionApprovalAlarmActivityExportFormat;
}

/** A port a deployment implements to approve lifecycle actions. */
export interface ExtensionLifecycleGate {
  authorize(
    request: ExtensionLifecycleApprovalRequest,
  ): Promise<ExtensionGateDecision> | ExtensionGateDecision;
  /**
   * Optional reminder port. When provided, NovaDB can re-send an overdue
   * pending approval; a rejection from this call never decides the request and
   * never clears it, so the approver can still act on it.
   */
  remind?(
    request: ExtensionLifecycleApprovalRequest,
    reminder: ExtensionLifecycleApprovalReminder,
  ): Promise<void> | void;
  /**
   * Optional escalation port. When provided, a pending approval whose reminder
   * budget is exhausted (or that is escalated manually) is handed to another
   * approval template; a failure from this call leaves the record pending and
   * un-escalated so a later pass can retry it.
   */
  escalate?(
    request: ExtensionLifecycleApprovalRequest,
    escalation: ExtensionLifecycleApprovalEscalation,
  ): Promise<void> | void;
  /**
   * Optional alarm port. When provided, NovaDB delivers one near-due alarm
   * and one expired alarm per deadline window; a failure from this call leaves
   * the window unmarked and records a retry on the ledger, so a later scan
   * retries it with backoff until the attempt budget is spent.
   */
  alarm?(
    request: ExtensionLifecycleApprovalRequest,
    alarm: ExtensionLifecycleApprovalAlarm,
  ): Promise<void> | void;
}

/** Per-action approval policy overriding the deployment-wide defaults. */
export interface ExtensionApprovalPolicy {
  /** Distinct approvals this action needs; inherits the global quorum when omitted. */
  readonly requiredApprovals?: number;
  /** Actors and `@group` references allowed to decide; replaces the global allowlist when present. */
  readonly approvers?: readonly string[];
  /** How long a pending approval for this action stays actionable, in milliseconds. */
  readonly ttlMs?: number;
  /** Refuse a decision by the actor that requested this action. */
  readonly forbidSelfApproval?: boolean;
}

/** One reusable per-slot approval policy profile. */
export interface ExtensionApprovalTemplate {
  /** Slot-wide default quorum; inherits the global quorum when omitted. */
  readonly requiredApprovals?: number;
  /** Slot-wide default allowlist; inherits the global allowlist when omitted. */
  readonly approvers?: readonly string[];
  /** Slot-wide default pending TTL; inherits the global TTL when omitted. */
  readonly ttlMs?: number;
  /** Slot-wide default self-approval guard; inherits the global value when omitted. */
  readonly forbidSelfApproval?: boolean;
  /** Per-action overrides within this template; inherit the template defaults when omitted. */
  readonly policies?: Partial<Record<ExtensionLifecycleAction, ExtensionApprovalPolicy>>;
}

/** One named approver role whose members resolve transitively through `inherits`. */
export interface ExtensionApprovalRole {
  /** Parent role names whose resolved actors this role inherits. */
  readonly inherits?: readonly string[];
  /** Actors and `@group` references directly granted this role. */
  readonly members?: readonly string[];
}

/** Conditions selecting an approval template for a lifecycle request. */
export interface ExtensionApprovalRouteCondition {
  /** Extension slot the request targets. */
  readonly slotId?: string;
  /** Lifecycle action the request runs. */
  readonly action?: ExtensionLifecycleAction;
  /** Exact extension version the request targets. */
  readonly version?: string;
  /** Actor that requested the action. */
  readonly requestedBy?: string;
}

/** One ordered conditional routing rule; the first matching rule selects its template. */
export interface ExtensionApprovalRoute {
  /** Every listed condition must match; at least one condition is required. */
  readonly when: ExtensionApprovalRouteCondition;
  /** Defined template that governs matching requests. */
  readonly template: string;
}

/** Request facts consulted when resolving the policy for a gated action. */
export interface ExtensionApprovalPolicyContext {
  /** Extension version the request targets, matched by routing conditions. */
  readonly version?: string;
  /** Actor that requested the action, matched by routing conditions. */
  readonly requestedBy?: string;
  /** Template overriding routing and slot bindings, used for escalated records. */
  readonly template?: string;
}

/**
 * Per-escalation-level overrides aligned with the escalation chain; an omitted
 * field inherits the reminder's global value.
 */
export interface ExtensionApprovalReminderLevel {
  /** Minimum age between reminders while this level is active, in milliseconds. */
  readonly intervalMs?: number;
  /** Reminder budget granted when this level becomes active. */
  readonly maxAttempts?: number;
  /** Minimum age since the request opened before this level may be entered, in milliseconds. */
  readonly escalateAfterMs?: number;
  /** TTL window this level starts at the escalation time, overriding the template policy. */
  readonly ttlMs?: number;
  /** Quorum target for this level, overriding the template policy while staying monotonic. */
  readonly requiredApprovals?: number;
}

/** TTL and quorum overrides one escalation level applies to its record. */
export type ExtensionApprovalEscalationOverride = Pick<
  ExtensionApprovalReminderLevel,
  'ttlMs' | 'requiredApprovals'
>;

/** Overdue reminder delivery settings for pending approvals. */
export interface ExtensionApprovalReminderSettings {
  /** Minimum age since the request or previous reminder before a reminder is due, in milliseconds. */
  readonly intervalMs?: number;
  /** Most automatic reminders one record may receive; manual reminders also count toward it. */
  readonly maxAttempts?: number;
  /** Approval template that takes over a pending record once the reminder budget is exhausted. */
  readonly escalateTo?: string;
  /**
   * Ordered escalation templates taking over a pending record level by level.
   * Each level grants the reminder budget again before advancing; mutually
   * exclusive with `escalateTo`.
   */
  readonly escalationChain?: readonly string[];
  /**
   * Per-level overrides for the escalation levels, ordered like the chain and
   * never longer than it; requires `escalateTo` or `escalationChain`.
   */
  readonly levels?: readonly ExtensionApprovalReminderLevel[];
}

/** Approval SLA alarm delivery settings for pending and expired approvals. */
export interface ExtensionApprovalAlarmSettings {
  /** Scan interval between alarm passes, in milliseconds. */
  readonly intervalMs?: number;
  /** Deliver near-due alarms for pending approvals inside the near-due window; defaults to true. */
  readonly nearDue?: boolean;
  /** Deliver expired alarms once an approval passes its deadline; defaults to true. */
  readonly expired?: boolean;
  /** Failed-delivery attempts allowed per deadline window; defaults to three. */
  readonly maxAttempts?: number;
  /** Base delay before retrying a failed alarm, doubling per attempt; defaults to one second. */
  readonly backoffMs?: number;
  /** Default snooze duration when a snooze request omits `snoozeMs`; defaults to five minutes. */
  readonly defaultSnoozeMs?: number;
  /** Per-slot snooze durations applied before `defaultSnoozeMs` when a request omits `snoozeMs`. */
  readonly snoozeTemplates?: Readonly<Record<string, number>>;
  /** Recurring UTC quiet windows during which alarm delivery is suppressed; omitted keeps delivery always on. */
  readonly quietWindows?: readonly ExtensionApprovalQuietWindow[];
}

/**
 * A recurring quiet window that suppresses alarm delivery inside its UTC
 * minutes-of-day range. `slot` restricts the window to one extension slot and
 * is omitted for a global window; `days` lists the UTC weekdays (0 = Sunday)
 * the window starts on. A window whose `endMinute` is smaller than its
 * `startMinute` wraps past midnight, and the end minute is exclusive.
 */
export interface ExtensionApprovalQuietWindow {
  readonly slot?: string;
  readonly days: readonly number[];
  readonly startMinute: number;
  readonly endMinute: number;
}

/** Settings for gating lifecycle actions; `actions` defaults to every action. */
export interface ExtensionApprovalSettings {
  readonly gate: ExtensionLifecycleGate;
  readonly actions?: readonly ExtensionLifecycleAction[];
  /** How long a pending approval stays actionable, in milliseconds. */
  readonly ttlMs?: number;
  /** Lead time before a pending deadline at which the request counts as near due, in milliseconds. */
  readonly nearDueMs?: number;
  /** SLA alarm delivery through the gate's `alarm` port. */
  readonly alarms?: ExtensionApprovalAlarmSettings;
  /** Distinct approvals required before a pending request runs; defaults to one. */
  readonly requiredApprovals?: number;
  /** Actors allowed to approve or reject, or `@group` references; omitted lets any actor decide. */
  readonly approvers?: readonly string[];
  /**
   * Named actor groups referenced as `@name` from `approvers` and per-action
   * policies. Group members may themselves be `@group` references; cycles and
   * unknown references are refused at parse time.
   */
  readonly approverGroups?: Readonly<Record<string, readonly string[]>>;
  /** Per-action overrides; a policy inherits every field it does not set from the globals. */
  readonly policies?: Partial<Record<ExtensionLifecycleAction, ExtensionApprovalPolicy>>;
  /** Reusable approval policy profiles selected per slot by `slotTemplates`. */
  readonly templates?: Readonly<Record<string, ExtensionApprovalTemplate>>;
  /** Slot-to-template bindings; a mapped slot resolves approval policy from its template. */
  readonly slotTemplates?: Readonly<Partial<Record<string, string>>>;
  /**
   * Named approver roles, distinct from `approverGroups` names; a role inherits
   * the resolved actors of the roles in `inherits` and adds its own `members`.
   * Roles are referenced as `@name` anywhere groups are accepted.
   */
  readonly roles?: Readonly<Record<string, ExtensionApprovalRole>>;
  /** Ordered routing rules; the first matching rule selects a template over slot bindings. */
  readonly routing?: readonly ExtensionApprovalRoute[];
  /** Overdue pending-approval reminders through the gate's `remind` port. */
  readonly reminder?: ExtensionApprovalReminderSettings;
  /** Refuse a decision by the actor that requested the action; defaults to false. */
  readonly forbidSelfApproval?: boolean;
}

/** One action's approval policy after parsing, with globals inherited and groups expanded. */
export interface ResolvedExtensionApprovalPolicy {
  readonly requiredApprovals: number;
  readonly ttlMs: number;
  /** Expanded actor allowlist, or `undefined` when any actor may decide. */
  readonly approvers?: readonly string[];
  readonly forbidSelfApproval: boolean;
}

/** One parsed approval template: materialised defaults and per-action overrides. */
export interface ResolvedExtensionApprovalTemplate {
  readonly defaults: ResolvedExtensionApprovalPolicy;
  readonly policies: Readonly<Partial<Record<ExtensionLifecycleAction, ResolvedExtensionApprovalPolicy>>>;
}

/** Parsed alarm settings with defaults materialised. */
export interface ResolvedExtensionApprovalAlarm {
  readonly intervalMs: number;
  readonly nearDue: boolean;
  readonly expired: boolean;
  readonly maxAttempts: number;
  readonly backoffMs: number;
  readonly defaultSnoozeMs: number;
  readonly snoozeTemplates: Readonly<Record<string, number>>;
  readonly quietWindows: readonly ExtensionApprovalQuietWindow[];
}

/** Parsed reminder settings with defaults materialised. */
export interface ResolvedExtensionApprovalReminder {
  readonly intervalMs: number;
  readonly maxAttempts: number;
  /** Named template selected for escalation, absent when escalation is disabled. */
  readonly escalateTo?: string;
  /** Ordered escalation templates, absent when the chain form is not configured. */
  readonly escalationChain?: readonly string[];
  /** Validated per-level overrides, absent when none were configured. */
  readonly levels?: readonly ExtensionApprovalReminderLevel[];
}

/** Approval settings after parsing, with every option materialised. */
export interface ResolvedExtensionApprovalSettings {
  readonly gate: ExtensionLifecycleGate;
  readonly actions: readonly ExtensionLifecycleAction[];
  readonly ttlMs: number;
  readonly nearDueMs: number;
  readonly requiredApprovals: number;
  /** Global expanded actor allowlist, or `undefined` when any actor may decide. */
  readonly approvers?: readonly string[];
  /** Named groups as configured (possibly with nested `@group` members); omitted when none are defined. */
  readonly approverGroups?: Readonly<Record<string, readonly string[]>>;
  /** Resolved per-action policies; actions without an entry use the globals. */
  readonly policies: Readonly<Partial<Record<ExtensionLifecycleAction, ResolvedExtensionApprovalPolicy>>>;
  /** Resolved templates keyed by template name; empty when none are configured. */
  readonly templates: Readonly<Record<string, ResolvedExtensionApprovalTemplate>>;
  /** Slot-to-template bindings; empty when no slot selects a template. */
  readonly slotTemplates: Readonly<Partial<Record<string, string>>>;
  /** Configured roles as validated; omitted when no roles are defined. */
  readonly roles?: Readonly<Record<string, ExtensionApprovalRole>>;
  /** Parsed conditional routing rules in evaluation order; empty when none are defined. */
  readonly routing: readonly ExtensionApprovalRoute[];
  /** Resolved reminder policy, absent when reminders are not configured. */
  readonly reminder?: ResolvedExtensionApprovalReminder;
  /** Resolved SLA alarm settings, absent when alarms are not configured. */
  readonly alarms?: ResolvedExtensionApprovalAlarm;
  readonly forbidSelfApproval: boolean;
}

/** One approval record kept by the ledger. */
export interface ExtensionApprovalRecord {
  readonly id: string;
  readonly slotId: string;
  readonly action: ExtensionLifecycleAction;
  readonly version: string;
  readonly nodeId: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly state: ExtensionApprovalState;
  readonly requestedAt: number;
  /** Why the gate asked for an approval, when it said so. */
  readonly requestReason?: string;
  /** Actor that requested the action when it entered the ledger. */
  readonly requestedBy?: string;
  /** Distinct approvals this record needs before it runs. */
  readonly requiredApprovals: number;
  /** How long this record's policy keeps it actionable, in milliseconds; absent uses the ledger TTL. */
  readonly ttlMs?: number;
  /** Approval signatures collected so far, earliest first. */
  readonly signatures: readonly ExtensionApprovalSignature[];
  readonly decidedAt?: number;
  readonly decidedBy?: string;
  /** Why the approval was granted or refused. */
  readonly reason?: string;
  readonly executedAt?: number;
  readonly failureCode?: NovaErrorCode;
  /** When the request expired unapproved; `requestedAt + ttlMs`. */
  readonly expiredAt?: number;
  /** How many reminders have been delivered for this pending request. */
  readonly reminders?: number;
  /** When the most recent reminder was delivered. */
  readonly lastRemindedAt?: number;
  /** When the record was escalated to another approval template. */
  readonly escalatedAt?: number;
  /** Approval template that took over the record after escalation. */
  readonly escalatedTemplate?: string;
  /** How many escalation levels have been applied; absent when never escalated. */
  readonly escalationCount?: number;
  /** Deadline window for which the near-due alarm was delivered, if ever. */
  readonly nearDueAlarmDeadlineAt?: number;
  /** Expiry instant for which the expired alarm was delivered, if ever. */
  readonly expiredAlarmDeadlineAt?: number;
  /** Failed near-due alarm attempts for the active deadline window, while retrying. */
  readonly nearDueAlarmRetry?: ExtensionApprovalAlarmRetry;
  /** Failed expired alarm attempts for the active expiry window, while retrying. */
  readonly expiredAlarmRetry?: ExtensionApprovalAlarmRetry;
  /** Acknowledgement of the delivered near-due alarm for the active deadline window. */
  readonly nearDueAlarmAck?: ExtensionApprovalAlarmAck;
  /** Acknowledgement of the delivered expired alarm for the active expiry window. */
  readonly expiredAlarmAck?: ExtensionApprovalAlarmAck;
  /** Snooze suppressing the near-due alarm for the active deadline window. */
  readonly nearDueAlarmSnooze?: ExtensionApprovalAlarmSnooze;
  /** Snooze suppressing the expired alarm for the active expiry window. */
  readonly expiredAlarmSnooze?: ExtensionApprovalAlarmSnooze;
}

/** Approval record paired with its derived deadline, as exposed by the lifecycle surface and control API. */
export interface ExtensionApprovalView extends ExtensionApprovalRecord {
  /** Epoch ms when the active policy window ends; derived from the record fields and ledger TTL. */
  readonly deadlineAt: number;
}

/** Aggregate approval counts and deadline positions derived from the ledger at one instant. */
export interface ExtensionApprovalMetrics {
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
  /** Pending records whose active near-due window has been acknowledged. */
  readonly nearDueAcknowledged: number;
  /** Pending records whose active near-due window has an unelapsed snooze. */
  readonly nearDueSnoozed: number;
  /** Expired records whose expiry window has been acknowledged. */
  readonly expiredAcknowledged: number;
  /** Expired records whose expiry window has an unelapsed snooze. */
  readonly expiredSnoozed: number;
}

/** Options for one approval ledger. */
export interface ExtensionApprovalLedgerOptions {
  /** Largest number of records kept; defaults to `MAX_EXTENSION_APPROVAL_RECORDS`. */
  readonly maxRecords?: number;
  /** How long a pending approval stays actionable; defaults to one day. */
  readonly ttlMs?: number;
  /** Ledger file making every mutation durable and shared; omitted keeps it in memory. */
  readonly file?: string;
  /** Clock used to decide expiry; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Longest a durable mutation waits for the shared lock, in milliseconds. */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover shared lock is reclaimed, in milliseconds. */
  readonly lockStaleMs?: number;
}

/** Result of one approval expiry sweep. */
export interface ExtensionApprovalSweepResult {
  /** Pending records that changed to `expired` during the sweep. */
  readonly swept: number;
  /** Every record after the sweep, oldest first. */
  readonly approvals: readonly ExtensionApprovalRecord[];
}

/** Options for one background approval-expiry sweeper. */
export interface ExtensionApprovalSweeperOptions {
  /** Ledger whose expired pending records are swept. */
  readonly ledger: ExtensionApprovalLedger;
  /** Interval between sweeps, in milliseconds; defaults to one minute. */
  readonly intervalMs?: number;
  /** Called with any sweep failure; omitted failures are ignored. */
  readonly onError?: (error: unknown) => void;
}

/** Options for one periodic pending-approval reminder. */
export interface ExtensionApprovalReminderOptions {
  /** Ledger whose overdue pending records are reminded. */
  readonly ledger: ExtensionApprovalLedger;
  /** Gate that receives reminders; must implement `remind`, and `escalate` when escalation is configured. */
  readonly gate: ExtensionLifecycleGate;
  /** Minimum age between reminders, in milliseconds; defaults to five minutes. */
  readonly intervalMs?: number;
  /** Most reminders one record may receive; defaults to three. */
  readonly maxAttempts?: number;
  /** Template to escalate a record to once its reminder budget is exhausted. */
  readonly escalateTo?: string;
  /** Ordered templates to escalate through, mutually exclusive with `escalateTo`. */
  readonly escalationChain?: readonly string[];
  /** Per-level reminder overrides aligned with the escalation chain. */
  readonly levels?: readonly ExtensionApprovalReminderLevel[];
  /** Resolved templates used to resolve each escalation template's policy per action. */
  readonly templates?: Readonly<Record<string, ResolvedExtensionApprovalTemplate>>;
}

/** Options for one periodic approval SLA alarm notifier. */
export interface ExtensionApprovalAlarmNotifierOptions {
  /** Ledger whose pending and expired records are scanned for alarms. */
  readonly ledger: ExtensionApprovalLedger;
  /** Gate that receives alarms; must implement `alarm`. */
  readonly gate: ExtensionLifecycleGate;
  /** Interval between alarm scans, in milliseconds; defaults to thirty seconds. */
  readonly intervalMs?: number;
  /** Whether near-due alarms are delivered; defaults to true. */
  readonly nearDue?: boolean;
  /** Whether expired alarms are delivered; defaults to true. */
  readonly expired?: boolean;
  /** Lead time before a deadline used to classify near-due records, in milliseconds. */
  readonly nearDueMs?: number;
  /** Failed-delivery attempts allowed per deadline window; defaults to three. */
  readonly maxAttempts?: number;
  /** Base delay before retrying a failed alarm, doubling per attempt; defaults to one second. */
  readonly backoffMs?: number;
  /** Durable outbox that persists queued windows before delivery; omitted keeps delivery in memory. */
  readonly outbox?: ExtensionApprovalAlarmOutbox;
  /** Push channel that receives alarm lifecycle events; omitted emits no events. */
  readonly stream?: ExtensionApprovalAlarmStream;
  /** Recurring quiet windows that suppress delivery while active; omitted keeps delivery always on. */
  readonly quietWindows?: readonly ExtensionApprovalQuietWindow[];
  /** Clock used to scan and stamp alarms; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Parsed body of an approve or reject request. */
export interface ExtensionApprovalDecisionBody {
  readonly decidedBy?: string;
  readonly reason?: string;
}

/** Parsed body of an alarm acknowledgement request. */
export interface ExtensionApprovalAlarmAckBody {
  readonly kind: ExtensionApprovalAlarmKind;
  readonly deadlineAt: number;
  readonly acknowledgedBy?: string;
}

/** Parsed body of an alarm snooze request. */
export interface ExtensionApprovalAlarmSnoozeBody {
  readonly kind: ExtensionApprovalAlarmKind;
  readonly deadlineAt: number;
  /** Explicit snooze duration; omitted requests use the slot or deployment default. */
  readonly snoozeMs?: number;
  readonly snoozedBy?: string;
}

/** Minimal fetch shape the webhook gate needs; the native fetch satisfies it. */
export type WebhookGateFetchResponse = {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
};

export type WebhookGateFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal: AbortSignal;
  },
) => Promise<WebhookGateFetchResponse>;

/** Options for the built-in webhook approval gate. */
export interface WebhookExtensionGateOptions {
  readonly url: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly fetch?: WebhookGateFetch;
}

/** Input for opening one pending approval record. */
export interface OpenExtensionApprovalInput {
  readonly id: string;
  readonly slotId: string;
  readonly action: ExtensionLifecycleAction;
  readonly version: string;
  readonly nodeId: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly requestedAt: number;
  readonly requestReason?: string;
  readonly requestedBy?: string;
  /** Distinct approvals the record needs; defaults to one. */
  readonly requiredApprovals?: number;
  /** How long the record stays actionable, in milliseconds; defaults to the ledger TTL. */
  readonly ttlMs?: number;
}

/** Input for deciding one pending approval record. */
export interface DecideExtensionApprovalInput {
  readonly state: 'approved' | 'rejected';
  readonly decidedAt: number;
  readonly decidedBy?: string;
  readonly reason?: string;
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

/** Validate one bounded integer setting and answer it unchanged. */
function parseBoundedInteger(
  raw: unknown,
  path: string,
  min: number,
  max: number,
  summary = `must be an integer in [${min}, ${max}]`,
): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new ConfigError(path, summary);
  }
  return raw;
}

/** Validate named approver groups: closed names, non-empty member lists, nested `@group` references. */
function parseApproverGroups(
  raw: unknown,
  path: string,
): Readonly<Record<string, readonly string[]>> {
  if (!isPlainObject(raw)) {
    throw new ConfigError(path, 'must be an object mapping group names to actors');
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_EXTENSION_APPROVAL_GROUPS) {
    throw new ConfigError(
      path,
      `must define at most ${MAX_EXTENSION_APPROVAL_GROUPS} groups`,
    );
  }
  const groups: Record<string, readonly string[]> = {};
  for (const [name, membersRaw] of entries) {
    const groupPath = `${path}.${name}`;
    if (!APPROVER_GROUP_NAME_PATTERN.test(name)) {
      throw new ConfigError(
        groupPath,
        'must be a group name starting with a letter and using letters, digits, dots, underscores or hyphens',
      );
    }
    if (
      !Array.isArray(membersRaw) ||
      membersRaw.length === 0 ||
      membersRaw.length > MAX_EXTENSION_APPROVAL_APPROVERS
    ) {
      throw new ConfigError(
        groupPath,
        `must be a non-empty array of at most ${MAX_EXTENSION_APPROVAL_APPROVERS} actors`,
      );
    }
    const seen = new Set<string>();
    const members: string[] = [];
    for (const member of membersRaw) {
      if (typeof member !== 'string' || member.length === 0 || member.length > MAX_DECIDER_LENGTH) {
        throw new ConfigError(
          groupPath,
          `must contain actors of at most ${MAX_DECIDER_LENGTH} characters`,
        );
      }
      if (member.startsWith('@')) {
        if (!APPROVER_GROUP_NAME_PATTERN.test(member.slice(1))) {
          throw new ConfigError(
            groupPath,
            'must reference groups as @name using letters, digits, dots, underscores or hyphens',
          );
        }
      }
      if (seen.has(member)) {
        throw new ConfigError(groupPath, 'must not contain duplicates');
      }
      seen.add(member);
      members.push(member);
    }
    groups[name] = Object.freeze(members);
  }
  return Object.freeze(groups);
}

/**
 * Expand nested `@group` members into distinct actors.
 *
 * A missing reference, a cycle or a resolved set above `MAX_EXTENSION_APPROVAL_APPROVERS`
 * fails with a deterministic `ConfigError` naming the offending group.
 */
function expandApproverGroups(
  groups: Readonly<Record<string, readonly string[]>>,
  path: string,
): Readonly<Record<string, readonly string[]>> {
  const expanded = new Map<string, readonly string[]>();
  const visiting = new Set<string>();
  const expand = (name: string, groupPath: string): readonly string[] => {
    const cached = expanded.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) {
      throw new ConfigError(groupPath, `approver group cycle reaches @${name}`);
    }
    visiting.add(name);
    const actors = new Set<string>();
    for (const member of groups[name] ?? []) {
      if (member.startsWith('@')) {
        const nested = member.slice(1);
        if (!Object.hasOwn(groups, nested)) {
          throw new ConfigError(groupPath, `references unknown approver group ${member}`);
        }
        for (const actor of expand(nested, groupPath)) actors.add(actor);
      } else {
        actors.add(member);
      }
    }
    visiting.delete(name);
    if (actors.size > MAX_EXTENSION_APPROVAL_APPROVERS) {
      throw new ConfigError(
        groupPath,
        `must resolve to at most ${MAX_EXTENSION_APPROVAL_APPROVERS} distinct actors`,
      );
    }
    const resolved = Object.freeze([...actors]);
    expanded.set(name, resolved);
    return resolved;
  };
  for (const name of Object.keys(groups)) {
    expand(name, `${path}.${name}`);
  }
  return Object.freeze(Object.fromEntries(expanded));
}

/** Validate named approver roles; inherited role names are resolved separately. */
function parseApproverRoles(
  raw: unknown,
  groups: Readonly<Record<string, readonly string[]>>,
  path: string,
): Readonly<Record<string, ExtensionApprovalRole>> {
  if (!isPlainObject(raw)) {
    throw new ConfigError(path, 'must be an object mapping role names to role definitions');
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_EXTENSION_APPROVAL_ROLES) {
    throw new ConfigError(path, `must define at most ${MAX_EXTENSION_APPROVAL_ROLES} roles`);
  }
  const roles: Record<string, ExtensionApprovalRole> = {};
  for (const [name, rawRole] of entries) {
    const rolePath = `${path}.${name}`;
    if (!APPROVER_GROUP_NAME_PATTERN.test(name)) {
      throw new ConfigError(
        rolePath,
        'must be a role name starting with a letter and using letters, digits, dots, underscores or hyphens',
      );
    }
    if (Object.hasOwn(groups, name)) {
      throw new ConfigError(rolePath, 'must not reuse an approver group name');
    }
    if (!isPlainObject(rawRole)) {
      throw new ConfigError(rolePath, 'must be an object');
    }
    for (const key of Object.keys(rawRole)) {
      if (!APPROVAL_ROLE_KEYS.has(key)) {
        throw new ConfigError(`${rolePath}.${key}`, 'is not a supported field');
      }
    }
    const rawInherits = rawRole['inherits'];
    let inherits: readonly string[] | undefined;
    if (rawInherits !== undefined) {
      if (
        !Array.isArray(rawInherits) ||
        rawInherits.length === 0 ||
        rawInherits.length > MAX_EXTENSION_APPROVAL_ROLES
      ) {
        throw new ConfigError(
          `${rolePath}.inherits`,
          `must be a non-empty array of at most ${MAX_EXTENSION_APPROVAL_ROLES} role names`,
        );
      }
      const seen = new Set<string>();
      const parents: string[] = [];
      for (const parent of rawInherits) {
        if (typeof parent !== 'string' || !APPROVER_GROUP_NAME_PATTERN.test(parent)) {
          throw new ConfigError(
            `${rolePath}.inherits`,
            'must contain role names starting with a letter and using letters, digits, dots, underscores or hyphens',
          );
        }
        if (seen.has(parent)) {
          throw new ConfigError(`${rolePath}.inherits`, 'must not contain duplicates');
        }
        seen.add(parent);
        parents.push(parent);
      }
      inherits = Object.freeze(parents);
    }
    const rawMembers = rawRole['members'];
    let members: readonly string[] | undefined;
    if (rawMembers !== undefined) {
      if (
        !Array.isArray(rawMembers) ||
        rawMembers.length === 0 ||
        rawMembers.length > MAX_EXTENSION_APPROVAL_APPROVERS
      ) {
        throw new ConfigError(
          `${rolePath}.members`,
          `must be a non-empty array of at most ${MAX_EXTENSION_APPROVAL_APPROVERS} actors`,
        );
      }
      const seen = new Set<string>();
      const actors: string[] = [];
      for (const member of rawMembers) {
        if (
          typeof member !== 'string' ||
          member.length === 0 ||
          member.length > MAX_DECIDER_LENGTH
        ) {
          throw new ConfigError(
            `${rolePath}.members`,
            `must contain actors of at most ${MAX_DECIDER_LENGTH} characters`,
          );
        }
        if (member.startsWith('@')) {
          const reference = member.slice(1);
          if (!APPROVER_GROUP_NAME_PATTERN.test(reference)) {
            throw new ConfigError(
              `${rolePath}.members`,
              'must reference groups as @name using letters, digits, dots, underscores or hyphens',
            );
          }
          if (!Object.hasOwn(groups, reference)) {
            throw new ConfigError(`${rolePath}.members`, `references unknown approver group ${member}`);
          }
        }
        if (seen.has(member)) {
          throw new ConfigError(`${rolePath}.members`, 'must not contain duplicates');
        }
        seen.add(member);
        actors.push(member);
      }
      members = Object.freeze(actors);
    }
    if (inherits === undefined && members === undefined) {
      throw new ConfigError(rolePath, 'must define inherits or members');
    }
    roles[name] = Object.freeze({
      ...(inherits === undefined ? {} : { inherits }),
      ...(members === undefined ? {} : { members }),
    });
  }
  return Object.freeze(roles);
}

/**
 * Expand roles transitively through `inherits`, folding in direct members and
 * `@group` references. Cycles, unknown parents and expansions above
 * `MAX_EXTENSION_APPROVAL_APPROVERS` fail with a named `ConfigError`.
 */
function expandApproverRoles(
  roles: Readonly<Record<string, ExtensionApprovalRole>>,
  groups: Readonly<Record<string, readonly string[]>>,
  path: string,
): Readonly<Record<string, readonly string[]>> {
  const expanded = new Map<string, readonly string[]>();
  const visiting = new Set<string>();
  const expand = (name: string, rolePath: string): readonly string[] => {
    const cached = expanded.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) {
      throw new ConfigError(rolePath, `approver role cycle reaches ${name}`);
    }
    visiting.add(name);
    const role = roles[name] as ExtensionApprovalRole;
    const actors = new Set<string>();
    for (const parent of role.inherits ?? []) {
      if (!Object.hasOwn(roles, parent)) {
        throw new ConfigError(rolePath, `inherits unknown approver role ${parent}`);
      }
      for (const actor of expand(parent, rolePath)) actors.add(actor);
    }
    for (const member of role.members ?? []) {
      if (member.startsWith('@')) {
        for (const actor of groups[member.slice(1)] ?? []) actors.add(actor);
      } else {
        actors.add(member);
      }
    }
    visiting.delete(name);
    if (actors.size > MAX_EXTENSION_APPROVAL_APPROVERS) {
      throw new ConfigError(
        rolePath,
        `must resolve to at most ${MAX_EXTENSION_APPROVAL_APPROVERS} distinct actors`,
      );
    }
    const resolved = Object.freeze([...actors]);
    expanded.set(name, resolved);
    return resolved;
  };
  for (const name of Object.keys(roles)) {
    expand(name, `${path}.${name}`);
  }
  return Object.freeze(Object.fromEntries(expanded));
}

/** Merge expanded groups and roles into one `@name` lookup table. */
function mergeApproverRefs(
  groups: Readonly<Record<string, readonly string[]>> | undefined,
  roles: Readonly<Record<string, readonly string[]>>,
): Readonly<Record<string, readonly string[]>> {
  if (groups === undefined) return roles;
  return Object.freeze(
    Object.fromEntries([...Object.entries(groups), ...Object.entries(roles)]),
  );
}

/**
 * Validate an approver allowlist whose entries are actors or `@group` references.
 *
 * Literal duplicates are refused; overlapping groups are merged so the
 * resulting frozen list holds each distinct actor once.
 */
function parseApproverRefs(
  raw: unknown,
  path: string,
  groups: Readonly<Record<string, readonly string[]>> | undefined,
): readonly string[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_EXTENSION_APPROVAL_APPROVERS
  ) {
    throw new ConfigError(
      path,
      `must be a non-empty array of at most ${MAX_EXTENSION_APPROVAL_APPROVERS} actors`,
    );
  }
  const seen = new Set<string>();
  const actors = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_DECIDER_LENGTH) {
      throw new ConfigError(
        path,
        `must contain actors of at most ${MAX_DECIDER_LENGTH} characters`,
      );
    }
    if (seen.has(entry)) {
      throw new ConfigError(path, 'must not contain duplicates');
    }
    seen.add(entry);
    if (entry.startsWith('@')) {
      const name = entry.slice(1);
      const members =
        groups === undefined || !Object.hasOwn(groups, name) ? undefined : groups[name];
      if (members === undefined) {
        throw new ConfigError(path, `references unknown approver group ${entry}`);
      }
      for (const member of members) actors.add(member);
    } else {
      actors.add(entry);
    }
  }
  if (actors.size > MAX_EXTENSION_APPROVAL_APPROVERS) {
    throw new ConfigError(
      path,
      `must resolve to at most ${MAX_EXTENSION_APPROVAL_APPROVERS} distinct actors`,
    );
  }
  return Object.freeze([...actors]);
}

function materialisePolicy(input: {
  readonly requiredApprovals: number;
  readonly ttlMs: number;
  readonly approvers?: readonly string[];
  readonly forbidSelfApproval: boolean;
}): ResolvedExtensionApprovalPolicy {
  return Object.freeze({
    requiredApprovals: input.requiredApprovals,
    ttlMs: input.ttlMs,
    ...(input.approvers === undefined ? {} : { approvers: input.approvers }),
    forbidSelfApproval: input.forbidSelfApproval,
  });
}

/** Validate one per-action policy, inheriting every omitted field from `defaults`. */
function parseExtensionApprovalPolicy(
  raw: unknown,
  path: string,
  groups: Readonly<Record<string, readonly string[]>> | undefined,
  defaults: ResolvedExtensionApprovalPolicy,
): ResolvedExtensionApprovalPolicy {
  if (!isPlainObject(raw)) {
    throw new ConfigError(path, 'must be an object');
  }
  for (const key of Object.keys(raw)) {
    if (!APPROVAL_POLICY_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported field');
    }
  }
  const rawTtl = raw['ttlMs'];
  const ttlMs =
    rawTtl === undefined
      ? defaults.ttlMs
      : parseBoundedInteger(
          rawTtl,
          `${path}.ttlMs`,
          MIN_EXTENSION_APPROVAL_TTL_MS,
          MAX_EXTENSION_APPROVAL_TTL_MS,
        );
  const rawQuorum = raw['requiredApprovals'];
  const requiredApprovals =
    rawQuorum === undefined
      ? defaults.requiredApprovals
      : parseBoundedInteger(
          rawQuorum,
          `${path}.requiredApprovals`,
          MIN_EXTENSION_APPROVAL_QUORUM,
          MAX_EXTENSION_APPROVAL_QUORUM,
        );
  const rawApprovers = raw['approvers'];
  const approvers =
    rawApprovers === undefined
      ? defaults.approvers
      : parseApproverRefs(rawApprovers, `${path}.approvers`, groups);
  const rawForbid = raw['forbidSelfApproval'];
  let forbidSelfApproval = defaults.forbidSelfApproval;
  if (rawForbid !== undefined) {
    if (typeof rawForbid !== 'boolean') {
      throw new ConfigError(`${path}.forbidSelfApproval`, 'must be a boolean');
    }
    forbidSelfApproval = rawForbid;
  }
  return materialisePolicy({
    requiredApprovals,
    ttlMs,
    ...(approvers === undefined ? {} : { approvers }),
    forbidSelfApproval,
  });
}

/** Validate an ordered escalation chain against the defined templates. */
function parseEscalationChain(
  raw: unknown,
  templates: Readonly<Record<string, ResolvedExtensionApprovalTemplate>>,
  path: string,
): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError(path, 'must be an array of approval template names');
  }
  if (raw.length === 0) {
    throw new ConfigError(path, 'must name at least one approval template');
  }
  if (raw.length > MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN) {
    throw new ConfigError(
      path,
      `must name at most ${MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN} approval templates`,
    );
  }
  const chain: string[] = [];
  const seen = new Set<string>();
  raw.forEach((entry: unknown, index: number) => {
    const entryPath = `${path}[${index}]`;
    if (typeof entry !== 'string' || !APPROVER_GROUP_NAME_PATTERN.test(entry)) {
      throw new ConfigError(entryPath, 'must be a valid approval template name');
    }
    if (seen.has(entry)) {
      throw new ConfigError(entryPath, 'must not repeat an earlier escalation template');
    }
    if (!Object.hasOwn(templates, entry)) {
      throw new ConfigError(entryPath, 'must reference a defined approval template');
    }
    seen.add(entry);
    chain.push(entry);
  });
  return Object.freeze(chain);
}

/**
 * Validate per-level reminder overrides against an escalation chain length.
 *
 * Entries are positional: index `i` configures escalation level `i + 1`, the
 * level whose template is `chain[i]`. Each entry must set at least one of
 * `intervalMs`, `maxAttempts`, `escalateAfterMs`, `ttlMs` or `requiredApprovals`;
 * omitted fields inherit the global reminder cadence or the template policy.
 */
function parseReminderLevels(
  raw: unknown,
  chainLength: number,
  path: string,
): readonly ExtensionApprovalReminderLevel[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError(path, 'must be an array of reminder levels');
  }
  if (raw.length === 0) {
    throw new ConfigError(path, 'must define at least one level');
  }
  if (raw.length > chainLength) {
    throw new ConfigError(
      path,
      `must not define more than ${chainLength} escalation levels`,
    );
  }
  const levels: ExtensionApprovalReminderLevel[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry: unknown = raw[index];
    const entryPath = `${path}[${index}]`;
    if (!isPlainObject(entry)) {
      throw new ConfigError(entryPath, 'must be an object');
    }
    for (const key of Object.keys(entry)) {
      if (!REMINDER_LEVEL_KEYS.has(key)) {
        throw new ConfigError(`${entryPath}.${key}`, 'is not a supported field');
      }
    }
    const rawInterval = entry['intervalMs'];
    const intervalMs =
      rawInterval === undefined
        ? undefined
        : parseBoundedInteger(
            rawInterval,
            `${entryPath}.intervalMs`,
            MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
            MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
          );
    const rawAttempts = entry['maxAttempts'];
    const maxAttempts =
      rawAttempts === undefined
        ? undefined
        : parseBoundedInteger(
            rawAttempts,
            `${entryPath}.maxAttempts`,
            MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
            MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
          );
    const rawAfter = entry['escalateAfterMs'];
    const escalateAfterMs =
      rawAfter === undefined
        ? undefined
        : parseBoundedInteger(
            rawAfter,
            `${entryPath}.escalateAfterMs`,
            0,
            MAX_EXTENSION_APPROVAL_ESCALATION_AFTER_MS,
          );
    const rawTtl = entry['ttlMs'];
    const ttlMs =
      rawTtl === undefined
        ? undefined
        : parseBoundedInteger(
            rawTtl,
            `${entryPath}.ttlMs`,
            MIN_EXTENSION_APPROVAL_TTL_MS,
            MAX_EXTENSION_APPROVAL_TTL_MS,
          );
    const rawQuorum = entry['requiredApprovals'];
    const requiredApprovals =
      rawQuorum === undefined
        ? undefined
        : parseBoundedInteger(
            rawQuorum,
            `${entryPath}.requiredApprovals`,
            MIN_EXTENSION_APPROVAL_QUORUM,
            MAX_EXTENSION_APPROVAL_QUORUM,
          );
    if (
      intervalMs === undefined &&
      maxAttempts === undefined &&
      escalateAfterMs === undefined &&
      ttlMs === undefined &&
      requiredApprovals === undefined
    ) {
      throw new ConfigError(
        entryPath,
        'must configure at least one of intervalMs, maxAttempts, escalateAfterMs, ttlMs or requiredApprovals',
      );
    }
    levels.push(
      Object.freeze({
        ...(intervalMs === undefined ? {} : { intervalMs }),
        ...(maxAttempts === undefined ? {} : { maxAttempts }),
        ...(escalateAfterMs === undefined ? {} : { escalateAfterMs }),
        ...(ttlMs === undefined ? {} : { ttlMs }),
        ...(requiredApprovals === undefined ? {} : { requiredApprovals }),
      }),
    );
  }
  return Object.freeze(levels);
}

/**
 * Resolve the ordered escalation chain of a reminder policy.
 *
 * `escalationChain` is returned as configured; a single `escalateTo` template
 * is treated as a one-level chain; an absent policy yields an empty chain.
 */
export function extensionApprovalEscalationChain(
  reminder:
    | Pick<ExtensionApprovalReminderSettings, 'escalateTo' | 'escalationChain'>
    | undefined,
): readonly string[] {
  if (reminder === undefined) return Object.freeze([]);
  if (reminder.escalationChain !== undefined) return Object.freeze([...reminder.escalationChain]);
  if (reminder.escalateTo !== undefined) return Object.freeze([reminder.escalateTo]);
  return Object.freeze([]);
}

/** Validate reminder settings: bounded interval, attempt budget and escalation target. */
function parseApprovalReminderSettings(
  raw: unknown,
  templates: Readonly<Record<string, ResolvedExtensionApprovalTemplate>>,
): ResolvedExtensionApprovalReminder {
  if (!isPlainObject(raw)) {
    throw new ConfigError('extensionLifecycle.approvals.reminder', 'must be an object');
  }
  for (const key of Object.keys(raw)) {
    if (!APPROVAL_REMINDER_KEYS.has(key)) {
      throw new ConfigError(`extensionLifecycle.approvals.reminder.${key}`, 'is not a supported field');
    }
  }
  const rawInterval = raw['intervalMs'];
  const intervalMs =
    rawInterval === undefined
      ? DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS
      : parseBoundedInteger(
          rawInterval,
          'extensionLifecycle.approvals.reminder.intervalMs',
          MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
          MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
        );
  const rawAttempts = raw['maxAttempts'];
  const maxAttempts =
    rawAttempts === undefined
      ? DEFAULT_EXTENSION_APPROVAL_REMIND_ATTEMPTS
      : parseBoundedInteger(
          rawAttempts,
          'extensionLifecycle.approvals.reminder.maxAttempts',
          MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
          MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
        );
  const rawEscalateTo = raw['escalateTo'];
  let escalateTo: string | undefined;
  if (rawEscalateTo !== undefined) {
    if (
      typeof rawEscalateTo !== 'string' ||
      !APPROVER_GROUP_NAME_PATTERN.test(rawEscalateTo) ||
      !Object.hasOwn(templates, rawEscalateTo)
    ) {
      throw new ConfigError(
        'extensionLifecycle.approvals.reminder.escalateTo',
        'must reference a defined approval template',
      );
    }
    escalateTo = rawEscalateTo;
  }
  const rawChain = raw['escalationChain'];
  let escalationChain: readonly string[] | undefined;
  if (rawChain !== undefined) {
    if (rawEscalateTo !== undefined) {
      throw new ConfigError(
        'extensionLifecycle.approvals.reminder.escalationChain',
        'must not be combined with escalateTo',
      );
    }
    escalationChain = parseEscalationChain(
      rawChain,
      templates,
      'extensionLifecycle.approvals.reminder.escalationChain',
    );
  }
  const rawLevels = raw['levels'];
  let levels: readonly ExtensionApprovalReminderLevel[] | undefined;
  if (rawLevels !== undefined) {
    const chainLength = escalationChain?.length ?? (escalateTo === undefined ? 0 : 1);
    if (chainLength === 0) {
      throw new ConfigError(
        'extensionLifecycle.approvals.reminder.levels',
        'requires escalateTo or escalationChain',
      );
    }
    levels = parseReminderLevels(
      rawLevels,
      chainLength,
      'extensionLifecycle.approvals.reminder.levels',
    );
  }
  return Object.freeze({
    intervalMs,
    maxAttempts,
    ...(escalateTo === undefined ? {} : { escalateTo }),
    ...(escalationChain === undefined ? {} : { escalationChain }),
    ...(levels === undefined ? {} : { levels }),
  });
}

/** Validate approval SLA alarm settings: bounded scan interval and kind switches. */
function parseApprovalAlarmSettings(raw: unknown): ResolvedExtensionApprovalAlarm {
  if (!isPlainObject(raw)) {
    throw new ConfigError('extensionLifecycle.approvals.alarms', 'must be an object');
  }
  for (const key of Object.keys(raw)) {
    if (!APPROVAL_ALARM_KEYS.has(key)) {
      throw new ConfigError(`extensionLifecycle.approvals.alarms.${key}`, 'is not a supported field');
    }
  }
  const rawInterval = raw['intervalMs'];
  const intervalMs =
    rawInterval === undefined
      ? DEFAULT_EXTENSION_APPROVAL_ALARM_INTERVAL_MS
      : parseBoundedInteger(
          rawInterval,
          'extensionLifecycle.approvals.alarms.intervalMs',
          MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS,
          MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS,
        );
  let nearDue = true;
  const rawNearDue = raw['nearDue'];
  if (rawNearDue !== undefined) {
    if (typeof rawNearDue !== 'boolean') {
      throw new ConfigError('extensionLifecycle.approvals.alarms.nearDue', 'must be a boolean');
    }
    nearDue = rawNearDue;
  }
  let expired = true;
  const rawExpired = raw['expired'];
  if (rawExpired !== undefined) {
    if (typeof rawExpired !== 'boolean') {
      throw new ConfigError('extensionLifecycle.approvals.alarms.expired', 'must be a boolean');
    }
    expired = rawExpired;
  }
  const rawMaxAttempts = raw['maxAttempts'];
  const maxAttempts =
    rawMaxAttempts === undefined
      ? DEFAULT_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS
      : parseBoundedInteger(
          rawMaxAttempts,
          'extensionLifecycle.approvals.alarms.maxAttempts',
          MIN_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS,
          MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS,
        );
  const rawBackoffMs = raw['backoffMs'];
  const backoffMs =
    rawBackoffMs === undefined
      ? DEFAULT_EXTENSION_APPROVAL_ALARM_BACKOFF_MS
      : parseBoundedInteger(
          rawBackoffMs,
          'extensionLifecycle.approvals.alarms.backoffMs',
          0,
          MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS,
        );
  const rawDefaultSnoozeMs = raw['defaultSnoozeMs'];
  const defaultSnoozeMs =
    rawDefaultSnoozeMs === undefined
      ? DEFAULT_EXTENSION_APPROVAL_ALARM_SNOOZE_MS
      : parseBoundedInteger(
          rawDefaultSnoozeMs,
          'extensionLifecycle.approvals.alarms.defaultSnoozeMs',
          MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
          MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
        );
  const rawSnoozeTemplates = raw['snoozeTemplates'];
  let snoozeTemplates: Readonly<Record<string, number>> = Object.freeze({});
  if (rawSnoozeTemplates !== undefined) {
    const path = 'extensionLifecycle.approvals.alarms.snoozeTemplates';
    if (!isPlainObject(rawSnoozeTemplates)) {
      throw new ConfigError(path, 'must be an object mapping slots to snooze durations');
    }
    const entries = Object.entries(rawSnoozeTemplates);
    if (entries.length > EXTENSION_SLOT_IDS.length) {
      throw new ConfigError(path, `must define at most ${EXTENSION_SLOT_IDS.length} slots`);
    }
    const resolved: Record<string, number> = {};
    for (const [slotId, rawSnoozeMs] of entries) {
      if (!EXTENSION_SLOT_IDS.includes(slotId)) {
        throw new ConfigError(`${path}.${slotId}`, 'is not a known extension slot');
      }
      resolved[slotId] = parseBoundedInteger(
        rawSnoozeMs,
        `${path}.${slotId}`,
        MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
        MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS,
      );
    }
    snoozeTemplates = Object.freeze(resolved);
  }
  const rawQuietWindows = raw['quietWindows'];
  const quietWindows =
    rawQuietWindows === undefined
      ? Object.freeze([])
      : parseQuietWindows(rawQuietWindows, 'extensionLifecycle.approvals.alarms.quietWindows');
  return Object.freeze({
    intervalMs,
    nearDue,
    expired,
    maxAttempts,
    backoffMs,
    defaultSnoozeMs,
    snoozeTemplates,
    quietWindows,
  });
}

/** Validate recurring quiet windows and answer frozen normalised entries. */
function parseQuietWindows(raw: unknown, path: string): readonly ExtensionApprovalQuietWindow[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError(path, 'must be an array of quiet windows');
  }
  if (raw.length > MAX_EXTENSION_APPROVAL_QUIET_WINDOWS) {
    throw new ConfigError(
      path,
      `must define at most ${MAX_EXTENSION_APPROVAL_QUIET_WINDOWS} quiet windows`,
    );
  }
  const windows: ExtensionApprovalQuietWindow[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const at = `${path}[${index}]`;
    if (!isPlainObject(entry)) {
      throw new ConfigError(at, 'must be an object');
    }
    for (const key of Object.keys(entry)) {
      if (!QUIET_WINDOW_KEYS.has(key)) {
        throw new ConfigError(`${at}.${key}`, 'is not a supported field');
      }
    }
    const slotValue = entry['slot'];
    let slotId: string | undefined;
    if (slotValue !== undefined) {
      if (typeof slotValue !== 'string' || !EXTENSION_SLOT_IDS.includes(slotValue)) {
        throw new ConfigError(`${at}.slot`, 'must be a known extension slot');
      }
      slotId = slotValue;
    }
    const rawDays = entry['days'];
    if (!Array.isArray(rawDays) || rawDays.length === 0 || rawDays.length > 7) {
      throw new ConfigError(`${at}.days`, 'must be a non-empty array of at most 7 weekdays');
    }
    const days: number[] = [];
    for (const day of rawDays) {
      if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) {
        throw new ConfigError(`${at}.days`, 'must contain integers from 0 to 6');
      }
      if (days.includes(day)) {
        throw new ConfigError(`${at}.days`, 'must not contain duplicate weekdays');
      }
      days.push(day);
    }
    days.sort((left, right) => left - right);
    const startMinute = parseBoundedInteger(entry['startMinute'], `${at}.startMinute`, 0, 1439);
    const endMinute = parseBoundedInteger(entry['endMinute'], `${at}.endMinute`, 0, 1439);
    if (startMinute === endMinute) {
      throw new ConfigError(at, 'startMinute and endMinute must differ');
    }
    windows.push(
      Object.freeze({
        ...(slotId === undefined ? {} : { slot: slotId }),
        days: Object.freeze(days),
        startMinute,
        endMinute,
      }),
    );
  }
  return Object.freeze(windows);
}

/** Whether a quiet window is active at the given instant in UTC. */
function quietWindowActiveAt(window: ExtensionApprovalQuietWindow, at: number): boolean {
  const date = new Date(at);
  const day = date.getUTCDay();
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  if (window.startMinute < window.endMinute) {
    return window.days.includes(day) && minute >= window.startMinute && minute < window.endMinute;
  }
  return (
    (window.days.includes(day) && minute >= window.startMinute) ||
    (window.days.includes((day + 6) % 7) && minute < window.endMinute)
  );
}

/** Whether any quiet window matching the slot is active at the given instant. */
function quietWindowsActiveAt(
  windows: readonly ExtensionApprovalQuietWindow[],
  slotId: string,
  at: number,
): boolean {
  return windows.some(
    (window) =>
      (window.slot === undefined || window.slot === slotId) && quietWindowActiveAt(window, at),
  );
}

/**
 * Whether a recurring quiet window is active at the given instant. Minutes are
 * evaluated in UTC and wrap past midnight when `endMinute` is smaller than
 * `startMinute`; the start minute is inclusive and the end minute exclusive.
 */
export function extensionApprovalQuietWindowActive(
  window: ExtensionApprovalQuietWindow,
  at: number,
): boolean {
  return quietWindowActiveAt(window, at);
}

/**
 * Active quiet windows for a slot at the given instant: global windows plus
 * windows scoped to that slot, in configuration order. Answers an empty frozen
 * array when alarms are not configured.
 */
export function resolveExtensionApprovalQuietWindows(
  alarms: ResolvedExtensionApprovalAlarm | undefined,
  slotId: string,
  at: number,
): readonly ExtensionApprovalQuietWindow[] {
  if (alarms === undefined) return Object.freeze([]);
  return Object.freeze(
    alarms.quietWindows.filter(
      (window) =>
        (window.slot === undefined || window.slot === slotId) && quietWindowActiveAt(window, at),
    ),
  );
}

/**
 * Whether alarm delivery for a slot is suppressed by an active quiet window at
 * the given instant.
 */
export function isExtensionApprovalAlarmQuiet(
  alarms: ResolvedExtensionApprovalAlarm | undefined,
  slotId: string,
  at: number,
): boolean {
  return resolveExtensionApprovalQuietWindows(alarms, slotId, at).length > 0;
}

/**
 * Resolve the snooze duration a request receives when it omits `snoozeMs`:
 * the slot template first, then the deployment default, then the built-in default.
 */
export function resolveExtensionApprovalAlarmSnoozeMs(
  alarms: ResolvedExtensionApprovalAlarm | undefined,
  slotId: string,
): number {
  if (alarms === undefined) return DEFAULT_EXTENSION_APPROVAL_ALARM_SNOOZE_MS;
  return alarms.snoozeTemplates[slotId] ?? alarms.defaultSnoozeMs;
}

/** Validate named slot templates and resolve their defaults and per-action overrides. */
function parseApprovalTemplates(
  raw: unknown,
  path: string,
  groups: Readonly<Record<string, readonly string[]>> | undefined,
  actions: readonly ExtensionLifecycleAction[],
  defaults: ResolvedExtensionApprovalPolicy,
): Readonly<Record<string, ResolvedExtensionApprovalTemplate>> {
  if (!isPlainObject(raw)) {
    throw new ConfigError(path, 'must be an object mapping template names to templates');
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_EXTENSION_APPROVAL_TEMPLATES) {
    throw new ConfigError(
      path,
      `must define at most ${MAX_EXTENSION_APPROVAL_TEMPLATES} templates`,
    );
  }
  const templates: Record<string, ResolvedExtensionApprovalTemplate> = {};
  for (const [name, rawTemplate] of entries) {
    const templatePath = `${path}.${name}`;
    if (!APPROVER_GROUP_NAME_PATTERN.test(name)) {
      throw new ConfigError(
        templatePath,
        'must be a template name starting with a letter and using letters, digits, dots, underscores or hyphens',
      );
    }
    if (!isPlainObject(rawTemplate)) {
      throw new ConfigError(templatePath, 'must be an object');
    }
    for (const key of Object.keys(rawTemplate)) {
      if (!APPROVAL_TEMPLATE_KEYS.has(key)) {
        throw new ConfigError(`${templatePath}.${key}`, 'is not a supported field');
      }
    }
    const overlay: Record<string, unknown> = {};
    for (const key of APPROVAL_POLICY_KEYS) {
      if (rawTemplate[key] !== undefined) overlay[key] = rawTemplate[key];
    }
    const templateDefaults = parseExtensionApprovalPolicy(
      overlay,
      templatePath,
      groups,
      defaults,
    );
    let templatePolicies: Readonly<
      Partial<Record<ExtensionLifecycleAction, ResolvedExtensionApprovalPolicy>>
    > = Object.freeze({});
    const rawPolicies = rawTemplate['policies'];
    if (rawPolicies !== undefined) {
      if (!isPlainObject(rawPolicies)) {
        throw new ConfigError(`${templatePath}.policies`, 'must be an object');
      }
      const scoped: Partial<Record<ExtensionLifecycleAction, ResolvedExtensionApprovalPolicy>> = {};
      for (const [action, rawPolicy] of Object.entries(rawPolicies)) {
        const policyPath = `${templatePath}.policies.${action}`;
        if (!(EXTENSION_LIFECYCLE_ACTIONS as readonly string[]).includes(action)) {
          throw new ConfigError(policyPath, 'must name a lifecycle action');
        }
        if (!actions.includes(action as ExtensionLifecycleAction)) {
          throw new ConfigError(policyPath, 'must target an action listed in actions');
        }
        scoped[action as ExtensionLifecycleAction] = parseExtensionApprovalPolicy(
          rawPolicy,
          policyPath,
          groups,
          templateDefaults,
        );
      }
      templatePolicies = Object.freeze(scoped);
    }
    templates[name] = Object.freeze({ defaults: templateDefaults, policies: templatePolicies });
  }
  return Object.freeze(templates);
}

/** Validate slot-to-template bindings against the known slot set and defined templates. */
function parseSlotTemplates(
  raw: unknown,
  templates: Readonly<Record<string, ResolvedExtensionApprovalTemplate>>,
): Readonly<Partial<Record<string, string>>> {
  const path = 'extensionLifecycle.approvals.slotTemplates';
  if (!isPlainObject(raw)) {
    throw new ConfigError(path, 'must be an object mapping slot ids to template names');
  }
  const bindings: Partial<Record<string, string>> = {};
  for (const [slotId, rawTemplate] of Object.entries(raw)) {
    const entryPath = `${path}.${slotId}`;
    if (!EXTENSION_SLOT_IDS.includes(slotId)) {
      throw new ConfigError(entryPath, 'must name a known extension slot');
    }
    if (typeof rawTemplate !== 'string' || !Object.hasOwn(templates, rawTemplate)) {
      throw new ConfigError(entryPath, 'must reference a defined approval template');
    }
    bindings[slotId] = rawTemplate;
  }
  return Object.freeze(bindings);
}

/** Validate ordered conditional routing rules against defined templates. */
function parseApprovalRouting(
  raw: unknown,
  templates: Readonly<Record<string, ResolvedExtensionApprovalTemplate>>,
  actions: readonly ExtensionLifecycleAction[],
  path: string,
): readonly ExtensionApprovalRoute[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError(path, 'must be an array of routing rules');
  }
  if (raw.length > MAX_EXTENSION_APPROVAL_ROUTES) {
    throw new ConfigError(path, `must define at most ${MAX_EXTENSION_APPROVAL_ROUTES} routes`);
  }
  const routes: ExtensionApprovalRoute[] = [];
  raw.forEach((entry: unknown, index: number) => {
    const routePath = `${path}[${index}]`;
    if (!isPlainObject(entry)) {
      throw new ConfigError(routePath, 'must be an object');
    }
    for (const key of Object.keys(entry)) {
      if (!APPROVAL_ROUTE_KEYS.has(key)) {
        throw new ConfigError(`${routePath}.${key}`, 'is not a supported field');
      }
    }
    const template = entry['template'];
    if (
      typeof template !== 'string' ||
      !APPROVER_GROUP_NAME_PATTERN.test(template) ||
      !Object.hasOwn(templates, template)
    ) {
      throw new ConfigError(`${routePath}.template`, 'must reference a defined approval template');
    }
    const rawWhen = entry['when'];
    if (!isPlainObject(rawWhen)) {
      throw new ConfigError(`${routePath}.when`, 'must be an object');
    }
    const entries = Object.entries(rawWhen);
    if (entries.length === 0) {
      throw new ConfigError(`${routePath}.when`, 'must define at least one condition');
    }
    const when: Record<string, unknown> = {};
    for (const [key, value] of entries) {
      if (!APPROVAL_ROUTE_CONDITION_KEYS.has(key)) {
        throw new ConfigError(`${routePath}.when.${key}`, 'is not a supported field');
      }
      const fieldPath = `${routePath}.when.${key}`;
      if (key === 'slotId') {
        if (typeof value !== 'string' || !EXTENSION_SLOT_IDS.includes(value)) {
          throw new ConfigError(fieldPath, 'must name a known extension slot');
        }
      } else if (key === 'action') {
        if (typeof value !== 'string' || !(EXTENSION_LIFECYCLE_ACTIONS as readonly string[]).includes(value)) {
          throw new ConfigError(fieldPath, 'must name a lifecycle action');
        }
        if (!actions.includes(value as ExtensionLifecycleAction)) {
          throw new ConfigError(fieldPath, 'must target an action listed in actions');
        }
      } else if (key === 'version') {
        if (typeof value !== 'string' || !EXTENSION_VERSION_PATTERN.test(value)) {
          throw new ConfigError(fieldPath, 'must be a semantic version string');
        }
      } else {
        if (typeof value !== 'string' || value.length === 0 || value.length > MAX_DECIDER_LENGTH) {
          throw new ConfigError(
            fieldPath,
            `must be a non-empty string of at most ${MAX_DECIDER_LENGTH} characters`,
          );
        }
      }
      when[key] = value;
    }
    routes.push(
      Object.freeze({
        when: Object.freeze(when) as ExtensionApprovalRouteCondition,
        template,
      }),
    );
  });
  return Object.freeze(routes);
}

/** Whether every condition a routing rule lists matches the request facts. */
function matchesApprovalRoute(
  when: ExtensionApprovalRouteCondition,
  action: ExtensionLifecycleAction | null,
  slotId: string | null | undefined,
  context: ExtensionApprovalPolicyContext | undefined,
): boolean {
  if (when.action !== undefined && when.action !== action) return false;
  if (when.slotId !== undefined && when.slotId !== slotId) return false;
  if (when.version !== undefined && when.version !== context?.version) return false;
  if (when.requestedBy !== undefined && when.requestedBy !== context?.requestedBy) return false;
  return true;
}

/** Pick the template governing a request: explicit override, first matching route, then slot binding. */
function resolveApprovalTemplate(
  settings: ResolvedExtensionApprovalSettings,
  action: ExtensionLifecycleAction | null,
  slotId: string | null | undefined,
  context: ExtensionApprovalPolicyContext | undefined,
): ResolvedExtensionApprovalTemplate | undefined {
  const explicit = context?.template;
  if (explicit !== undefined && Object.hasOwn(settings.templates, explicit)) {
    return settings.templates[explicit];
  }
  for (const route of settings.routing) {
    if (matchesApprovalRoute(route.when, action, slotId, context)) {
      const template = settings.templates[route.template];
      if (template !== undefined) return template;
    }
  }
  const slotName =
    slotId === undefined ||
    slotId === null ||
    !Object.hasOwn(settings.slotTemplates, slotId)
      ? undefined
      : settings.slotTemplates[slotId];
  if (slotName === undefined || !Object.hasOwn(settings.templates, slotName)) return undefined;
  return settings.templates[slotName];
}

/**
 * Resolve the approval policy that governs one action, or the globals when
 * `action` is `null` (for example a record whose slot is not yet known).
 *
 * Precedence: an explicit `context.template` (used for escalated records),
 * then the first matching rule in `routing` (matching any of slot, action,
 * version or requester), then the slot's template from `slotTemplates`, then
 * the deployment-wide per-action policy and defaults. A chosen template's
 * per-action override wins over its resolved defaults.
 */
export function resolveExtensionApprovalPolicy(
  settings: ResolvedExtensionApprovalSettings,
  action: ExtensionLifecycleAction | null,
  slotId?: string | null,
  context?: ExtensionApprovalPolicyContext,
): ResolvedExtensionApprovalPolicy {
  const template = resolveApprovalTemplate(settings, action, slotId, context);
  if (template !== undefined) {
    const scoped = action === null ? undefined : template.policies[action];
    return scoped ?? template.defaults;
  }
  const scoped = action === null ? undefined : settings.policies[action];
  if (scoped !== undefined) return scoped;
  return materialisePolicy({
    requiredApprovals: settings.requiredApprovals,
    ttlMs: settings.ttlMs,
    ...(settings.approvers === undefined ? {} : { approvers: settings.approvers }),
    forbidSelfApproval: settings.forbidSelfApproval,
  });
}

/** Validate extension approval settings; `actions` is materialised to all actions. */
export function parseExtensionApprovalSettings(value: unknown): ResolvedExtensionApprovalSettings {
  if (!isPlainObject(value)) {
    throw new ConfigError('extensionLifecycle.approvals', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!APPROVAL_SETTINGS_KEYS.has(key)) {
      throw new ConfigError(`extensionLifecycle.approvals.${key}`, 'is not a supported field');
    }
  }
  const gateValue = value['gate'];
  if (!isPlainObject(gateValue) || typeof gateValue['authorize'] !== 'function') {
    throw new ConfigError('extensionLifecycle.approvals.gate', 'must provide an authorize function');
  }
  const gate = gateValue as unknown as ExtensionLifecycleGate;
  let actions: readonly ExtensionLifecycleAction[] = EXTENSION_LIFECYCLE_ACTIONS;
  const rawActions = value['actions'];
  if (rawActions !== undefined) {
    if (!Array.isArray(rawActions) || rawActions.length === 0) {
      throw new ConfigError('extensionLifecycle.approvals.actions', 'must be a non-empty array');
    }
    const seen = new Set<string>();
    const selected: ExtensionLifecycleAction[] = [];
    for (const entry of rawActions) {
      if (
        typeof entry !== 'string' ||
        !(EXTENSION_LIFECYCLE_ACTIONS as readonly string[]).includes(entry)
      ) {
        throw new ConfigError(
          'extensionLifecycle.approvals.actions',
          'must contain only lifecycle actions',
        );
      }
      if (seen.has(entry)) {
        throw new ConfigError('extensionLifecycle.approvals.actions', 'must not contain duplicates');
      }
      seen.add(entry);
      selected.push(entry as ExtensionLifecycleAction);
    }
    actions = Object.freeze(selected);
  }
  const rawGroups = value['approverGroups'];
  let approverGroups: Readonly<Record<string, readonly string[]>> | undefined;
  let expandedGroups: Readonly<Record<string, readonly string[]>> | undefined;
  if (rawGroups !== undefined) {
    const groupsPath = 'extensionLifecycle.approvals.approverGroups';
    approverGroups = parseApproverGroups(rawGroups, groupsPath);
    expandedGroups = expandApproverGroups(approverGroups, groupsPath);
  }
  const rawRoles = value['roles'];
  let rolesConfigured: Readonly<Record<string, ExtensionApprovalRole>> | undefined;
  let resolvedRoles: Readonly<Record<string, readonly string[]>> = Object.freeze({});
  if (rawRoles !== undefined) {
    const rolesPath = 'extensionLifecycle.approvals.roles';
    rolesConfigured = parseApproverRoles(rawRoles, approverGroups ?? {}, rolesPath);
    resolvedRoles = expandApproverRoles(rolesConfigured, expandedGroups ?? {}, rolesPath);
  }
  const refs = mergeApproverRefs(expandedGroups, resolvedRoles);
  const rawTtl = value['ttlMs'];
  const ttlMs =
    rawTtl === undefined
      ? DEFAULT_EXTENSION_APPROVAL_TTL_MS
      : parseBoundedInteger(
          rawTtl,
          'extensionLifecycle.approvals.ttlMs',
          MIN_EXTENSION_APPROVAL_TTL_MS,
          MAX_EXTENSION_APPROVAL_TTL_MS,
        );
  const rawNearDue = value['nearDueMs'];
  const nearDueMs =
    rawNearDue === undefined
      ? DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS
      : parseBoundedInteger(
          rawNearDue,
          'extensionLifecycle.approvals.nearDueMs',
          0,
          MAX_EXTENSION_APPROVAL_NEAR_DUE_MS,
        );
  const rawQuorum = value['requiredApprovals'];
  const requiredApprovals =
    rawQuorum === undefined
      ? MIN_EXTENSION_APPROVAL_QUORUM
      : parseBoundedInteger(
          rawQuorum,
          'extensionLifecycle.approvals.requiredApprovals',
          MIN_EXTENSION_APPROVAL_QUORUM,
          MAX_EXTENSION_APPROVAL_QUORUM,
        );
  const rawApprovers = value['approvers'];
  const approvers =
    rawApprovers === undefined
      ? undefined
      : parseApproverRefs(rawApprovers, 'extensionLifecycle.approvals.approvers', refs);
  const rawForbid = value['forbidSelfApproval'];
  let forbidSelfApproval = false;
  if (rawForbid !== undefined) {
    if (typeof rawForbid !== 'boolean') {
      throw new ConfigError('extensionLifecycle.approvals.forbidSelfApproval', 'must be a boolean');
    }
    forbidSelfApproval = rawForbid;
  }
  const defaults = materialisePolicy({
    requiredApprovals,
    ttlMs,
    ...(approvers === undefined ? {} : { approvers }),
    forbidSelfApproval,
  });
  let policies: Readonly<
    Partial<Record<ExtensionLifecycleAction, ResolvedExtensionApprovalPolicy>>
  > = Object.freeze({});
  const rawPolicies = value['policies'];
  if (rawPolicies !== undefined) {
    if (!isPlainObject(rawPolicies)) {
      throw new ConfigError('extensionLifecycle.approvals.policies', 'must be an object');
    }
    const scoped: Partial<Record<ExtensionLifecycleAction, ResolvedExtensionApprovalPolicy>> = {};
    for (const [action, rawPolicy] of Object.entries(rawPolicies)) {
      const policyPath = `extensionLifecycle.approvals.policies.${action}`;
      if (!(EXTENSION_LIFECYCLE_ACTIONS as readonly string[]).includes(action)) {
        throw new ConfigError(policyPath, 'must name a lifecycle action');
      }
      if (!actions.includes(action as ExtensionLifecycleAction)) {
        throw new ConfigError(policyPath, 'must target an action listed in actions');
      }
      scoped[action as ExtensionLifecycleAction] = parseExtensionApprovalPolicy(
        rawPolicy,
        policyPath,
        refs,
        defaults,
      );
    }
    policies = Object.freeze(scoped);
  }
  const rawTemplates = value['templates'];
  const templates =
    rawTemplates === undefined
      ? Object.freeze({})
      : parseApprovalTemplates(
          rawTemplates,
          'extensionLifecycle.approvals.templates',
          refs,
          actions,
          defaults,
        );
  const rawSlotTemplates = value['slotTemplates'];
  const slotTemplates =
    rawSlotTemplates === undefined
      ? Object.freeze({})
      : parseSlotTemplates(rawSlotTemplates, templates);
  const rawRouting = value['routing'];
  const routing: readonly ExtensionApprovalRoute[] =
    rawRouting === undefined
      ? Object.freeze([])
      : parseApprovalRouting(
          rawRouting,
          templates,
          actions,
          'extensionLifecycle.approvals.routing',
        );
  const rawReminder = value['reminder'];
  let reminder: ResolvedExtensionApprovalReminder | undefined;
  if (rawReminder !== undefined) {
    reminder = parseApprovalReminderSettings(rawReminder, templates);
    if (typeof gate.remind !== 'function') {
      throw new ConfigError(
        'extensionLifecycle.approvals.reminder',
        'requires a gate with a remind function',
      );
    }
    if (
      (reminder.escalateTo !== undefined || reminder.escalationChain !== undefined) &&
      typeof gate.escalate !== 'function'
    ) {
      throw new ConfigError(
        reminder.escalateTo !== undefined
          ? 'extensionLifecycle.approvals.reminder.escalateTo'
          : 'extensionLifecycle.approvals.reminder.escalationChain',
        'requires a gate with an escalate function',
      );
    }
  }
  const rawAlarms = value['alarms'];
  let alarms: ResolvedExtensionApprovalAlarm | undefined;
  if (rawAlarms !== undefined) {
    alarms = parseApprovalAlarmSettings(rawAlarms);
    if (typeof gate.alarm !== 'function') {
      throw new ConfigError(
        'extensionLifecycle.approvals.alarms',
        'requires a gate with an alarm function',
      );
    }
  }
  return Object.freeze({
    gate,
    actions,
    ttlMs,
    nearDueMs,
    requiredApprovals,
    ...(approvers === undefined ? {} : { approvers }),
    ...(approverGroups === undefined ? {} : { approverGroups }),
    policies,
    templates,
    slotTemplates,
    ...(rolesConfigured === undefined ? {} : { roles: rolesConfigured }),
    routing,
    ...(reminder === undefined ? {} : { reminder }),
    ...(alarms === undefined ? {} : { alarms }),
    forbidSelfApproval,
  });
}

/** Validate an approve or reject body; an absent body is an empty decision. */
export function parseExtensionApprovalDecisionBody(body: unknown): ExtensionApprovalDecisionBody {
  if (body === undefined) return {};
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!DECISION_BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const decidedByValue = body['decidedBy'];
  let decidedBy: string | undefined;
  if (decidedByValue !== undefined) {
    if (
      typeof decidedByValue !== 'string' ||
      decidedByValue.length === 0 ||
      decidedByValue.length > MAX_DECIDER_LENGTH
    ) {
      invalid(`body.decidedBy must be a non-empty string of at most ${MAX_DECIDER_LENGTH} characters`);
    }
    decidedBy = decidedByValue;
  }
  const reasonValue = body['reason'];
  let reason: string | undefined;
  if (reasonValue !== undefined) {
    if (
      typeof reasonValue !== 'string' ||
      reasonValue.length === 0 ||
      reasonValue.length > MAX_REASON_LENGTH
    ) {
      invalid(`body.reason must be a non-empty string of at most ${MAX_REASON_LENGTH} characters`);
    }
    reason = reasonValue;
  }
  return {
    ...(decidedBy === undefined ? {} : { decidedBy }),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Validate the common alarm targeting fields of an ack or snooze body. */
function parseAlarmTarget(
  body: Record<string, unknown>,
  keys: ReadonlySet<string>,
): { readonly kind: ExtensionApprovalAlarmKind; readonly deadlineAt: number } {
  for (const key of Object.keys(body)) {
    if (!keys.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const kind = body['kind'];
  if (kind !== 'near-due' && kind !== 'expired') {
    invalid("body.kind must be 'near-due' or 'expired'");
  }
  const deadlineAt = body['deadlineAt'];
  if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < 0) {
    invalid('body.deadlineAt must be a non-negative integer timestamp');
  }
  return { kind, deadlineAt };
}

/** Validate one optional actor field on an alarm ack or snooze body. */
function parseAlarmActorField(
  body: Record<string, unknown>,
  key: 'acknowledgedBy' | 'snoozedBy',
): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_DECIDER_LENGTH) {
    invalid(`body.${key} must be a non-empty string of at most ${MAX_DECIDER_LENGTH} characters`);
  }
  return value;
}

/** Parse the `limit` query parameter of the alarm activity read; omitted answers `undefined`. */
export function parseExtensionApprovalAlarmActivityLimit(url: URL): number | undefined {
  const raw = url.searchParams.get('limit');
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY}]`,
    );
  }
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `limit must be an integer in [1, ${MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY}]`,
    );
  }
  return limit;
}

/** Parse and validate the shared alarm activity filter query parameters. */
function parseAlarmActivityFilterQuery(url: URL): ExtensionApprovalAlarmActivityFilter {
  const activityRaw = url.searchParams.get('activity');
  let activity: ExtensionApprovalAlarmActivityKind | undefined;
  if (activityRaw !== null) {
    if (activityRaw !== 'acknowledged' && activityRaw !== 'snoozed') {
      throw new NovaError('E_VALIDATION_FAILED', 'activity must be acknowledged or snoozed');
    }
    activity = activityRaw;
  }
  const kindRaw = url.searchParams.get('kind');
  let kind: ExtensionApprovalAlarmKind | undefined;
  if (kindRaw !== null) {
    if (kindRaw !== 'near-due' && kindRaw !== 'expired') {
      throw new NovaError('E_VALIDATION_FAILED', 'kind must be near-due or expired');
    }
    kind = kindRaw;
  }
  const slotRaw = url.searchParams.get('slotId');
  let slotId: string | undefined;
  if (slotRaw !== null) {
    if (!EXTENSION_SLOT_IDS.includes(slotRaw)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `slotId must be one of ${EXTENSION_SLOT_IDS.join(', ')}`,
      );
    }
    slotId = slotRaw;
  }
  const approvalRaw = url.searchParams.get('approvalId');
  let approvalId: string | undefined;
  if (approvalRaw !== null) {
    if (approvalRaw.length === 0 || approvalRaw.length > MAX_APPROVAL_ID_LENGTH) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `approvalId must be a non-empty string of at most ${MAX_APPROVAL_ID_LENGTH} characters`,
      );
    }
    approvalId = approvalRaw;
  }
  const actorRaw = url.searchParams.get('actor');
  let actor: string | undefined;
  if (actorRaw !== null) {
    if (actorRaw.length === 0 || actorRaw.length > MAX_DECIDER_LENGTH) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `actor must be a non-empty string of at most ${MAX_DECIDER_LENGTH} characters`,
      );
    }
    actor = actorRaw;
  }
  const bounds: { since?: number; until?: number } = {};
  for (const name of ['since', 'until'] as const) {
    const raw = url.searchParams.get(name);
    if (raw === null) continue;
    if (!/^\d+$/.test(raw)) {
      throw new NovaError('E_VALIDATION_FAILED', `${name} must be a non-negative integer`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) {
      throw new NovaError('E_VALIDATION_FAILED', `${name} must be a non-negative integer`);
    }
    bounds[name] = value;
  }
  if (bounds.since !== undefined && bounds.until !== undefined && bounds.since > bounds.until) {
    throw new NovaError('E_VALIDATION_FAILED', 'since must not be after until');
  }
  return {
    ...(activity === undefined ? {} : { activity }),
    ...(kind === undefined ? {} : { kind }),
    ...(slotId === undefined ? {} : { slotId }),
    ...(approvalId === undefined ? {} : { approvalId }),
    ...(actor === undefined ? {} : { actor }),
    ...bounds,
  };
}

function parseAlarmActivityCursor(url: URL, name: 'before' | 'after'): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const minimum = name === 'before' ? 1 : 0;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be ${name === 'before' ? 'a positive' : 'a non-negative'} integer`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `${name} must be ${name === 'before' ? 'a positive' : 'a non-negative'} integer`,
    );
  }
  return value;
}

/**
 * Parse every filter and cursor parameter of the alarm activity read route.
 * Unknown keys are rejected by the HTTP router before this parser runs.
 */
export function parseExtensionApprovalAlarmActivityQuery(
  url: URL,
): ExtensionApprovalAlarmActivityPageQuery {
  const limit = parseExtensionApprovalAlarmActivityLimit(url);
  const before = parseAlarmActivityCursor(url, 'before');
  const after = parseAlarmActivityCursor(url, 'after');
  if (before !== undefined && after !== undefined && after >= before) {
    throw new NovaError('E_VALIDATION_FAILED', 'after must be less than before');
  }
  const filter = parseAlarmActivityFilterQuery(url);
  return {
    ...filter,
    ...(limit === undefined ? {} : { limit }),
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
  };
}

/** Parse the alarm activity export query, including the serialisation format. */
export function parseExtensionApprovalAlarmActivityExportQuery(
  url: URL,
): ExtensionApprovalAlarmActivityExportQuery {
  const formatRaw = url.searchParams.get('format') ?? 'csv';
  if (formatRaw !== 'csv' && formatRaw !== 'ndjson') {
    throw new NovaError('E_VALIDATION_FAILED', 'format must be csv or ndjson');
  }
  return { format: formatRaw, ...parseAlarmActivityFilterQuery(url) };
}

/** Render one RFC 4180 CSV cell, quoting commas, quotes and line breaks. */
function alarmActivityCsvCell(value: string | number | undefined): string {
  if (value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * Render alarm activity entries as RFC 4180 CSV with a stable header row.
 * Entries keep the given order; unnamed actors and acknowledgements leave
 * their optional columns empty.
 */
export function renderExtensionApprovalAlarmActivityCsv(
  entries: readonly ExtensionApprovalAlarmActivity[],
): string {
  const lines = [
    'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil',
  ];
  for (const entry of entries) {
    lines.push(
      [
        alarmActivityCsvCell(entry.sequence),
        alarmActivityCsvCell(entry.at),
        alarmActivityCsvCell(entry.activity),
        alarmActivityCsvCell(entry.kind),
        alarmActivityCsvCell(entry.slotId),
        alarmActivityCsvCell(entry.approvalId),
        alarmActivityCsvCell(entry.deadlineAt),
        alarmActivityCsvCell(entry.actor),
        alarmActivityCsvCell(entry.snoozedUntil),
      ].join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** Render alarm activity entries as newline-delimited JSON, oldest first. */
export function renderExtensionApprovalAlarmActivityNdjson(
  entries: readonly ExtensionApprovalAlarmActivity[],
): string {
  return entries.length === 0 ? '' : `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

/** Render one alarm activity export in the requested serialisation format. */
export function renderExtensionApprovalAlarmActivityExport(
  entries: readonly ExtensionApprovalAlarmActivity[],
  format: ExtensionApprovalAlarmActivityExportFormat,
): string {
  return format === 'csv'
    ? renderExtensionApprovalAlarmActivityCsv(entries)
    : renderExtensionApprovalAlarmActivityNdjson(entries);
}

/** Validate an alarm acknowledgement body. */
export function parseExtensionApprovalAlarmAckBody(body: unknown): ExtensionApprovalAlarmAckBody {
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  const target = parseAlarmTarget(body, ALARM_ACK_BODY_KEYS);
  const acknowledgedBy = parseAlarmActorField(body, 'acknowledgedBy');
  return {
    kind: target.kind,
    deadlineAt: target.deadlineAt,
    ...(acknowledgedBy === undefined ? {} : { acknowledgedBy }),
  };
}

/** Validate an alarm snooze body. */
export function parseExtensionApprovalAlarmSnoozeBody(
  body: unknown,
): ExtensionApprovalAlarmSnoozeBody {
  if (!isPlainObject(body)) invalid('body must be a JSON object');
  const target = parseAlarmTarget(body, ALARM_SNOOZE_BODY_KEYS);
  const rawSnoozeMs = body['snoozeMs'];
  let snoozeMs: number | undefined;
  if (rawSnoozeMs !== undefined) {
    if (
      typeof rawSnoozeMs !== 'number' ||
      !Number.isInteger(rawSnoozeMs) ||
      rawSnoozeMs < MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS ||
      rawSnoozeMs > MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS
    ) {
      invalid(
        `body.snoozeMs must be an integer in [${MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS}, ${MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS}]`,
      );
    }
    snoozeMs = rawSnoozeMs;
  }
  const snoozedBy = parseAlarmActorField(body, 'snoozedBy');
  return {
    kind: target.kind,
    deadlineAt: target.deadlineAt,
    ...(snoozeMs === undefined ? {} : { snoozeMs }),
    ...(snoozedBy === undefined ? {} : { snoozedBy }),
  };
}

/**
 * Validate a gate's answer before the surface acts on it.
 *
 * Rejects unknown fields and malformed reasons so a gate that answers
 * `{"decision":"allow","extra":true}` fails closed instead of being guessed at.
 */
export function parseExtensionGateDecision(value: unknown): ExtensionGateDecision {
  if (!isPlainObject(value)) {
    throw new Error('gate decision must be a JSON object');
  }
  for (const key of Object.keys(value)) {
    if (!GATE_DECISION_KEYS.has(key)) {
      throw new Error(`gate decision field ${key} is not supported`);
    }
  }
  const decision = value['decision'];
  if (typeof decision !== 'string' || !GATE_DECISIONS.includes(decision)) {
    throw new Error("gate decision must be 'allow', 'deny' or 'pending'");
  }
  const reasonValue = value['reason'];
  let reason: string | undefined;
  if (reasonValue !== undefined) {
    if (
      typeof reasonValue !== 'string' ||
      reasonValue.length === 0 ||
      reasonValue.length > MAX_REASON_LENGTH
    ) {
      throw new Error(`gate decision reason must be a non-empty string of at most ${MAX_REASON_LENGTH} characters`);
    }
    reason = reasonValue;
  }
  return Object.freeze({
    decision: decision as ExtensionGateDecision['decision'],
    ...(reason === undefined ? {} : { reason }),
  });
}

/**
 * Build an approval gate that asks an external HTTP system for its decision.
 *
 * The request is POSTed as the approval request JSON; the system answers a JSON
 * object `{"decision":"allow"|"deny"|"pending","reason"?:string}`. `token` is
 * sent as a bearer credential and is never echoed into errors or decisions.
 */
export function createWebhookExtensionGate(options: WebhookExtensionGateOptions): ExtensionLifecycleGate {
  if (!isPlainObject(options)) {
    throw new ConfigError('extensionApprovalGate', 'must be an object');
  }
  for (const key of Object.keys(options)) {
    if (!WEBHOOK_OPTION_KEYS.has(key)) {
      throw new ConfigError(`extensionApprovalGate.${key}`, 'is not a supported field');
    }
  }
  const url = options['url'];
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new ConfigError('extensionApprovalGate.url', 'must be a non-empty URL string');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new ConfigError('extensionApprovalGate.url', 'must be an absolute URL');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new ConfigError('extensionApprovalGate.url', "must use the 'http' or 'https' protocol");
  }
  const tokenValue = options['token'];
  let token: string | undefined;
  if (tokenValue !== undefined) {
    if (
      typeof tokenValue !== 'string' ||
      tokenValue.length === 0 ||
      tokenValue.length > MAX_WEBHOOK_TOKEN_LENGTH
    ) {
      throw new ConfigError('extensionApprovalGate.token', 'must be a non-empty string');
    }
    token = tokenValue;
  }
  const timeoutValue = options['timeoutMs'];
  let timeoutMs = DEFAULT_EXTENSION_APPROVAL_TIMEOUT_MS;
  if (timeoutValue !== undefined) {
    if (
      typeof timeoutValue !== 'number' ||
      !Number.isInteger(timeoutValue) ||
      timeoutValue < 1 ||
      timeoutValue > MAX_EXTENSION_APPROVAL_TIMEOUT_MS
    ) {
      throw new ConfigError(
        'extensionApprovalGate.timeoutMs',
        `must be an integer in [1, ${MAX_EXTENSION_APPROVAL_TIMEOUT_MS}]`,
      );
    }
    timeoutMs = timeoutValue;
  }
  const fetchValue = options['fetch'];
  let fetchImpl: WebhookGateFetch;
  if (fetchValue === undefined) {
    fetchImpl = globalThis.fetch as WebhookGateFetch;
  } else if (typeof fetchValue === 'function') {
    fetchImpl = fetchValue as WebhookGateFetch;
  } else {
    throw new ConfigError('extensionApprovalGate.fetch', 'must be a function');
  }
  const post = async (
    request: ExtensionLifecycleApprovalRequest,
    extraHeaders: Readonly<Record<string, string>>,
  ): Promise<WebhookGateFetchResponse> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      ...extraHeaders,
    };
    if (token !== undefined) headers['authorization'] = `Bearer ${token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`approval webhook answered HTTP ${response.status}`);
      }
      return response;
    } finally {
      clearTimeout(timer);
    }
  };
  return Object.freeze({
    async authorize(request: ExtensionLifecycleApprovalRequest): Promise<ExtensionGateDecision> {
      const response = await post(request, {});
      return parseExtensionGateDecision(await response.json());
    },
    async remind(
      request: ExtensionLifecycleApprovalRequest,
      reminder: ExtensionLifecycleApprovalReminder,
    ): Promise<void> {
      await post(request, {
        'x-nova-approval-id': reminder.approvalId,
        'x-nova-approval-reminder': String(reminder.attempt),
      });
      // A reminder only asks the external system to notify; its answer body is ignored.
    },
    async escalate(
      request: ExtensionLifecycleApprovalRequest,
      escalation: ExtensionLifecycleApprovalEscalation,
    ): Promise<void> {
      await post(request, {
        'x-nova-approval-id': escalation.approvalId,
        'x-nova-approval-escalation': escalation.template,
      });
      // An escalation only routes the request to its next level; its answer body is ignored.
    },
    async alarm(
      request: ExtensionLifecycleApprovalRequest,
      alarm: ExtensionLifecycleApprovalAlarm,
    ): Promise<void> {
      await post(request, {
        'x-nova-approval-id': alarm.approvalId,
        'x-nova-approval-alarm': alarm.kind,
        'x-nova-approval-deadline': String(alarm.deadlineAt),
      });
      // An alarm only notifies the external system; its answer body is ignored.
    },
  });
}

/** Validate an optional bounded non-empty text field read from disk. */
function validOptionalText(value: unknown, max: number): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= max);
}

/** Validate an optional non-negative integer timestamp read from disk. */
function validOptionalInteger(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

interface StoredApprovalFields {
  readonly decidedAt: unknown;
  readonly decidedBy: unknown;
  readonly reason: unknown;
  readonly executedAt: unknown;
  readonly failureCode: unknown;
  readonly expiredAt: unknown;
}

/** Reject optional fields that contradict the lifecycle state of a stored record. */
function validApprovalStateShape(
  state: ExtensionApprovalState,
  requiredApprovals: number,
  signatureCount: number,
  fields: StoredApprovalFields,
): boolean {
  switch (state) {
    case 'pending':
      return (
        fields.decidedAt === undefined &&
        fields.decidedBy === undefined &&
        fields.reason === undefined &&
        fields.executedAt === undefined &&
        fields.failureCode === undefined &&
        fields.expiredAt === undefined &&
        signatureCount < requiredApprovals
      );
    case 'approved':
      return (
        fields.decidedAt !== undefined &&
        fields.failureCode === undefined &&
        fields.expiredAt === undefined &&
        signatureCount === requiredApprovals
      );
    case 'rejected':
      return (
        fields.decidedAt !== undefined &&
        fields.executedAt === undefined &&
        fields.failureCode === undefined &&
        fields.expiredAt === undefined &&
        signatureCount < requiredApprovals
      );
    case 'failed':
      return (
        fields.decidedAt !== undefined &&
        fields.executedAt !== undefined &&
        fields.failureCode !== undefined &&
        fields.expiredAt === undefined &&
        signatureCount === requiredApprovals
      );
    case 'expired':
      return (
        fields.expiredAt !== undefined &&
        fields.decidedAt === undefined &&
        fields.decidedBy === undefined &&
        fields.reason === undefined &&
        fields.executedAt === undefined &&
        fields.failureCode === undefined &&
        signatureCount < requiredApprovals
      );
  }
}

/** Parse one signature read from a ledger file; any deviation answers `null`. */
function parseStoredSignature(value: unknown): ExtensionApprovalSignature | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!STORED_SIGNATURE_KEYS.has(key)) return null;
  }
  const decidedAt = value['decidedAt'];
  if (typeof decidedAt !== 'number' || !Number.isInteger(decidedAt) || decidedAt < 0) return null;
  const approver = value['approver'];
  if (!validOptionalText(approver, MAX_DECIDER_LENGTH)) return null;
  const reason = value['reason'];
  if (!validOptionalText(reason, MAX_REASON_LENGTH)) return null;
  return Object.freeze({
    ...(approver === undefined ? {} : { approver: approver as string }),
    decidedAt,
    ...(reason === undefined ? {} : { reason: reason as string }),
  });
}

/** Derive the single signature a schema-1 record implied from its decision fields. */
function derivedLegacySignatures(
  state: ExtensionApprovalState,
  requiredApprovals: number,
  fields: StoredApprovalFields,
): readonly ExtensionApprovalSignature[] {
  if (requiredApprovals !== 1) return Object.freeze([]);
  if (state !== 'approved' && state !== 'failed') return Object.freeze([]);
  if (typeof fields.decidedAt !== 'number') return Object.freeze([]);
  const approver = fields.decidedBy as string | undefined;
  const reason = fields.reason as string | undefined;
  return Object.freeze([
    Object.freeze({
      ...(approver === undefined ? {} : { approver }),
      decidedAt: fields.decidedAt,
      ...(reason === undefined ? {} : { reason }),
    }),
  ]);
}

/** Parse alarm retry state read from a ledger; any deviation answers `null`. */
function parseStoredAlarmRetry(
  value: unknown,
  requestedAt: number,
): ExtensionApprovalAlarmRetry | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (key !== 'deadlineAt' && key !== 'attempts' && key !== 'retryAt') return null;
  }
  const deadlineAt = value['deadlineAt'];
  const attempts = value['attempts'];
  const retryAt = value['retryAt'];
  if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < requestedAt) {
    return null;
  }
  if (
    typeof attempts !== 'number' ||
    !Number.isInteger(attempts) ||
    attempts < 1 ||
    attempts > MAX_STORED_APPROVAL_ALARM_ATTEMPTS
  ) {
    return null;
  }
  if (typeof retryAt !== 'number' || !Number.isInteger(retryAt) || retryAt < 0) return null;
  return Object.freeze({ deadlineAt, attempts, retryAt });
}

/** Parse one stored alarm acknowledgement for `kind`; any deviation answers `null`. */
function parseStoredAlarmAck(
  value: unknown,
  kind: ExtensionApprovalAlarmKind,
  state: ExtensionApprovalState,
  requestedAt: number,
  expiredAt: number | undefined,
  deliveredDeadlineAt: number | undefined,
): ExtensionApprovalAlarmAck | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (key !== 'deadlineAt' && key !== 'acknowledgedAt' && key !== 'acknowledgedBy') return null;
  }
  const deadlineAt = value['deadlineAt'];
  const acknowledgedAt = value['acknowledgedAt'];
  const acknowledgedBy = value['acknowledgedBy'];
  if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < requestedAt) {
    return null;
  }
  if (
    typeof acknowledgedAt !== 'number' ||
    !Number.isInteger(acknowledgedAt) ||
    acknowledgedAt < requestedAt
  ) {
    return null;
  }
  if (!validOptionalText(acknowledgedBy, MAX_DECIDER_LENGTH)) return null;
  if (kind === 'near-due') {
    if (state !== 'pending' || deliveredDeadlineAt !== deadlineAt) return null;
  } else if (
    state !== 'expired' ||
    expiredAt === undefined ||
    deadlineAt !== expiredAt ||
    deliveredDeadlineAt !== deadlineAt
  ) {
    return null;
  }
  return Object.freeze({
    deadlineAt,
    acknowledgedAt,
    ...(acknowledgedBy === undefined ? {} : { acknowledgedBy: acknowledgedBy as string }),
  });
}

/** Parse one stored alarm snooze for `kind`; any deviation answers `null`. */
function parseStoredAlarmSnooze(
  value: unknown,
  kind: ExtensionApprovalAlarmKind,
  state: ExtensionApprovalState,
  requestedAt: number,
  expiredAt: number | undefined,
  deliveredDeadlineAt: number | undefined,
): ExtensionApprovalAlarmSnooze | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (key !== 'deadlineAt' && key !== 'snoozedUntil' && key !== 'snoozedBy') return null;
  }
  const deadlineAt = value['deadlineAt'];
  const snoozedUntil = value['snoozedUntil'];
  const snoozedBy = value['snoozedBy'];
  if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < requestedAt) {
    return null;
  }
  if (
    typeof snoozedUntil !== 'number' ||
    !Number.isInteger(snoozedUntil) ||
    snoozedUntil < requestedAt
  ) {
    return null;
  }
  if (!validOptionalText(snoozedBy, MAX_DECIDER_LENGTH)) return null;
  if (kind === 'near-due') {
    if (state !== 'pending' || deliveredDeadlineAt === deadlineAt) return null;
  } else if (
    state !== 'expired' ||
    expiredAt === undefined ||
    deadlineAt !== expiredAt ||
    deliveredDeadlineAt === deadlineAt
  ) {
    return null;
  }
  return Object.freeze({
    deadlineAt,
    snoozedUntil,
    ...(snoozedBy === undefined ? {} : { snoozedBy: snoozedBy as string }),
  });
}

/** Next failed-attempt count for an alarm window, starting at one and bounded. */
function alarmRetryAttempts(
  retry: ExtensionApprovalAlarmRetry | undefined,
  deadlineAt: number,
): number {
  const previous = retry !== undefined && retry.deadlineAt === deadlineAt ? retry.attempts : 0;
  const attempts = previous + 1;
  if (attempts > MAX_STORED_APPROVAL_ALARM_ATTEMPTS) {
    throw new NovaError(
      'E_EXTENSION_APPROVAL_LIMIT',
      'alarm retry count reached the storage limit',
      { deadlineAt, attempts },
    );
  }
  return attempts;
}

/** Copy a record without transient alarm progress for transitions that cancel it. */
function withoutAlarmState(record: ExtensionApprovalRecord): ExtensionApprovalRecord {
  const {
    nearDueAlarmRetry: _nearDueRetry,
    expiredAlarmRetry: _expiredRetry,
    nearDueAlarmAck: _nearDueAck,
    expiredAlarmAck: _expiredAck,
    nearDueAlarmSnooze: _nearDueSnooze,
    expiredAlarmSnooze: _expiredSnooze,
    ...rest
  } = record;
  void _nearDueRetry;
  void _expiredRetry;
  void _nearDueAck;
  void _expiredAck;
  void _nearDueSnooze;
  void _expiredSnooze;
  return rest;
}

/** Parse one record read from a ledger file under `schema`; any deviation answers `null`. */
function parseStoredApprovalRecord(value: unknown, schema: number): ExtensionApprovalRecord | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!STORED_APPROVAL_KEYS.has(key)) return null;
  }
  const id = value['id'];
  const slotId = value['slotId'];
  const action = value['action'];
  const version = value['version'];
  const nodeId = value['nodeId'];
  const details = value['details'];
  const state = value['state'];
  const requestedAt = value['requestedAt'];
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_APPROVAL_ID_LENGTH) return null;
  if (typeof slotId !== 'string' || !EXTENSION_SLOT_IDS.includes(slotId)) return null;
  if (
    typeof action !== 'string' ||
    !(EXTENSION_LIFECYCLE_ACTIONS as readonly string[]).includes(action)
  ) {
    return null;
  }
  if (typeof version !== 'string' || (version !== '' && !EXTENSION_VERSION_PATTERN.test(version))) {
    return null;
  }
  if (typeof nodeId !== 'string' || nodeId.length === 0 || nodeId.length > MAX_NODE_ID_LENGTH) {
    return null;
  }
  if (!isPlainObject(details)) return null;
  if (typeof state !== 'string' || !APPROVAL_STATES.includes(state)) return null;
  if (typeof requestedAt !== 'number' || !Number.isInteger(requestedAt) || requestedAt < 0) {
    return null;
  }
  const requestReason = value['requestReason'];
  const requestedBy = value['requestedBy'];
  const requiredApprovalsRaw = value['requiredApprovals'];
  const ttlMsRaw = value['ttlMs'];
  const decidedAt = value['decidedAt'];
  const decidedBy = value['decidedBy'];
  const reason = value['reason'];
  const executedAt = value['executedAt'];
  const failureCode = value['failureCode'];
  const expiredAt = value['expiredAt'];
  const remindersRaw = value['reminders'];
  const lastRemindedAtRaw = value['lastRemindedAt'];
  if (!validOptionalText(requestReason, MAX_REASON_LENGTH)) return null;
  if (!validOptionalText(requestedBy, MAX_DECIDER_LENGTH)) return null;
  if (!validOptionalText(decidedBy, MAX_DECIDER_LENGTH)) return null;
  if (!validOptionalText(reason, MAX_REASON_LENGTH)) return null;
  if (!validOptionalInteger(decidedAt)) return null;
  if (!validOptionalInteger(executedAt)) return null;
  if (!validOptionalInteger(expiredAt)) return null;
  let requiredApprovals = MIN_EXTENSION_APPROVAL_QUORUM;
  if (requiredApprovalsRaw !== undefined) {
    if (
      typeof requiredApprovalsRaw !== 'number' ||
      !Number.isInteger(requiredApprovalsRaw) ||
      requiredApprovalsRaw < MIN_EXTENSION_APPROVAL_QUORUM ||
      requiredApprovalsRaw > MAX_EXTENSION_APPROVAL_QUORUM
    ) {
      return null;
    }
    requiredApprovals = requiredApprovalsRaw;
  }
  let ttlMs: number | undefined;
  if (ttlMsRaw !== undefined) {
    if (
      typeof ttlMsRaw !== 'number' ||
      !Number.isInteger(ttlMsRaw) ||
      ttlMsRaw < MIN_EXTENSION_APPROVAL_TTL_MS ||
      ttlMsRaw > MAX_EXTENSION_APPROVAL_TTL_MS
    ) {
      return null;
    }
    ttlMs = ttlMsRaw;
  }
  if (
    failureCode !== undefined &&
    (typeof failureCode !== 'string' || !isNovaErrorCode(failureCode))
  ) {
    return null;
  }
  const approvalState = state as ExtensionApprovalState;
  const storedFields: StoredApprovalFields = {
    decidedAt,
    decidedBy,
    reason,
    executedAt,
    failureCode,
    expiredAt,
  };
  const signaturesRaw = value['signatures'];
  let signatures: readonly ExtensionApprovalSignature[];
  if (signaturesRaw === undefined) {
    signatures = derivedLegacySignatures(approvalState, requiredApprovals, storedFields);
  } else {
    if (!Array.isArray(signaturesRaw)) return null;
    const parsedSignatures: ExtensionApprovalSignature[] = [];
    for (const entry of signaturesRaw) {
      const signature = parseStoredSignature(entry);
      if (signature === null) return null;
      parsedSignatures.push(signature);
    }
    signatures = Object.freeze(parsedSignatures);
  }
  if (signatures.length > requiredApprovals) return null;
  if (requiredApprovals > 1) {
    const signers = new Set<string>();
    for (const signature of signatures) {
      if (signature.approver === undefined || signers.has(signature.approver)) return null;
      signers.add(signature.approver);
    }
  }
  if (
    !validApprovalStateShape(
      approvalState,
      requiredApprovals,
      signatures.length,
      storedFields,
    )
  ) {
    return null;
  }
  const escalatedAtRaw = value['escalatedAt'];
  const escalatedTemplateRaw = value['escalatedTemplate'];
  const escalationCountRaw = value['escalationCount'];
  let escalatedAt: number | undefined;
  let escalatedTemplate: string | undefined;
  let escalationCount: number | undefined;
  if (
    escalatedAtRaw !== undefined ||
    escalatedTemplateRaw !== undefined ||
    escalationCountRaw !== undefined
  ) {
    if (schema < LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V5) return null;
    if (
      typeof escalatedAtRaw !== 'number' ||
      !Number.isInteger(escalatedAtRaw) ||
      escalatedAtRaw < requestedAt
    ) {
      return null;
    }
    if (
      typeof escalatedTemplateRaw !== 'string' ||
      !APPROVER_GROUP_NAME_PATTERN.test(escalatedTemplateRaw)
    ) {
      return null;
    }
    if (schema < LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V6) {
      if (escalationCountRaw !== undefined) return null;
      escalationCount = 1;
    } else {
      if (
        typeof escalationCountRaw !== 'number' ||
        !Number.isInteger(escalationCountRaw) ||
        escalationCountRaw < 1 ||
        escalationCountRaw > MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN
      ) {
        return null;
      }
      escalationCount = escalationCountRaw;
    }
    escalatedAt = escalatedAtRaw;
    escalatedTemplate = escalatedTemplateRaw;
  }
  let reminders: number | undefined;
  let lastRemindedAt: number | undefined;
  if (remindersRaw !== undefined || lastRemindedAtRaw !== undefined) {
    if (
      typeof remindersRaw !== 'number' ||
      !Number.isInteger(remindersRaw) ||
      remindersRaw < 1 ||
      remindersRaw > MAX_STORED_APPROVAL_REMINDERS
    ) {
      return null;
    }
    if (
      typeof lastRemindedAtRaw !== 'number' ||
      !Number.isInteger(lastRemindedAtRaw) ||
      lastRemindedAtRaw < requestedAt
    ) {
      return null;
    }
    reminders = remindersRaw;
    lastRemindedAt = lastRemindedAtRaw;
  }
  const nearDueAlarmDeadlineAtRaw = value['nearDueAlarmDeadlineAt'];
  const expiredAlarmDeadlineAtRaw = value['expiredAlarmDeadlineAt'];
  let nearDueAlarmDeadlineAt: number | undefined;
  let expiredAlarmDeadlineAt: number | undefined;
  if (nearDueAlarmDeadlineAtRaw !== undefined || expiredAlarmDeadlineAtRaw !== undefined) {
    if (schema < LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V7) return null;
    if (
      nearDueAlarmDeadlineAtRaw !== undefined &&
      (typeof nearDueAlarmDeadlineAtRaw !== 'number' ||
        !Number.isInteger(nearDueAlarmDeadlineAtRaw) ||
        nearDueAlarmDeadlineAtRaw < requestedAt)
    ) {
      return null;
    }
    if (
      expiredAlarmDeadlineAtRaw !== undefined &&
      (typeof expiredAlarmDeadlineAtRaw !== 'number' ||
        !Number.isInteger(expiredAlarmDeadlineAtRaw) ||
        expiredAt === undefined ||
        expiredAlarmDeadlineAtRaw !== expiredAt)
    ) {
      return null;
    }
    nearDueAlarmDeadlineAt = nearDueAlarmDeadlineAtRaw as number | undefined;
    expiredAlarmDeadlineAt = expiredAlarmDeadlineAtRaw as number | undefined;
  }
  const nearDueAlarmRetryRaw = value['nearDueAlarmRetry'];
  const expiredAlarmRetryRaw = value['expiredAlarmRetry'];
  let nearDueAlarmRetry: ExtensionApprovalAlarmRetry | undefined;
  let expiredAlarmRetry: ExtensionApprovalAlarmRetry | undefined;
  if (nearDueAlarmRetryRaw !== undefined || expiredAlarmRetryRaw !== undefined) {
    if (schema < LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V8) return null;
    if (nearDueAlarmRetryRaw !== undefined) {
      const retry = parseStoredAlarmRetry(nearDueAlarmRetryRaw, requestedAt);
      if (retry === null || approvalState !== 'pending') return null;
      if (retry.deadlineAt === nearDueAlarmDeadlineAt) return null;
      nearDueAlarmRetry = retry;
    }
    if (expiredAlarmRetryRaw !== undefined) {
      const retry = parseStoredAlarmRetry(expiredAlarmRetryRaw, requestedAt);
      if (retry === null || approvalState !== 'expired') return null;
      if (expiredAt === undefined || retry.deadlineAt !== expiredAt) return null;
      if (retry.deadlineAt === expiredAlarmDeadlineAt) return null;
      expiredAlarmRetry = retry;
    }
  }
  const nearDueAlarmAckRaw = value['nearDueAlarmAck'];
  const expiredAlarmAckRaw = value['expiredAlarmAck'];
  let nearDueAlarmAck: ExtensionApprovalAlarmAck | undefined;
  let expiredAlarmAck: ExtensionApprovalAlarmAck | undefined;
  if (nearDueAlarmAckRaw !== undefined || expiredAlarmAckRaw !== undefined) {
    if (schema < LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V9) return null;
    if (nearDueAlarmAckRaw !== undefined) {
      const ack = parseStoredAlarmAck(
        nearDueAlarmAckRaw,
        'near-due',
        approvalState,
        requestedAt,
        expiredAt as number | undefined,
        nearDueAlarmDeadlineAt,
      );
      if (ack === null) return null;
      nearDueAlarmAck = ack;
    }
    if (expiredAlarmAckRaw !== undefined) {
      const ack = parseStoredAlarmAck(
        expiredAlarmAckRaw,
        'expired',
        approvalState,
        requestedAt,
        expiredAt as number | undefined,
        expiredAlarmDeadlineAt,
      );
      if (ack === null) return null;
      expiredAlarmAck = ack;
    }
  }
  const nearDueAlarmSnoozeRaw = value['nearDueAlarmSnooze'];
  const expiredAlarmSnoozeRaw = value['expiredAlarmSnooze'];
  let nearDueAlarmSnooze: ExtensionApprovalAlarmSnooze | undefined;
  let expiredAlarmSnooze: ExtensionApprovalAlarmSnooze | undefined;
  if (nearDueAlarmSnoozeRaw !== undefined || expiredAlarmSnoozeRaw !== undefined) {
    if (schema < LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V9) return null;
    if (nearDueAlarmSnoozeRaw !== undefined) {
      const snooze = parseStoredAlarmSnooze(
        nearDueAlarmSnoozeRaw,
        'near-due',
        approvalState,
        requestedAt,
        expiredAt as number | undefined,
        nearDueAlarmDeadlineAt,
      );
      if (snooze === null) return null;
      nearDueAlarmSnooze = snooze;
    }
    if (expiredAlarmSnoozeRaw !== undefined) {
      const snooze = parseStoredAlarmSnooze(
        expiredAlarmSnoozeRaw,
        'expired',
        approvalState,
        requestedAt,
        expiredAt as number | undefined,
        expiredAlarmDeadlineAt,
      );
      if (snooze === null) return null;
      expiredAlarmSnooze = snooze;
    }
  }
  return Object.freeze({
    id,
    slotId,
    action: action as ExtensionLifecycleAction,
    version,
    nodeId,
    details,
    state: approvalState,
    requestedAt,
    ...(requestReason === undefined ? {} : { requestReason: requestReason as string }),
    ...(requestedBy === undefined ? {} : { requestedBy: requestedBy as string }),
    requiredApprovals,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    signatures,
    ...(decidedAt === undefined ? {} : { decidedAt: decidedAt as number }),
    ...(decidedBy === undefined ? {} : { decidedBy: decidedBy as string }),
    ...(reason === undefined ? {} : { reason: reason as string }),
    ...(executedAt === undefined ? {} : { executedAt: executedAt as number }),
    ...(failureCode === undefined ? {} : { failureCode: failureCode as NovaErrorCode }),
    ...(expiredAt === undefined ? {} : { expiredAt: expiredAt as number }),
    ...(reminders === undefined ? {} : { reminders }),
    ...(lastRemindedAt === undefined ? {} : { lastRemindedAt }),
    ...(escalatedAt === undefined ? {} : { escalatedAt }),
    ...(escalatedTemplate === undefined ? {} : { escalatedTemplate }),
    ...(escalationCount === undefined ? {} : { escalationCount }),
    ...(nearDueAlarmDeadlineAt === undefined ? {} : { nearDueAlarmDeadlineAt }),
    ...(expiredAlarmDeadlineAt === undefined ? {} : { expiredAlarmDeadlineAt }),
    ...(nearDueAlarmRetry === undefined ? {} : { nearDueAlarmRetry }),
    ...(expiredAlarmRetry === undefined ? {} : { expiredAlarmRetry }),
    ...(nearDueAlarmAck === undefined ? {} : { nearDueAlarmAck }),
    ...(expiredAlarmAck === undefined ? {} : { expiredAlarmAck }),
    ...(nearDueAlarmSnooze === undefined ? {} : { nearDueAlarmSnooze }),
    ...(expiredAlarmSnooze === undefined ? {} : { expiredAlarmSnooze }),
  });
}

/** Order per-actor alarm counts: named actors by total descending then name, unnamed always last. */
function compareAlarmActors(
  left: ExtensionApprovalAlarmActorCount,
  right: ExtensionApprovalAlarmActorCount,
): number {
  if (left.actor === null || right.actor === null) {
    if (left.actor === null && right.actor === null) return 0;
    return left.actor === null ? 1 : -1;
  }
  if (right.total !== left.total) return right.total - left.total;
  if (left.actor < right.actor) return -1;
  return left.actor > right.actor ? 1 : 0;
}

/** Stored alarm activity fields before the ledger assigns or validates a sequence. */
interface ParsedStoredAlarmActivity {
  readonly sequence?: number;
  readonly activity: ExtensionApprovalAlarmActivityKind;
  readonly kind: ExtensionApprovalAlarmKind;
  readonly approvalId: string;
  readonly slotId: string;
  readonly deadlineAt: number;
  readonly at: number;
  readonly actor?: string;
  readonly snoozedUntil?: number;
}

/**
 * Parse one stored alarm activity entry; any deviation answers `null` so the
 * caller fails the whole ledger as corrupt instead of dropping history.
 * Schema 11 entries must carry a positive sequence; schema 10 entries must not,
 * and the reader numbers them oldest first while migrating.
 */
function parseStoredAlarmActivityEntry(
  value: unknown,
  requireSequence: boolean,
): ParsedStoredAlarmActivity | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (
      key !== 'sequence' &&
      key !== 'activity' &&
      key !== 'kind' &&
      key !== 'approvalId' &&
      key !== 'slotId' &&
      key !== 'deadlineAt' &&
      key !== 'at' &&
      key !== 'actor' &&
      key !== 'snoozedUntil'
    ) {
      return null;
    }
  }
  let sequence: number | undefined;
  if (requireSequence) {
    const rawSequence = value['sequence'];
    if (
      typeof rawSequence !== 'number' ||
      !Number.isSafeInteger(rawSequence) ||
      rawSequence < 1
    ) {
      return null;
    }
    sequence = rawSequence;
  } else if ('sequence' in value) {
    return null;
  }
  const activity = value['activity'];
  if (activity !== 'acknowledged' && activity !== 'snoozed') return null;
  const kind = value['kind'];
  if (kind !== 'near-due' && kind !== 'expired') return null;
  const approvalId = value['approvalId'];
  if (
    typeof approvalId !== 'string' ||
    approvalId.length === 0 ||
    approvalId.length > MAX_APPROVAL_ID_LENGTH
  ) {
    return null;
  }
  const slotId = value['slotId'];
  if (typeof slotId !== 'string' || !EXTENSION_SLOT_IDS.includes(slotId)) return null;
  const deadlineAt = value['deadlineAt'];
  if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < 0) return null;
  const at = value['at'];
  if (typeof at !== 'number' || !Number.isInteger(at) || at < 0) return null;
  const actor = value['actor'];
  if (
    actor !== undefined &&
    (typeof actor !== 'string' || actor.length === 0 || actor.length > MAX_DECIDER_LENGTH)
  ) {
    return null;
  }
  const snoozedUntil = value['snoozedUntil'];
  const base: ParsedStoredAlarmActivity = {
    ...(sequence === undefined ? {} : { sequence }),
    activity,
    kind,
    approvalId,
    slotId,
    deadlineAt,
    at,
    ...(actor === undefined ? {} : { actor }),
  };
  if (activity === 'acknowledged') {
    if (snoozedUntil !== undefined) return null;
    return base;
  }
  if (
    typeof snoozedUntil !== 'number' ||
    !Number.isInteger(snoozedUntil) ||
    snoozedUntil <= at
  ) {
    return null;
  }
  return { ...base, snoozedUntil };
}

/** Contents of one ledger document: the approval records and the alarm activity timeline. */
export interface ExtensionApprovalLedgerDocument {
  readonly records: readonly ExtensionApprovalRecord[];
  readonly alarmActivity: readonly ExtensionApprovalAlarmActivity[];
}

/**
 * Atomically replaced JSON document holding the approval ledger.
 *
 * A missing file is an empty ledger; an unreadable file or one that does not
 * match the schema fails with `E_EXTENSION_APPROVAL_STORE_FAILED` or
 * `E_EXTENSION_APPROVAL_STORE_CORRUPT` instead of being silently discarded.
 * Schema 10 documents add the bounded alarm activity timeline; older schemas
 * must not carry one and read with an empty timeline. Writes go through a
 * sibling temporary file renamed into place with mode `0600`, and a failed
 * write leaves the previous document intact.
 */
export class ExtensionApprovalStore {
  readonly #file: string;

  constructor(file: string) {
    if (typeof file !== 'string' || file.length === 0) {
      throw new ConfigError('extensionApprovals.file', 'must be a non-empty path');
    }
    this.#file = file;
  }

  /** Path of the ledger document this store owns. */
  get file(): string {
    return this.#file;
  }

  /** Read and validate every record and alarm activity entry; records oldest first. */
  read(): ExtensionApprovalLedgerDocument {
    let raw: string;
    try {
      raw = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return Object.freeze({ records: Object.freeze([]), alarmActivity: Object.freeze([]) });
      }
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STORE_FAILED',
        `extension approval ledger ${this.#file} could not be read`,
        { file: this.#file },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STORE_CORRUPT',
        `extension approval ledger ${this.#file} is not valid JSON`,
        { file: this.#file },
      );
    }
    if (
      !isPlainObject(parsed) ||
      typeof parsed['schema'] !== 'number' ||
      !Number.isInteger(parsed['schema']) ||
      parsed['schema'] < LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA ||
      parsed['schema'] > EXTENSION_APPROVAL_STORE_SCHEMA ||
      !Array.isArray(parsed['records'])
    ) {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STORE_CORRUPT',
        `extension approval ledger ${this.#file} does not match schema ${EXTENSION_APPROVAL_STORE_SCHEMA}`,
        { file: this.#file },
      );
    }
    const schema = parsed['schema'] as number;
    const records: ExtensionApprovalRecord[] = [];
    const seen = new Set<string>();
    for (const entry of parsed['records']) {
      const record = parseStoredApprovalRecord(entry, schema);
      if (record === null || seen.has(record.id)) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STORE_CORRUPT',
          `extension approval ledger ${this.#file} holds an invalid record`,
          { file: this.#file },
        );
      }
      seen.add(record.id);
      records.push(record);
    }
    const alarmActivityRaw = parsed['alarmActivity'];
    const alarmActivity: ExtensionApprovalAlarmActivity[] = [];
    if (schema < LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V10) {
      if (alarmActivityRaw !== undefined) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STORE_CORRUPT',
          `extension approval ledger ${this.#file} has an alarm activity timeline in schema ${schema}`,
          { file: this.#file },
        );
      }
    } else {
      if (!Array.isArray(alarmActivityRaw)) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STORE_CORRUPT',
          `extension approval ledger ${this.#file} holds no alarm activity timeline`,
          { file: this.#file },
        );
      }
      const sequenced = schema === EXTENSION_APPROVAL_STORE_SCHEMA;
      let previousSequence = 0;
      for (let index = 0; index < alarmActivityRaw.length; index += 1) {
        const parsedEntry = parseStoredAlarmActivityEntry(alarmActivityRaw[index], sequenced);
        if (parsedEntry === null) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STORE_CORRUPT',
            `extension approval ledger ${this.#file} holds an invalid alarm activity entry`,
            { file: this.#file },
          );
        }
        const sequence = sequenced ? (parsedEntry.sequence as number) : index + 1;
        if (sequenced && sequence <= previousSequence) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STORE_CORRUPT',
            `extension approval ledger ${this.#file} has unordered alarm activity sequences`,
            { file: this.#file },
          );
        }
        previousSequence = sequence;
        alarmActivity.push(
          Object.freeze({
            sequence,
            activity: parsedEntry.activity,
            kind: parsedEntry.kind,
            approvalId: parsedEntry.approvalId,
            slotId: parsedEntry.slotId,
            deadlineAt: parsedEntry.deadlineAt,
            at: parsedEntry.at,
            ...(parsedEntry.actor === undefined ? {} : { actor: parsedEntry.actor }),
            ...(parsedEntry.snoozedUntil === undefined
              ? {}
              : { snoozedUntil: parsedEntry.snoozedUntil }),
          }),
        );
      }
    }
    return Object.freeze({
      records: Object.freeze(records),
      alarmActivity: Object.freeze(alarmActivity),
    });
  }

  /** Atomically replace the ledger document with `document`. */
  write(document: ExtensionApprovalLedgerDocument): void {
    const temp = `${this.#file}.tmp`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      writeFileSync(
        temp,
        `${JSON.stringify({
          schema: EXTENSION_APPROVAL_STORE_SCHEMA,
          records: document.records,
          alarmActivity: document.alarmActivity,
        })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(temp, this.#file);
    } catch {
      try {
        unlinkSync(temp);
      } catch {
        // The temporary file may never have been created; the write failed either way.
      }
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STORE_FAILED',
        `extension approval ledger ${this.#file} could not be written`,
        { file: this.#file },
      );
    }
  }
}

/**
 * Approval ledger with bounded size, pending TTL and optional durable shared file.
 *
 * Pending records older than `ttlMs` project as `expired` with a deterministic
 * `expiredAt`; an expired record can no longer be decided and counts as
 * evictable when the record cap is reached. With a `file` configured the
 * ledger is shared by every process pointing at that document: reads reload
 * it, mutations hold the sibling lock from reload through atomic write-back,
 * and a failed write leaves both the document and this instance's view as they
 * were. `sweepExpired()` durably settles expired pending records so a sweep
 * does not wait for another mutation.
 */
export class ExtensionApprovalLedger {
  readonly #records = new Map<string, ExtensionApprovalRecord>();
  #alarmActivity: ExtensionApprovalAlarmActivity[] = [];
  readonly #maxRecords: number;
  readonly #ttlMs: number;
  readonly #store: ExtensionApprovalStore | null;
  readonly #now: () => number;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;

  constructor(options: ExtensionApprovalLedgerOptions = {}) {
    const maxRecords = options.maxRecords ?? MAX_EXTENSION_APPROVAL_RECORDS;
    if (!Number.isInteger(maxRecords) || maxRecords < 1) {
      throw new ConfigError('extensionApprovals.maxRecords', 'must be a positive integer');
    }
    const ttlMs = options.ttlMs ?? DEFAULT_EXTENSION_APPROVAL_TTL_MS;
    if (
      !Number.isInteger(ttlMs) ||
      ttlMs < MIN_EXTENSION_APPROVAL_TTL_MS ||
      ttlMs > MAX_EXTENSION_APPROVAL_TTL_MS
    ) {
      throw new ConfigError(
        'extensionApprovals.ttlMs',
        `must be an integer in [${MIN_EXTENSION_APPROVAL_TTL_MS}, ${MAX_EXTENSION_APPROVAL_TTL_MS}]`,
      );
    }
    this.#maxRecords = maxRecords;
    this.#ttlMs = ttlMs;
    this.#now = options.now ?? Date.now;
    this.#lockTimeoutMs = parseExtensionLedgerLockBudget(
      options.lockTimeoutMs,
      'extensionApprovals.lockTimeoutMs',
      DEFAULT_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS,
    );
    this.#lockStaleMs = parseExtensionLedgerLockBudget(
      options.lockStaleMs,
      'extensionApprovals.lockStaleMs',
      DEFAULT_EXTENSION_APPROVAL_LOCK_STALE_MS,
      MAX_EXTENSION_APPROVAL_LOCK_STALE_MS,
    );
    this.#store = options.file === undefined ? null : new ExtensionApprovalStore(options.file);
    this.#refresh();
  }

  /** Every record in insertion order, oldest first, with expiry projected. */
  list(): readonly ExtensionApprovalRecord[] {
    this.#refresh();
    return Object.freeze(this.#snapshot());
  }

  /** One record, or `null` when the id is unknown. */
  get(approvalId: string): ExtensionApprovalRecord | null {
    this.#refresh();
    const record = this.#records.get(approvalId);
    return record === undefined ? null : this.#project(record);
  }

  /** Open a pending record; evicts the oldest decided or expired one when full. */
  open(input: OpenExtensionApprovalInput): ExtensionApprovalRecord {
    return this.#mutate(() => {
      if (this.#records.has(input.id)) {
        throw new NovaError('E_VALIDATION_FAILED', `extension approval ${input.id} already exists`, {
          approvalId: input.id,
        });
      }
      const requiredApprovals = input.requiredApprovals ?? MIN_EXTENSION_APPROVAL_QUORUM;
      if (
        !Number.isInteger(requiredApprovals) ||
        requiredApprovals < MIN_EXTENSION_APPROVAL_QUORUM ||
        requiredApprovals > MAX_EXTENSION_APPROVAL_QUORUM
      ) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `requiredApprovals must be an integer in [${MIN_EXTENSION_APPROVAL_QUORUM}, ${MAX_EXTENSION_APPROVAL_QUORUM}]`,
          { requiredApprovals },
        );
      }
      if (
        input.requestedBy !== undefined &&
        (typeof input.requestedBy !== 'string' ||
          input.requestedBy.length === 0 ||
          input.requestedBy.length > MAX_DECIDER_LENGTH)
      ) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `requestedBy must be a non-empty string of at most ${MAX_DECIDER_LENGTH} characters`,
        );
      }
      const ttlMs = input.ttlMs;
      if (
        ttlMs !== undefined &&
        (typeof ttlMs !== 'number' ||
          !Number.isInteger(ttlMs) ||
          ttlMs < MIN_EXTENSION_APPROVAL_TTL_MS ||
          ttlMs > MAX_EXTENSION_APPROVAL_TTL_MS)
      ) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `ttlMs must be an integer in [${MIN_EXTENSION_APPROVAL_TTL_MS}, ${MAX_EXTENSION_APPROVAL_TTL_MS}]`,
          { ttlMs },
        );
      }
      const current = this.#snapshot();
      if (current.length >= this.#maxRecords) {
        const evictable = current.findIndex((record) => record.state !== 'pending');
        if (evictable === -1) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_LIMIT',
            'extension approval queue is full of pending requests',
            { maxRecords: this.#maxRecords },
          );
        }
        current.splice(evictable, 1);
      }
      const record: ExtensionApprovalRecord = Object.freeze({
        id: input.id,
        slotId: input.slotId,
        action: input.action,
        version: input.version,
        nodeId: input.nodeId,
        details: input.details,
        state: 'pending',
        requestedAt: input.requestedAt,
        ...(input.requestReason === undefined ? {} : { requestReason: input.requestReason }),
        ...(input.requestedBy === undefined ? {} : { requestedBy: input.requestedBy }),
        requiredApprovals,
        ...(ttlMs === undefined ? {} : { ttlMs }),
        signatures: Object.freeze([]),
      });
      current.push(record);
      this.#write(current);
      return record;
    });
  }

  /** Move one pending record to approved or rejected; expired records refuse. */
  decide(approvalId: string, input: DecideExtensionApprovalInput): ExtensionApprovalRecord {
    return this.#mutate(() => {
      const projected = this.#project(this.#require(approvalId));
      if (projected.state !== 'pending') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} is already ${projected.state}`,
          { approvalId, state: projected.state },
        );
      }
      if (input.state === 'rejected') {
        const rejected: ExtensionApprovalRecord = Object.freeze({
          ...withoutAlarmState(projected),
          state: 'rejected' as const,
          decidedAt: input.decidedAt,
          ...(input.decidedBy === undefined ? {} : { decidedBy: input.decidedBy }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        });
        this.#write(this.#replace(this.#snapshot(), rejected));
        return rejected;
      }
      const quorum = projected.requiredApprovals;
      if (quorum > 1) {
        if (input.decidedBy === undefined) {
          throw new NovaError(
            'E_VALIDATION_FAILED',
            `extension approval ${approvalId} requires decidedBy for a ${quorum}-approver quorum`,
            { approvalId, requiredApprovals: quorum },
          );
        }
        if (projected.signatures.some((signature) => signature.approver === input.decidedBy)) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_DUPLICATE',
            `extension approval ${approvalId} is already signed by ${input.decidedBy}`,
            { approvalId, approver: input.decidedBy },
          );
        }
      }
      const signature: ExtensionApprovalSignature = Object.freeze({
        ...(input.decidedBy === undefined ? {} : { approver: input.decidedBy }),
        decidedAt: input.decidedAt,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      const signatures = Object.freeze([...projected.signatures, signature]);
      const next: ExtensionApprovalRecord =
        signatures.length >= quorum
          ? Object.freeze({
              ...withoutAlarmState(projected),
              state: 'approved' as const,
              signatures,
              decidedAt: input.decidedAt,
              ...(input.decidedBy === undefined ? {} : { decidedBy: input.decidedBy }),
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            })
          : Object.freeze({ ...projected, signatures });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /** Stamp a successful execution on an approved record. */
  complete(approvalId: string, executedAt: number): ExtensionApprovalRecord {
    return this.#mutate(() => {
      const next: ExtensionApprovalRecord = Object.freeze({
        ...this.#requireApproved(approvalId),
        executedAt,
      });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /** Mark an approved record whose execution failed. */
  fail(approvalId: string, executedAt: number, failureCode: NovaErrorCode): ExtensionApprovalRecord {
    return this.#mutate(() => {
      const next: ExtensionApprovalRecord = Object.freeze({
        ...this.#requireApproved(approvalId),
        state: 'failed' as const,
        executedAt,
        failureCode,
      });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /**
   * Record one delivered reminder on a pending request.
   *
   * Non-pending requests, expired requests and timestamps that do not advance
   * past the request or previous reminder are refused. The record keeps the
   * total count and the latest delivery time, so a restart continues counting.
   */
  markReminded(approvalId: string, remindedAt: number): ExtensionApprovalRecord {
    if (typeof remindedAt !== 'number' || !Number.isInteger(remindedAt) || remindedAt < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'remindedAt must be a non-negative integer timestamp',
      );
    }
    return this.#mutate(() => {
      const projected = this.#project(this.#require(approvalId));
      if (projected.state !== 'pending') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} is already ${projected.state}`,
          { approvalId, state: projected.state },
        );
      }
      const previous = projected.reminders ?? 0;
      if (previous >= MAX_STORED_APPROVAL_REMINDERS) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_LIMIT',
          `extension approval ${approvalId} reached the reminder limit`,
          { approvalId, reminders: previous },
        );
      }
      const floor = Math.max(
        projected.requestedAt,
        projected.lastRemindedAt ?? 0,
        projected.escalatedAt ?? 0,
      );
      if (remindedAt < floor) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'remindedAt must not precede the request, the previous reminder or the last escalation',
          { approvalId, remindedAt, floor },
        );
      }
      const next: ExtensionApprovalRecord = Object.freeze({
        ...projected,
        reminders: previous + 1,
        lastRemindedAt: remindedAt,
      });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /**
   * Escalate one pending request to another approval template.
   *
   * Escalation is monotonic in quorum: the required approvals become the
   * larger of the record's current requirement and the template's policy.
   * The record adopts the template's TTL as a fresh window starting at
   * `escalatedAt`, stamps the template name and time and advances its
   * escalation count. An explicit `level` must be exactly the next level and
   * a repeated escalation must name a different template; without a level the
   * legacy single-escalation rule rejects any second hand-off. Non-pending or
   * already-escalated records answer `409 E_EXTENSION_APPROVAL_STATE`;
   * timestamps before the request, last reminder or previous escalation are
   * refused.
   */
  markEscalated(
    approvalId: string,
    escalatedAt: number,
    template: string,
    policy: ResolvedExtensionApprovalPolicy,
    level?: number,
    override?: ExtensionApprovalEscalationOverride,
  ): ExtensionApprovalRecord {
    if (typeof escalatedAt !== 'number' || !Number.isInteger(escalatedAt) || escalatedAt < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'escalatedAt must be a non-negative integer timestamp',
      );
    }
    if (typeof template !== 'string' || !APPROVER_GROUP_NAME_PATTERN.test(template)) {
      throw new NovaError('E_VALIDATION_FAILED', 'template must be a valid approval template name', {
        template,
      });
    }
    if (
      !Number.isInteger(policy.requiredApprovals) ||
      policy.requiredApprovals < MIN_EXTENSION_APPROVAL_QUORUM ||
      policy.requiredApprovals > MAX_EXTENSION_APPROVAL_QUORUM
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `requiredApprovals must be an integer in [${MIN_EXTENSION_APPROVAL_QUORUM}, ${MAX_EXTENSION_APPROVAL_QUORUM}]`,
        { requiredApprovals: policy.requiredApprovals },
      );
    }
    if (
      !Number.isInteger(policy.ttlMs) ||
      policy.ttlMs < MIN_EXTENSION_APPROVAL_TTL_MS ||
      policy.ttlMs > MAX_EXTENSION_APPROVAL_TTL_MS
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `ttlMs must be an integer in [${MIN_EXTENSION_APPROVAL_TTL_MS}, ${MAX_EXTENSION_APPROVAL_TTL_MS}]`,
        { ttlMs: policy.ttlMs },
      );
    }
    if (
      level !== undefined &&
      (typeof level !== 'number' ||
        !Number.isInteger(level) ||
        level < 1 ||
        level > MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `level must be an integer in [1, ${MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN}]`,
        { level },
      );
    }
    if (override !== undefined) {
      const overrideTtl = override.ttlMs;
      if (
        overrideTtl !== undefined &&
        (typeof overrideTtl !== 'number' ||
          !Number.isInteger(overrideTtl) ||
          overrideTtl < MIN_EXTENSION_APPROVAL_TTL_MS ||
          overrideTtl > MAX_EXTENSION_APPROVAL_TTL_MS)
      ) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `level ttlMs must be an integer in [${MIN_EXTENSION_APPROVAL_TTL_MS}, ${MAX_EXTENSION_APPROVAL_TTL_MS}]`,
          { ttlMs: overrideTtl },
        );
      }
      const overrideQuorum = override.requiredApprovals;
      if (
        overrideQuorum !== undefined &&
        (typeof overrideQuorum !== 'number' ||
          !Number.isInteger(overrideQuorum) ||
          overrideQuorum < MIN_EXTENSION_APPROVAL_QUORUM ||
          overrideQuorum > MAX_EXTENSION_APPROVAL_QUORUM)
      ) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `level requiredApprovals must be an integer in [${MIN_EXTENSION_APPROVAL_QUORUM}, ${MAX_EXTENSION_APPROVAL_QUORUM}]`,
          { requiredApprovals: overrideQuorum },
        );
      }
    }
    return this.#mutate(() => {
      const projected = this.#project(this.#require(approvalId));
      if (projected.state !== 'pending') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} is already ${projected.state}`,
          { approvalId, state: projected.state },
        );
      }
      const currentLevel = projected.escalationCount ?? 0;
      let nextLevel: number;
      if (level === undefined) {
        if (projected.escalatedAt !== undefined) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} is already escalated`,
            { approvalId, state: 'escalated' },
          );
        }
        nextLevel = 1;
      } else {
        if (level <= currentLevel) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} is already escalated to level ${currentLevel}`,
            { approvalId, state: 'escalated', level: currentLevel },
          );
        }
        if (level !== currentLevel + 1) {
          throw new NovaError(
            'E_VALIDATION_FAILED',
            'escalation level must advance one level at a time',
            { approvalId, level, previousLevel: currentLevel },
          );
        }
        if (projected.escalatedAt !== undefined && template === projected.escalatedTemplate) {
          throw new NovaError(
            'E_VALIDATION_FAILED',
            'must escalate to a different approval template',
            { approvalId, template },
          );
        }
        nextLevel = level;
      }
      const floor = Math.max(
        projected.requestedAt,
        projected.lastRemindedAt ?? 0,
        projected.escalatedAt ?? 0,
      );
      if (escalatedAt < floor) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'escalatedAt must not precede the request, the last reminder or the previous escalation',
          { approvalId, escalatedAt, floor },
        );
      }
      const next: ExtensionApprovalRecord = Object.freeze({
        ...withoutAlarmState(projected),
        requiredApprovals: Math.max(
          projected.requiredApprovals,
          override?.requiredApprovals ?? policy.requiredApprovals,
        ),
        ttlMs: override?.ttlMs ?? policy.ttlMs,
        escalatedAt,
        escalatedTemplate: template,
        escalationCount: nextLevel,
      });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /**
   * Record one delivered SLA alarm on a record.
   *
   * A near-due alarm requires a pending record and the deadline window it
   * covers; an expired alarm requires a record projected as expired and its
   * expiry instant. Each window carries at most one alarm of each kind, so a
   * repeated call with the same deadline answers
   * `409 E_EXTENSION_APPROVAL_STATE`; an escalation starts a fresh deadline
   * window and therefore re-arms the near-due alarm. Timestamps before the
   * request or the last escalation are refused.
   */
  markAlarmed(
    approvalId: string,
    kind: ExtensionApprovalAlarmKind,
    deadlineAt: number,
  ): ExtensionApprovalRecord {
    if (kind !== 'near-due' && kind !== 'expired') {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        "alarm kind must be 'near-due' or 'expired'",
        { kind },
      );
    }
    if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'deadlineAt must be a non-negative integer timestamp',
      );
    }
    return this.#mutate(() => {
      const projected = this.#project(this.#require(approvalId));
      const floor = Math.max(projected.requestedAt, projected.escalatedAt ?? 0);
      if (deadlineAt < floor) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'deadlineAt must not precede the request or the last escalation',
          { approvalId, deadlineAt, floor },
        );
      }
      if (kind === 'near-due') {
        if (projected.state !== 'pending') {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} is ${projected.state}, not pending`,
            { approvalId, state: projected.state, kind },
          );
        }
        if (this.deadlineAt(projected) !== deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} deadline is not ${deadlineAt}`,
            { approvalId, deadlineAt, currentDeadlineAt: this.deadlineAt(projected), kind },
          );
        }
        if (projected.nearDueAlarmDeadlineAt === deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} already has a near-due alarm for ${deadlineAt}`,
            { approvalId, deadlineAt, kind },
          );
        }
        const next: ExtensionApprovalRecord = Object.freeze({
          ...withoutAlarmState(projected),
          nearDueAlarmDeadlineAt: deadlineAt,
        });
        this.#write(this.#replace(this.#snapshot(), next));
        return next;
      }
      if (projected.state !== 'expired') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} is ${projected.state}, not expired`,
          { approvalId, state: projected.state, kind },
        );
      }
      if (projected.expiredAt !== deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} expired at ${projected.expiredAt}, not ${deadlineAt}`,
          { approvalId, deadlineAt, expiredAt: projected.expiredAt, kind },
        );
      }
      if (projected.expiredAlarmDeadlineAt === deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} already has an expired alarm for ${deadlineAt}`,
          { approvalId, deadlineAt, kind },
        );
      }
      const next: ExtensionApprovalRecord = Object.freeze({
        ...withoutAlarmState(projected),
        expiredAlarmDeadlineAt: deadlineAt,
      });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /**
   * Record one failed alarm delivery and schedule its retry.
   *
   * The attempt counter belongs to a deadline window: a failure for a new
   * window starts at one, and a window already alarmed refuses with
   * `409 E_EXTENSION_APPROVAL_STATE` so a late failure can never reopen a
   * delivered alarm. Malformed arguments and a deadline before the request or
   * the last escalation answer `E_VALIDATION_FAILED`; an attempt count beyond
   * the storage bound answers `E_EXTENSION_APPROVAL_LIMIT`.
   */
  markAlarmFailed(
    approvalId: string,
    kind: ExtensionApprovalAlarmKind,
    deadlineAt: number,
    retryAt: number,
  ): ExtensionApprovalRecord {
    if (kind !== 'near-due' && kind !== 'expired') {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        "alarm kind must be 'near-due' or 'expired'",
        { kind },
      );
    }
    if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'deadlineAt must be a non-negative integer timestamp',
      );
    }
    if (typeof retryAt !== 'number' || !Number.isInteger(retryAt) || retryAt < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'retryAt must be a non-negative integer timestamp',
      );
    }
    return this.#mutate(() => {
      const projected = this.#project(this.#require(approvalId));
      const floor = Math.max(projected.requestedAt, projected.escalatedAt ?? 0);
      if (deadlineAt < floor) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'deadlineAt must not precede the request or the last escalation',
          { approvalId, deadlineAt, floor },
        );
      }
      if (kind === 'near-due') {
        if (projected.state !== 'pending') {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} is ${projected.state}, not pending`,
            { approvalId, state: projected.state, kind },
          );
        }
        if (this.deadlineAt(projected) !== deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} deadline is not ${deadlineAt}`,
            { approvalId, deadlineAt, currentDeadlineAt: this.deadlineAt(projected), kind },
          );
        }
        if (projected.nearDueAlarmDeadlineAt === deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} already has a near-due alarm for ${deadlineAt}`,
            { approvalId, deadlineAt, kind },
          );
        }
        const attempts = alarmRetryAttempts(projected.nearDueAlarmRetry, deadlineAt);
        const next: ExtensionApprovalRecord = Object.freeze({
          ...withoutAlarmState(projected),
          nearDueAlarmRetry: Object.freeze({ deadlineAt, attempts, retryAt }),
        });
        this.#write(this.#replace(this.#snapshot(), next));
        return next;
      }
      if (projected.state !== 'expired') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} is ${projected.state}, not expired`,
          { approvalId, state: projected.state, kind },
        );
      }
      if (projected.expiredAt !== deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} expired at ${projected.expiredAt}, not ${deadlineAt}`,
          { approvalId, deadlineAt, expiredAt: projected.expiredAt, kind },
        );
      }
      if (projected.expiredAlarmDeadlineAt === deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} already has an expired alarm for ${deadlineAt}`,
          { approvalId, deadlineAt, kind },
        );
      }
      const attempts = alarmRetryAttempts(projected.expiredAlarmRetry, deadlineAt);
      const next: ExtensionApprovalRecord = Object.freeze({
        ...withoutAlarmState(projected),
        expiredAlarmRetry: Object.freeze({ deadlineAt, attempts, retryAt }),
      });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /**
   * Acknowledge one delivered alarm window on a record.
   *
   * The near-due form requires a pending record, the active deadline window and
   * a delivered near-due marker for that window; the expired form requires an
   * expired record whose expiry window matches the delivered expired marker.
   * Acknowledgement happens once per window and answers
   * `409 E_EXTENSION_APPROVAL_STATE` on a repeat, before delivery or on a
   * mismatched window; malformed arguments and a deadline before the request or
   * the last escalation answer `E_VALIDATION_FAILED`.
   */
  acknowledgeAlarm(
    approvalId: string,
    kind: ExtensionApprovalAlarmKind,
    deadlineAt: number,
    acknowledgedBy?: string,
  ): ExtensionApprovalRecord {
    if (kind !== 'near-due' && kind !== 'expired') {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        "alarm kind must be 'near-due' or 'expired'",
        { kind },
      );
    }
    if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'deadlineAt must be a non-negative integer timestamp',
      );
    }
    if (!validOptionalText(acknowledgedBy, MAX_DECIDER_LENGTH)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `acknowledgedBy must be a non-empty string of at most ${MAX_DECIDER_LENGTH} characters`,
      );
    }
    return this.#mutate(() => {
      const projected = this.#project(this.#require(approvalId));
      const floor = Math.max(projected.requestedAt, projected.escalatedAt ?? 0);
      if (deadlineAt < floor) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'deadlineAt must not precede the request or the last escalation',
          { approvalId, deadlineAt, floor },
        );
      }
      if (kind === 'near-due') {
        if (projected.state !== 'pending') {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} is ${projected.state}, not pending`,
            { approvalId, state: projected.state, kind },
          );
        }
        if (this.deadlineAt(projected) !== deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} deadline is not ${deadlineAt}`,
            { approvalId, deadlineAt, currentDeadlineAt: this.deadlineAt(projected), kind },
          );
        }
        if (projected.nearDueAlarmDeadlineAt !== deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} has no delivered near-due alarm for ${deadlineAt}`,
            { approvalId, deadlineAt, kind },
          );
        }
        if (projected.nearDueAlarmAck?.deadlineAt === deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} already acknowledged its near-due alarm for ${deadlineAt}`,
            { approvalId, deadlineAt, kind },
          );
        }
        const acknowledgedAt = this.#now();
        const next: ExtensionApprovalRecord = Object.freeze({
          ...projected,
          nearDueAlarmAck: Object.freeze({
            deadlineAt,
            acknowledgedAt,
            ...(acknowledgedBy === undefined ? {} : { acknowledgedBy }),
          }),
        });
        this.#appendAlarmActivity({
          activity: 'acknowledged',
          kind,
          approvalId: projected.id,
          slotId: projected.slotId,
          deadlineAt,
          at: acknowledgedAt,
          ...(acknowledgedBy === undefined ? {} : { actor: acknowledgedBy }),
        });
        this.#write(this.#replace(this.#snapshot(), next));
        return next;
      }
      if (projected.state !== 'expired') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} is ${projected.state}, not expired`,
          { approvalId, state: projected.state, kind },
        );
      }
      if (projected.expiredAt !== deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} expired at ${projected.expiredAt}, not ${deadlineAt}`,
          { approvalId, deadlineAt, expiredAt: projected.expiredAt, kind },
        );
      }
      if (projected.expiredAlarmDeadlineAt !== deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} has no delivered expired alarm for ${deadlineAt}`,
          { approvalId, deadlineAt, kind },
        );
      }
      if (projected.expiredAlarmAck?.deadlineAt === deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} already acknowledged its expired alarm for ${deadlineAt}`,
          { approvalId, deadlineAt, kind },
        );
      }
      const acknowledgedAt = this.#now();
      const next: ExtensionApprovalRecord = Object.freeze({
        ...projected,
        expiredAlarmAck: Object.freeze({
          deadlineAt,
          acknowledgedAt,
          ...(acknowledgedBy === undefined ? {} : { acknowledgedBy }),
        }),
      });
      this.#appendAlarmActivity({
        activity: 'acknowledged',
        kind,
        approvalId: projected.id,
        slotId: projected.slotId,
        deadlineAt,
        at: acknowledgedAt,
        ...(acknowledgedBy === undefined ? {} : { actor: acknowledgedBy }),
      });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /**
   * Snooze one undelivered alarm window for a bounded duration.
   *
   * The snooze is stored as an absolute `snoozedUntil` derived from the ledger
   * clock plus `snoozeMs`; a later call for the same window replaces it. A
   * window whose alarm was already delivered refuses with
   * `409 E_EXTENSION_APPROVAL_STATE`, and so does a wrong state or window.
   * Malformed arguments answer `E_VALIDATION_FAILED`.
   */
  snoozeAlarm(
    approvalId: string,
    kind: ExtensionApprovalAlarmKind,
    deadlineAt: number,
    snoozeMs: number,
    snoozedBy?: string,
  ): ExtensionApprovalRecord {
    if (kind !== 'near-due' && kind !== 'expired') {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        "alarm kind must be 'near-due' or 'expired'",
        { kind },
      );
    }
    if (typeof deadlineAt !== 'number' || !Number.isInteger(deadlineAt) || deadlineAt < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'deadlineAt must be a non-negative integer timestamp',
      );
    }
    if (
      typeof snoozeMs !== 'number' ||
      !Number.isInteger(snoozeMs) ||
      snoozeMs < MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS ||
      snoozeMs > MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `snoozeMs must be an integer in [${MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS}, ${MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS}]`,
      );
    }
    if (!validOptionalText(snoozedBy, MAX_DECIDER_LENGTH)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `snoozedBy must be a non-empty string of at most ${MAX_DECIDER_LENGTH} characters`,
      );
    }
    return this.#mutate(() => {
      const projected = this.#project(this.#require(approvalId));
      const floor = Math.max(projected.requestedAt, projected.escalatedAt ?? 0);
      if (deadlineAt < floor) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'deadlineAt must not precede the request or the last escalation',
          { approvalId, deadlineAt, floor },
        );
      }
      const snoozedAt = this.#now();
      const snoozedUntil = snoozedAt + snoozeMs;
      if (kind === 'near-due') {
        if (projected.state !== 'pending') {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} is ${projected.state}, not pending`,
            { approvalId, state: projected.state, kind },
          );
        }
        if (this.deadlineAt(projected) !== deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} deadline is not ${deadlineAt}`,
            { approvalId, deadlineAt, currentDeadlineAt: this.deadlineAt(projected), kind },
          );
        }
        if (projected.nearDueAlarmDeadlineAt === deadlineAt) {
          throw new NovaError(
            'E_EXTENSION_APPROVAL_STATE',
            `extension approval ${approvalId} already delivered its near-due alarm for ${deadlineAt}`,
            { approvalId, deadlineAt, kind },
          );
        }
        const next: ExtensionApprovalRecord = Object.freeze({
          ...projected,
          nearDueAlarmSnooze: Object.freeze({
            deadlineAt,
            snoozedUntil,
            ...(snoozedBy === undefined ? {} : { snoozedBy }),
          }),
        });
        this.#appendAlarmActivity({
          activity: 'snoozed',
          kind,
          approvalId: projected.id,
          slotId: projected.slotId,
          deadlineAt,
          at: snoozedAt,
          snoozedUntil,
          ...(snoozedBy === undefined ? {} : { actor: snoozedBy }),
        });
        this.#write(this.#replace(this.#snapshot(), next));
        return next;
      }
      if (projected.state !== 'expired') {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} is ${projected.state}, not expired`,
          { approvalId, state: projected.state, kind },
        );
      }
      if (projected.expiredAt !== deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} expired at ${projected.expiredAt}, not ${deadlineAt}`,
          { approvalId, deadlineAt, expiredAt: projected.expiredAt, kind },
        );
      }
      if (projected.expiredAlarmDeadlineAt === deadlineAt) {
        throw new NovaError(
          'E_EXTENSION_APPROVAL_STATE',
          `extension approval ${approvalId} already delivered its expired alarm for ${deadlineAt}`,
          { approvalId, deadlineAt, kind },
        );
      }
      const next: ExtensionApprovalRecord = Object.freeze({
        ...projected,
        expiredAlarmSnooze: Object.freeze({
          deadlineAt,
          snoozedUntil,
          ...(snoozedBy === undefined ? {} : { snoozedBy }),
        }),
      });
      this.#appendAlarmActivity({
        activity: 'snoozed',
        kind,
        approvalId: projected.id,
        slotId: projected.slotId,
        deadlineAt,
        at: snoozedAt,
        snoozedUntil,
        ...(snoozedBy === undefined ? {} : { actor: snoozedBy }),
      });
      this.#write(this.#replace(this.#snapshot(), next));
      return next;
    });
  }

  /**
   * Durably settle every pending record past its TTL as `expired`.
   *
   * Returns how many records changed. A durable ledger reloads under its lock
   * before sweeping and writes only when something changed, so concurrent
   * records are preserved and an already-settled ledger is left untouched.
   */
  sweepExpired(): number {
    return this.#mutate(() => {
      let swept = 0;
      const current = this.#snapshot().map((record) => {
        const stored = this.#records.get(record.id) as ExtensionApprovalRecord;
        if (record.state === 'expired' && stored.state === 'pending') swept += 1;
        return record;
      });
      if (swept === 0) return 0;
      this.#write(current);
      return swept;
    });
  }

  #require(approvalId: string): ExtensionApprovalRecord {
    const record = this.#records.get(approvalId);
    if (record === undefined) {
      throw new NovaError('E_NOT_FOUND', `extension approval ${approvalId} is not known`, {
        approvalId,
      });
    }
    return record;
  }

  #requireApproved(approvalId: string): ExtensionApprovalRecord {
    const record = this.#project(this.#require(approvalId));
    if (record.state !== 'approved') {
      throw new NovaError(
        'E_EXTENSION_APPROVAL_STATE',
        `extension approval ${approvalId} is ${record.state}, not approved`,
        { approvalId, state: record.state },
      );
    }
    return record;
  }

  /**
   * Epoch ms when a record's active policy window ends: the escalation (or
   * request) time plus the record TTL, falling back to the ledger default TTL
   * when the record carries none. Pending records expire at exactly this
   * instant and settled records keep it as their original deadline.
   */
  deadlineAt(record: ExtensionApprovalRecord): number {
    return (record.escalatedAt ?? record.requestedAt) + (record.ttlMs ?? this.#ttlMs);
  }

  /**
   * Aggregate counts and deadline positions over every retained record at one
   * instant. Pending records within `nearDueMs` of their deadline count as
   * near due; records past their deadline project as expired before counting,
   * so a pending request is never also reported as expired.
   */
  metrics(nearDueMs: number = DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS): ExtensionApprovalMetrics {
    this.#refresh();
    const now = this.#now();
    const records = this.#snapshot(now);
    const counts: Record<ExtensionApprovalState, number> = {
      pending: 0,
      approved: 0,
      rejected: 0,
      failed: 0,
      expired: 0,
    };
    let nearDue = 0;
    let nextDeadlineAt: number | null = null;
    let oldestPendingAt: number | null = null;
    let nearDueAcknowledged = 0;
    let nearDueSnoozed = 0;
    let expiredAcknowledged = 0;
    let expiredSnoozed = 0;
    for (const record of records) {
      counts[record.state] += 1;
      if (record.state === 'pending') {
        const deadline = this.deadlineAt(record);
        if (nextDeadlineAt === null || deadline < nextDeadlineAt) nextDeadlineAt = deadline;
        if (oldestPendingAt === null || record.requestedAt < oldestPendingAt) {
          oldestPendingAt = record.requestedAt;
        }
        if (deadline - now <= nearDueMs) nearDue += 1;
        if (
          record.nearDueAlarmAck !== undefined &&
          record.nearDueAlarmAck.deadlineAt === deadline
        ) {
          nearDueAcknowledged += 1;
        }
        if (
          record.nearDueAlarmSnooze !== undefined &&
          record.nearDueAlarmSnooze.deadlineAt === deadline &&
          record.nearDueAlarmSnooze.snoozedUntil > now
        ) {
          nearDueSnoozed += 1;
        }
      } else if (record.state === 'expired' && record.expiredAt !== undefined) {
        if (
          record.expiredAlarmAck !== undefined &&
          record.expiredAlarmAck.deadlineAt === record.expiredAt
        ) {
          expiredAcknowledged += 1;
        }
        if (
          record.expiredAlarmSnooze !== undefined &&
          record.expiredAlarmSnooze.deadlineAt === record.expiredAt &&
          record.expiredAlarmSnooze.snoozedUntil > now
        ) {
          expiredSnoozed += 1;
        }
      }
    }
    return Object.freeze({
      total: records.length,
      pending: counts.pending,
      approved: counts.approved,
      rejected: counts.rejected,
      failed: counts.failed,
      expired: counts.expired,
      nearDue,
      nextDeadlineAt,
      oldestPendingAt,
      nearDueMs,
      nearDueAcknowledged,
      nearDueSnoozed,
      expiredAcknowledged,
      expiredSnoozed,
    });
  }

  /**
   * Retained alarm activity timeline, oldest first. `limit` narrows the answer
   * to the newest that many entries and must be an integer in
   * `[1, MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY]`; malformed values answer
   * `E_VALIDATION_FAILED`.
   */
  alarmActivity(limit?: number): readonly ExtensionApprovalAlarmActivity[] {
    if (
      limit !== undefined &&
      (typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `limit must be an integer in [1, ${MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY}]`,
      );
    }
    this.#refresh();
    const entries =
      limit === undefined
        ? this.#alarmActivity
        : this.#alarmActivity.slice(Math.max(0, this.#alarmActivity.length - limit));
    return Object.freeze([...entries]);
  }

  /**
   * Totals over the retained alarm activity timeline plus per-actor counts.
   * Actors are ordered by combined acknowledgements and snoozes descending,
   * then by name ascending, with unnamed actions (`null`) last.
   */
  alarmMetrics(): ExtensionApprovalAlarmMetrics {
    const activity = this.alarmActivity();
    const byActor = new Map<string | null, { acknowledgements: number; snoozes: number }>();
    let acknowledgements = 0;
    let snoozes = 0;
    for (const entry of activity) {
      const actor = entry.actor ?? null;
      const counts = byActor.get(actor) ?? { acknowledgements: 0, snoozes: 0 };
      if (entry.activity === 'acknowledged') {
        acknowledgements += 1;
        counts.acknowledgements += 1;
      } else {
        snoozes += 1;
        counts.snoozes += 1;
      }
      byActor.set(actor, counts);
    }
    const actors: ExtensionApprovalAlarmActorCount[] = [];
    for (const [actor, counts] of byActor) {
      actors.push(
        Object.freeze({
          actor,
          acknowledgements: counts.acknowledgements,
          snoozes: counts.snoozes,
          total: counts.acknowledgements + counts.snoozes,
        }),
      );
    }
    actors.sort(compareAlarmActors);
    return Object.freeze({
      acknowledgements,
      snoozes,
      actors: Object.freeze(actors),
    });
  }

  /**
   * Filtered cursor page of the retained alarm activity timeline. Entries are
   * ordered by sequence ascending. Without `after`, pages walk backward from
   * the newest matched entry (bounded above by `before` when supplied); with
   * `after`, pages walk forward oldest first. `limit` defaults to and may not
   * exceed `MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY`; malformed bounds answer
   * `E_VALIDATION_FAILED`.
   */
  alarmActivityPage(
    query: ExtensionApprovalAlarmActivityPageQuery = {},
  ): ExtensionApprovalAlarmActivityPage {
    const limit = query.limit ?? MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY;
    if (
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `limit must be an integer in [1, ${MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY}]`,
      );
    }
    if (
      query.before !== undefined &&
      (typeof query.before !== 'number' ||
        !Number.isSafeInteger(query.before) ||
        query.before < 1)
    ) {
      throw new NovaError('E_VALIDATION_FAILED', 'before must be a positive integer');
    }
    if (
      query.after !== undefined &&
      (typeof query.after !== 'number' ||
        !Number.isSafeInteger(query.after) ||
        query.after < 0)
    ) {
      throw new NovaError('E_VALIDATION_FAILED', 'after must be a non-negative integer');
    }
    if (
      query.before !== undefined &&
      query.after !== undefined &&
      query.after >= query.before
    ) {
      throw new NovaError('E_VALIDATION_FAILED', 'after must be less than before');
    }
    if (
      query.activity !== undefined &&
      query.activity !== 'acknowledged' &&
      query.activity !== 'snoozed'
    ) {
      throw new NovaError('E_VALIDATION_FAILED', 'activity must be acknowledged or snoozed');
    }
    if (
      query.kind !== undefined &&
      query.kind !== 'near-due' &&
      query.kind !== 'expired'
    ) {
      throw new NovaError('E_VALIDATION_FAILED', 'kind must be near-due or expired');
    }
    if (
      query.slotId !== undefined &&
      (typeof query.slotId !== 'string' || !EXTENSION_SLOT_IDS.includes(query.slotId))
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `slotId must be one of ${EXTENSION_SLOT_IDS.join(', ')}`,
      );
    }
    if (
      query.approvalId !== undefined &&
      (typeof query.approvalId !== 'string' ||
        query.approvalId.length === 0 ||
        query.approvalId.length > MAX_APPROVAL_ID_LENGTH)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `approvalId must be a non-empty string of at most ${MAX_APPROVAL_ID_LENGTH} characters`,
      );
    }
    if (
      query.actor !== undefined &&
      (typeof query.actor !== 'string' ||
        query.actor.length === 0 ||
        query.actor.length > MAX_DECIDER_LENGTH)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `actor must be a non-empty string of at most ${MAX_DECIDER_LENGTH} characters`,
      );
    }
    for (const [name, value] of [
      ['since', query.since],
      ['until', query.until],
    ] as const) {
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      ) {
        throw new NovaError('E_VALIDATION_FAILED', `${name} must be a non-negative integer`);
      }
    }
    if (
      query.since !== undefined &&
      query.until !== undefined &&
      query.since > query.until
    ) {
      throw new NovaError('E_VALIDATION_FAILED', 'since must not be after until');
    }
    this.#refresh();
    const matched = this.#alarmActivity.filter(
      (entry) =>
        (query.activity === undefined || entry.activity === query.activity) &&
        (query.kind === undefined || entry.kind === query.kind) &&
        (query.slotId === undefined || entry.slotId === query.slotId) &&
        (query.approvalId === undefined || entry.approvalId === query.approvalId) &&
        (query.actor === undefined || entry.actor === query.actor) &&
        (query.since === undefined || entry.at >= query.since) &&
        (query.until === undefined || entry.at <= query.until),
    );
    const bounded =
      query.after === undefined
        ? query.before === undefined
          ? matched
          : matched.filter((entry) => entry.sequence < (query.before as number))
        : matched.filter(
            (entry) =>
              entry.sequence > (query.after as number) &&
              (query.before === undefined || entry.sequence < query.before),
          );
    const activity =
      query.after === undefined
        ? bounded.slice(Math.max(0, bounded.length - limit))
        : bounded.slice(0, limit);
    const first = activity[0];
    const last = activity[activity.length - 1];
    const hasOlder =
      first !== undefined && matched.some((entry) => entry.sequence < first.sequence);
    const hasNewer =
      last !== undefined && matched.some((entry) => entry.sequence > last.sequence);
    return Object.freeze({
      activity: Object.freeze([...activity]),
      metrics: this.alarmMetrics(),
      page: Object.freeze({
        limit,
        total: matched.length,
        before: query.before ?? null,
        after: query.after ?? null,
        hasOlder,
        hasNewer,
        olderCursor: hasOlder && first !== undefined ? first.sequence : null,
        newerCursor: hasNewer && last !== undefined ? last.sequence : null,
      }),
    });
  }

  /** Append one activity entry, evicting the oldest once the timeline cap is reached. */
  #appendAlarmActivity(entry: Omit<ExtensionApprovalAlarmActivity, 'sequence'>): void {
    const last = this.#alarmActivity[this.#alarmActivity.length - 1];
    const sequence = last === undefined ? 1 : last.sequence + 1;
    const next = [...this.#alarmActivity, Object.freeze({ sequence, ...entry })];
    if (next.length > MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY) {
      next.splice(0, next.length - MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY);
    }
    this.#alarmActivity = next;
  }

  #project(record: ExtensionApprovalRecord, now: number = this.#now()): ExtensionApprovalRecord {
    if (record.state !== 'pending') return record;
    const expiresAt = this.deadlineAt(record);
    if (now < expiresAt) return record;
    return Object.freeze({
      ...withoutAlarmState(record),
      state: 'expired' as const,
      expiredAt: expiresAt,
    });
  }

  #snapshot(now: number = this.#now()): ExtensionApprovalRecord[] {
    return [...this.#records.values()].map((record) => this.#project(record, now));
  }

  #replace(
    records: readonly ExtensionApprovalRecord[],
    next: ExtensionApprovalRecord,
  ): ExtensionApprovalRecord[] {
    return records.map((record) => (record.id === next.id ? next : record));
  }

  /** Reload the shared document into memory, keeping the newest records and activity. */
  #refresh(): void {
    if (this.#store === null) return;
    const stored = this.#store.read();
    const kept = stored.records.slice(Math.max(0, stored.records.length - this.#maxRecords));
    this.#records.clear();
    for (const record of kept) this.#records.set(record.id, record);
    this.#alarmActivity = stored.alarmActivity.slice(-MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY);
  }

  /** Run one mutation, serialized under the shared lock when durable. */
  #mutate<T>(action: () => T): T {
    if (this.#store === null) return action();
    return withExtensionLedgerLock(
      {
        file: this.#store.file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: 'E_EXTENSION_APPROVAL_STORE_FAILED',
        label: 'extension approval ledger',
      },
      () => {
        this.#refresh();
        return action();
      },
    );
  }

  #write(records: readonly ExtensionApprovalRecord[]): void {
    const activity = this.#alarmActivity.slice(-MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY);
    if (this.#store !== null) {
      this.#store.write({ records, alarmActivity: activity });
    }
    this.#records.clear();
    for (const record of records) this.#records.set(record.id, record);
    this.#alarmActivity = [...activity];
  }
}

/** Keys accepted by {@link ExtensionApprovalSweeper}. */
const SWEEPER_OPTION_KEYS: ReadonlySet<string> = new Set(['ledger', 'intervalMs', 'onError']);

/**
 * Periodic sweeper that durably expires pending approvals in a ledger.
 *
 * `start()` is idempotent and uses an unref'd interval so a server shutdown
 * never waits on it; `stop()` is idempotent and safe before `start()`. A sweep
 * failure is handed to `onError` when configured and otherwise ignored, so a
 * transient lock or store failure never crashes the process.
 */
export class ExtensionApprovalSweeper {
  readonly #ledger: ExtensionApprovalLedger;
  readonly #intervalMs: number;
  readonly #onError: ((error: unknown) => void) | null;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ExtensionApprovalSweeperOptions) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalSweeper', 'must be an object');
    }
    for (const key of Object.keys(options)) {
      if (!SWEEPER_OPTION_KEYS.has(key)) {
        throw new ConfigError(`extensionApprovalSweeper.${key}`, 'is not a supported field');
      }
    }
    const ledger = options['ledger'];
    if (!(ledger instanceof ExtensionApprovalLedger)) {
      throw new ConfigError('extensionApprovalSweeper.ledger', 'must be an approval ledger');
    }
    this.#ledger = ledger;
    const intervalValue = options['intervalMs'];
    let intervalMs = DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS;
    if (intervalValue !== undefined) {
      if (
        typeof intervalValue !== 'number' ||
        !Number.isInteger(intervalValue) ||
        intervalValue < MIN_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS ||
        intervalValue > MAX_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS
      ) {
        throw new ConfigError(
          'extensionApprovalSweeper.intervalMs',
          `must be an integer in [${MIN_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS}, ${MAX_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS}]`,
        );
      }
      intervalMs = intervalValue;
    }
    this.#intervalMs = intervalMs;
    const onErrorValue = options['onError'];
    let onError: ((error: unknown) => void) | null = null;
    if (onErrorValue !== undefined) {
      if (typeof onErrorValue !== 'function') {
        throw new ConfigError('extensionApprovalSweeper.onError', 'must be a function');
      }
      onError = onErrorValue as (error: unknown) => void;
    }
    this.#onError = onError;
  }

  /** Whether an interval timer is currently armed. */
  get running(): boolean {
    return this.#timer !== null;
  }

  /** Interval between sweeps, in milliseconds. */
  get intervalMs(): number {
    return this.#intervalMs;
  }

  /** Arm the interval timer; calling `start()` twice keeps one timer. */
  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      this.sweepNow();
    }, this.#intervalMs);
    this.#timer.unref();
  }

  /** Disarm the interval timer; safe when already stopped. */
  stop(): void {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  /**
   * Run one sweep now. Answers the expired count, or `null` when the sweep
   * failed and the failure was reported to `onError` or ignored.
   */
  sweepNow(): number | null {
    try {
      return this.#ledger.sweepExpired();
    } catch (error) {
      if (this.#onError !== null) this.#onError(error);
      return null;
    }
  }
}

/** Rebuild the gate request for a stored approval record (used by reminders). */
export function extensionApprovalRequestFromRecord(
  record: ExtensionApprovalRecord,
): ExtensionLifecycleApprovalRequest {
  return Object.freeze({
    id: record.id,
    slotId: record.slotId,
    action: record.action,
    version: record.version,
    nodeId: record.nodeId,
    requestedAt: record.requestedAt,
    details: Object.freeze({ ...record.details }),
    ...(record.requestedBy === undefined ? {} : { requestedBy: record.requestedBy }),
  });
}

/** Keys accepted by {@link ExtensionApprovalReminder}. */
const REMINDER_OPTION_KEYS: ReadonlySet<string> = new Set([
  'ledger',
  'gate',
  'intervalMs',
  'maxAttempts',
  'escalateTo',
  'escalationChain',
  'levels',
  'templates',
]);

/**
 * Periodic reminder for overdue pending approvals.
 *
 * Each tick the reminder scans the ledger for pending records whose last
 * reminder (or request, or escalation) is at least the active level's
 * `intervalMs` old and that have received fewer reminders than the active
 * level's cumulative budget, then hands them to the gate's `remind` port.
 * Successful deliveries advance the record's counter atomically, so a restart
 * or a shared ledger continues from the recorded attempt count. A failed
 * delivery is left uncounted and retried on the next tick; a record decided
 * while the reminder was in flight is skipped, never revived.
 *
 * With `escalateTo` or `escalationChain` and matching entries in `templates`,
 * the reminder also escalates pending records whose current level's reminder
 * budget is exhausted, whose last reminder, escalation or request is at least
 * the active level's `intervalMs` old, and whose age since the request meets
 * the target level's `escalateAfterMs` gate: the gate's `escalate` port is
 * called and, on success, the record moves to the next escalation template's
 * policy with a fresh TTL window and an advanced level. Every level, including
 * the final template, grants its own `maxAttempts` budget (overridable per
 * level through `levels`); failures leave the record at its current level so
 * the next pass retries them. The timer ticks at the smallest configured
 * interval so faster levels are not held back by a slower base cadence.
 */
export class ExtensionApprovalReminder {
  readonly #ledger: ExtensionApprovalLedger;
  readonly #remind: NonNullable<ExtensionLifecycleGate['remind']>;
  readonly #escalate: NonNullable<ExtensionLifecycleGate['escalate']> | null;
  readonly #escalationChain: readonly string[];
  readonly #templates: Readonly<Record<string, ResolvedExtensionApprovalTemplate>>;
  readonly #levels: readonly ExtensionApprovalReminderLevel[];
  readonly #intervalMs: number;
  readonly #maxAttempts: number;
  readonly #tickMs: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #reminding = false;

  constructor(options: ExtensionApprovalReminderOptions) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalReminder', 'must be an object');
    }
    for (const key of Object.keys(options)) {
      if (!REMINDER_OPTION_KEYS.has(key)) {
        throw new ConfigError(`extensionApprovalReminder.${key}`, 'is not a supported field');
      }
    }
    const ledger = options['ledger'];
    if (!(ledger instanceof ExtensionApprovalLedger)) {
      throw new ConfigError('extensionApprovalReminder.ledger', 'must be an approval ledger');
    }
    const gate = options['gate'];
    if (!isPlainObject(gate) || typeof gate['remind'] !== 'function') {
      throw new ConfigError(
        'extensionApprovalReminder.gate',
        'must provide a remind function',
      );
    }
    this.#ledger = ledger;
    const remind = gate['remind'].bind(gate);
    this.#remind = (request, reminder) => remind(request, reminder);
    const escalateToValue = options['escalateTo'];
    const chainValue = options['escalationChain'];
    if (escalateToValue !== undefined && chainValue !== undefined) {
      throw new ConfigError(
        'extensionApprovalReminder.escalationChain',
        'must not be combined with escalateTo',
      );
    }
    let chain: readonly string[] = Object.freeze([]);
    if (escalateToValue !== undefined) {
      if (typeof escalateToValue !== 'string' || !APPROVER_GROUP_NAME_PATTERN.test(escalateToValue)) {
        throw new ConfigError(
          'extensionApprovalReminder.escalateTo',
          'must be a valid approval template name',
        );
      }
      chain = Object.freeze([escalateToValue]);
    } else if (chainValue !== undefined) {
      if (!Array.isArray(chainValue)) {
        throw new ConfigError(
          'extensionApprovalReminder.escalationChain',
          'must be an array of approval template names',
        );
      }
      if (chainValue.length === 0) {
        throw new ConfigError(
          'extensionApprovalReminder.escalationChain',
          'must name at least one approval template',
        );
      }
      if (chainValue.length > MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN) {
        throw new ConfigError(
          'extensionApprovalReminder.escalationChain',
          `must name at most ${MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN} approval templates`,
        );
      }
      const names: string[] = [];
      const seen = new Set<string>();
      chainValue.forEach((entry: unknown, index: number) => {
        const entryPath = `extensionApprovalReminder.escalationChain[${index}]`;
        if (typeof entry !== 'string' || !APPROVER_GROUP_NAME_PATTERN.test(entry)) {
          throw new ConfigError(entryPath, 'must be a valid approval template name');
        }
        if (seen.has(entry)) {
          throw new ConfigError(entryPath, 'must not repeat an earlier escalation template');
        }
        seen.add(entry);
        names.push(entry);
      });
      chain = Object.freeze(names);
    }
    let escalate:
      | ((
          request: ExtensionLifecycleApprovalRequest,
          escalation: ExtensionLifecycleApprovalEscalation,
        ) => Promise<void> | void)
      | null = null;
    let templates: Readonly<Record<string, ResolvedExtensionApprovalTemplate>> = Object.freeze({});
    if (chain.length > 0) {
      const templatesValue = options['templates'];
      if (!isPlainObject(templatesValue)) {
        throw new ConfigError(
          'extensionApprovalReminder.templates',
          'must define every escalation template',
        );
      }
      for (const name of chain) {
        if (!Object.hasOwn(templatesValue, name)) {
          throw new ConfigError(
            'extensionApprovalReminder.templates',
            'must define every escalation template',
          );
        }
        const templateEntry = templatesValue[name];
        if (!isPlainObject(templateEntry) || !isPlainObject(templateEntry['defaults'])) {
          throw new ConfigError(
            'extensionApprovalReminder.templates',
            'must hold resolved approval templates',
          );
        }
      }
      if (typeof gate['escalate'] !== 'function') {
        throw new ConfigError(
          'extensionApprovalReminder.gate',
          'must provide an escalate function',
        );
      }
      const escalateFn = gate['escalate'].bind(gate);
      escalate = (request, escalation) => escalateFn(request, escalation);
      templates = templatesValue as Readonly<Record<string, ResolvedExtensionApprovalTemplate>>;
    }
    this.#escalate = escalate;
    this.#escalationChain = chain;
    this.#templates = templates;
    const intervalValue = options['intervalMs'];
    let intervalMs = DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS;
    if (intervalValue !== undefined) {
      if (
        typeof intervalValue !== 'number' ||
        !Number.isInteger(intervalValue) ||
        intervalValue < MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS ||
        intervalValue > MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS
      ) {
        throw new ConfigError(
          'extensionApprovalReminder.intervalMs',
          `must be an integer in [${MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS}, ${MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS}]`,
        );
      }
      intervalMs = intervalValue;
    }
    this.#intervalMs = intervalMs;
    const attemptsValue = options['maxAttempts'];
    let maxAttempts = DEFAULT_EXTENSION_APPROVAL_REMIND_ATTEMPTS;
    if (attemptsValue !== undefined) {
      if (
        typeof attemptsValue !== 'number' ||
        !Number.isInteger(attemptsValue) ||
        attemptsValue < MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS ||
        attemptsValue > MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS
      ) {
        throw new ConfigError(
          'extensionApprovalReminder.maxAttempts',
          `must be an integer in [${MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS}, ${MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS}]`,
        );
      }
      maxAttempts = attemptsValue;
    }
    this.#maxAttempts = maxAttempts;
    const levelsValue = options['levels'];
    let resolvedLevels: readonly ExtensionApprovalReminderLevel[] = Object.freeze([]);
    if (levelsValue !== undefined) {
      if (chain.length === 0) {
        throw new ConfigError(
          'extensionApprovalReminder.levels',
          'requires escalateTo or escalationChain',
        );
      }
      resolvedLevels = parseReminderLevels(levelsValue, chain.length, 'extensionApprovalReminder.levels');
    }
    this.#levels = resolvedLevels;
    let tickMs = intervalMs;
    for (const level of resolvedLevels) {
      if (level.intervalMs !== undefined && level.intervalMs < tickMs) tickMs = level.intervalMs;
    }
    this.#tickMs = tickMs;
  }

  /** Whether an interval timer is currently armed. */
  get running(): boolean {
    return this.#timer !== null;
  }

  /** Minimum age between reminders, in milliseconds. */
  get intervalMs(): number {
    return this.#intervalMs;
  }

  /** Most automatic reminders one record may receive. */
  get maxAttempts(): number {
    return this.#maxAttempts;
  }

  /** Initial escalation template, or `undefined` when escalation is disabled. */
  get escalateTo(): string | undefined {
    return this.#escalationChain[0];
  }

  /** Ordered escalation chain; empty when escalation is disabled. */
  get escalationChain(): readonly string[] {
    return this.#escalationChain;
  }

  /** Per-level overrides aligned with the escalation chain; empty when none were configured. */
  get levels(): readonly ExtensionApprovalReminderLevel[] {
    return this.#levels;
  }

  /** Reminder interval active at a zero-based escalation level. */
  #intervalAt(level: number): number {
    return this.#levels[level - 1]?.intervalMs ?? this.#intervalMs;
  }

  /** Reminder budget granted by a zero-based escalation level. */
  #attemptsAt(level: number): number {
    return this.#levels[level - 1]?.maxAttempts ?? this.#maxAttempts;
  }

  /** Cumulative reminder budget through a zero-based escalation level. */
  #budgetThrough(level: number): number {
    const capped = Math.min(level, this.#escalationChain.length);
    let total = this.#maxAttempts;
    for (let stage = 1; stage <= capped; stage += 1) {
      total += this.#attemptsAt(stage);
    }
    return total;
  }

  /** Minimum request age a one-based escalation level requires before entry. */
  #escalateAfterAt(level: number): number {
    return this.#levels[level - 1]?.escalateAfterMs ?? 0;
  }

  /** Arm the interval timer; calling `start()` twice keeps one timer. */
  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      if (this.#reminding) return;
      this.#reminding = true;
      void this.remindDueNow()
        .then(() => this.escalateDueNow())
        .catch(() => {
          // Both passes isolate delivery failures; a ledger failure is retried next tick.
        })
        .finally(() => {
          this.#reminding = false;
        });
    }, this.#tickMs);
    this.#timer.unref();
  }

  /** Disarm the interval timer; safe when already stopped. */
  stop(): void {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  /**
   * Deliver every currently due reminder once and answer how many were
   * delivered. Per-record failures are skipped and never reject this call.
   */
  async remindDueNow(): Promise<number> {
    const now = Date.now();
    const due = this.#ledger.list().filter((record) => {
      if (record.state !== 'pending') return false;
      const level = record.escalationCount ?? 0;
      if ((record.reminders ?? 0) >= this.#budgetThrough(level)) return false;
      const last = Math.max(
        record.requestedAt,
        record.lastRemindedAt ?? 0,
        record.escalatedAt ?? 0,
      );
      return now - last >= this.#intervalAt(level);
    });
    let delivered = 0;
    for (const record of due) {
      try {
        await this.#deliver(record);
        delivered += 1;
      } catch {
        // Leave the record uncounted so the next interval retries it.
      }
    }
    return delivered;
  }

  /**
   * Escalate every pending record whose current level's reminder budget is
   * exhausted, whose last reminder, escalation or request is at least the
   * level's interval old, and whose request age satisfies the target level's
   * `escalateAfterMs` gate; answer how many records were escalated. Records at
   * the final level, decided or expired are skipped, and per-record failures
   * are left for the next pass without rejecting.
   */
  async escalateDueNow(): Promise<number> {
    if (this.#escalate === null) return 0;
    const escalate = this.#escalate;
    const chain = this.#escalationChain;
    const chainLength = chain.length;
    const now = Date.now();
    const due = this.#ledger.list().filter((record) => {
      if (record.state !== 'pending') return false;
      const level = record.escalationCount ?? 0;
      if (level >= chainLength) return false;
      if ((record.reminders ?? 0) < this.#budgetThrough(level)) return false;
      if (now - record.requestedAt < this.#escalateAfterAt(level + 1)) return false;
      const last = Math.max(
        record.requestedAt,
        record.lastRemindedAt ?? 0,
        record.escalatedAt ?? 0,
      );
      return now - last >= this.#intervalAt(level);
    });
    let escalated = 0;
    for (const record of due) {
      try {
        const nextLevel = (record.escalationCount ?? 0) + 1;
        const templateName = chain[nextLevel - 1] as string;
        const template = this.#templates[templateName] as ResolvedExtensionApprovalTemplate;
        const escalatedAt = Date.now();
        const policy = template.policies[record.action] ?? template.defaults;
        await escalate(extensionApprovalRequestFromRecord(record), {
          approvalId: record.id,
          template: templateName,
          level: nextLevel,
          attempt: record.reminders ?? 0,
          requestedAt: record.requestedAt,
          escalatedAt,
        });
        this.#ledger.markEscalated(
          record.id,
          escalatedAt,
          templateName,
          policy,
          nextLevel,
          this.#levels[nextLevel - 1],
        );
        escalated += 1;
      } catch {
        // Leave the record pending at its current level so the next pass retries it.
      }
    }
    return escalated;
  }

  async #deliver(record: ExtensionApprovalRecord): Promise<void> {
    const remindedAt = Date.now();
    const request = extensionApprovalRequestFromRecord(record);
    const attempt = (record.reminders ?? 0) + 1;
    await this.#remind(request, {
      approvalId: record.id,
      attempt,
      requestedAt: record.requestedAt,
      remindedAt,
    });
    this.#ledger.markReminded(record.id, remindedAt);
  }
}

/** Keys accepted by {@link ExtensionApprovalAlarmNotifier}. */
const ALARM_NOTIFIER_OPTION_KEYS: ReadonlySet<string> = new Set([
  'ledger',
  'gate',
  'intervalMs',
  'nearDue',
  'expired',
  'nearDueMs',
  'maxAttempts',
  'backoffMs',
  'outbox',
  'stream',
  'quietWindows',
  'now',
]);

/**
 * Periodic SLA alarm notifier for pending and expired approvals.
 *
 * Each pass scans the ledger once and delivers at most one near-due alarm per
 * pending deadline window (`deadlineAt - now <= nearDueMs`) and one expired
 * alarm per expired record. Delivery goes through the gate's `alarm` port and
 * a successful delivery marks the record with the deadline window it covered,
 * so later passes and restarts skip it; an escalation opens a fresh window and
 * re-arms the near-due alarm. A failed delivery records an attempt with an
 * exponential backoff on the ledger, is suppressed until the retry instant and
 * stops retrying once the window spent its attempt budget; the retry state is
 * stored, so a restart continues the same budget. Per-record failures never
 * reject a pass.
 *
 * With an `outbox` configured, each due window is queued before the gate runs
 * and every queued entry due for an attempt is drained in the same pass, so a
 * crash between queueing and the ledger marker leaves durable work for the
 * next pass; a crash after delivery settles silently from the ledger marker.
 * A failed attempt updates both the ledger retry state and the queue entry,
 * the final attempt settles the entry as `dead`, and a window that moved, a
 * vanished record, a disabled kind or a marker refused by the ledger settles
 * the entry as `cancelled`. Queue state never overrides the ledger, so snooze,
 * acknowledgement and retry rules stay in one place. While a matching quiet
 * window is active at the attempt instant, delivery is suppressed without
 * consuming an attempt, touching a ledger marker or settling a queue entry, so
 * the next pass after the window ends delivers normally. With or without an
 * outbox, a configured `stream` receives one event per queue, delivery,
 * failure, exhaustion, cancellation, acknowledgement or snooze transition.
 */
export class ExtensionApprovalAlarmNotifier {
  readonly #ledger: ExtensionApprovalLedger;
  readonly #alarm: (
    request: ExtensionLifecycleApprovalRequest,
    alarm: ExtensionLifecycleApprovalAlarm,
  ) => Promise<void>;
  readonly #intervalMs: number;
  readonly #nearDue: boolean;
  readonly #expired: boolean;
  readonly #nearDueMs: number;
  readonly #maxAttempts: number;
  readonly #backoffMs: number;
  readonly #outbox: ExtensionApprovalAlarmOutbox | null;
  readonly #stream: ExtensionApprovalAlarmStream | null;
  readonly #quietWindows: readonly ExtensionApprovalQuietWindow[];
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #alarming = false;

  constructor(options: ExtensionApprovalAlarmNotifierOptions) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarm', 'must be an object');
    }
    for (const key of Object.keys(options)) {
      if (!ALARM_NOTIFIER_OPTION_KEYS.has(key)) {
        throw new ConfigError(`extensionApprovalAlarm.${key}`, 'is not a supported field');
      }
    }
    const ledger = options['ledger'];
    if (!(ledger instanceof ExtensionApprovalLedger)) {
      throw new ConfigError('extensionApprovalAlarm.ledger', 'must be an approval ledger');
    }
    const gate = options['gate'];
    if (!isPlainObject(gate) || typeof gate['alarm'] !== 'function') {
      throw new ConfigError('extensionApprovalAlarm.gate', 'must provide an alarm function');
    }
    this.#ledger = ledger;
    const alarm = gate['alarm'].bind(gate);
    this.#alarm = async (request, payload) => {
      await alarm(request, payload);
    };
    const intervalValue = options['intervalMs'];
    this.#intervalMs =
      intervalValue === undefined
        ? DEFAULT_EXTENSION_APPROVAL_ALARM_INTERVAL_MS
        : parseBoundedInteger(
            intervalValue,
            'extensionApprovalAlarm.intervalMs',
            MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS,
            MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS,
          );
    const nearDueValue = options['nearDue'];
    if (nearDueValue !== undefined && typeof nearDueValue !== 'boolean') {
      throw new ConfigError('extensionApprovalAlarm.nearDue', 'must be a boolean');
    }
    this.#nearDue = nearDueValue ?? true;
    const expiredValue = options['expired'];
    if (expiredValue !== undefined && typeof expiredValue !== 'boolean') {
      throw new ConfigError('extensionApprovalAlarm.expired', 'must be a boolean');
    }
    this.#expired = expiredValue ?? true;
    const nearDueMsValue = options['nearDueMs'];
    this.#nearDueMs =
      nearDueMsValue === undefined
        ? DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS
        : parseBoundedInteger(
            nearDueMsValue,
            'extensionApprovalAlarm.nearDueMs',
            0,
            MAX_EXTENSION_APPROVAL_NEAR_DUE_MS,
          );
    const maxAttemptsValue = options['maxAttempts'];
    this.#maxAttempts =
      maxAttemptsValue === undefined
        ? DEFAULT_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS
        : parseBoundedInteger(
            maxAttemptsValue,
            'extensionApprovalAlarm.maxAttempts',
            MIN_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS,
            MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS,
          );
    const backoffValue = options['backoffMs'];
    this.#backoffMs =
      backoffValue === undefined
        ? DEFAULT_EXTENSION_APPROVAL_ALARM_BACKOFF_MS
        : parseBoundedInteger(
            backoffValue,
            'extensionApprovalAlarm.backoffMs',
            0,
            MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS,
          );
    const nowValue = options['now'];
    if (nowValue === undefined) {
      this.#now = Date.now;
    } else if (typeof nowValue === 'function') {
      this.#now = nowValue as () => number;
    } else {
      throw new ConfigError('extensionApprovalAlarm.now', 'must be a function');
    }
    const outboxValue = options['outbox'];
    if (outboxValue !== undefined && !(outboxValue instanceof ExtensionApprovalAlarmOutbox)) {
      throw new ConfigError('extensionApprovalAlarm.outbox', 'must be an alarm outbox');
    }
    this.#outbox = outboxValue ?? null;
    const streamValue = options['stream'];
    if (streamValue !== undefined && !(streamValue instanceof ExtensionApprovalAlarmStream)) {
      throw new ConfigError('extensionApprovalAlarm.stream', 'must be an alarm stream');
    }
    this.#stream = streamValue ?? null;
    const quietValue = options['quietWindows'];
    this.#quietWindows =
      quietValue === undefined
        ? Object.freeze([])
        : parseQuietWindows(quietValue, 'extensionApprovalAlarm.quietWindows');
  }

  /** Whether an interval timer is currently armed. */
  get running(): boolean {
    return this.#timer !== null;
  }

  /** Interval between alarm scans, in milliseconds. */
  get intervalMs(): number {
    return this.#intervalMs;
  }

  /** Whether near-due alarms are delivered. */
  get nearDue(): boolean {
    return this.#nearDue;
  }

  /** Whether expired alarms are delivered. */
  get expired(): boolean {
    return this.#expired;
  }

  /** Lead time before a deadline used to classify near-due records. */
  get nearDueMs(): number {
    return this.#nearDueMs;
  }

  /** Failed-delivery attempts allowed per deadline window. */
  get maxAttempts(): number {
    return this.#maxAttempts;
  }

  /** Base delay before retrying a failed alarm, doubling per attempt. */
  get backoffMs(): number {
    return this.#backoffMs;
  }

  /** Recurring quiet windows that suppress delivery while active. */
  get quietWindows(): readonly ExtensionApprovalQuietWindow[] {
    return this.#quietWindows;
  }

  /** Arm the interval timer; calling `start()` twice keeps one timer. */
  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      if (this.#alarming) return;
      this.#alarming = true;
      void this.alarmDueNow()
        .catch(() => {
          // Per-record failures are isolated; a ledger failure is retried next tick.
        })
        .finally(() => {
          this.#alarming = false;
        });
    }, this.#intervalMs);
    this.#timer.unref();
  }

  /** Disarm the interval timer; safe when already stopped. */
  stop(): void {
    if (this.#timer === null) return;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  /**
   * Deliver every currently due alarm once and answer how many were delivered.
   *
   * A pending record inside the near-due window yields one near-due alarm per
   * deadline window; an expired record yields one expired alarm per expiry.
   * Records already alarmed for their current window are skipped; snoozed
   * windows are skipped until their snooze elapses; windows suppressed by an
   * active quiet window are skipped without consuming an attempt; a failed
   * delivery records an attempt with exponential backoff and is suppressed
   * until its retry instant, and a window whose attempts reached the budget
   * stops retrying. With an outbox configured, due windows are queued before
   * delivery and queued work due for an attempt is drained, so a crash
   * preserves alarms without losing the window. Per-record delivery failures
   * never reject a pass.
   */
  async alarmDueNow(): Promise<number> {
    const now = this.#now();
    const due = this.#dueWindows(now);
    if (this.#outbox === null) {
      let delivered = 0;
      for (const entry of due) {
        if (quietWindowsActiveAt(this.#quietWindows, entry.record.slotId, this.#now())) continue;
        const outcome = await this.#deliverWindow(
          entry.record,
          entry.kind,
          entry.deadlineAt,
          entry.attempts,
        );
        if (outcome.type === 'delivered') {
          delivered += 1;
          this.#emit({
            type: 'alarm.delivered',
            approvalId: entry.record.id,
            kind: entry.kind,
            deadlineAt: entry.deadlineAt,
            at: this.#now(),
          });
        } else if (outcome.type === 'failed') {
          this.#emitFailure(entry.record.id, entry.kind, entry.deadlineAt, outcome, this.#now());
        }
      }
      return delivered;
    }
    const outbox = this.#outbox;
    for (const entry of due) {
      const queued = outbox.enqueue({
        approvalId: entry.record.id,
        kind: entry.kind,
        deadlineAt: entry.deadlineAt,
      });
      if (queued.created) {
        this.#emit({
          type: 'alarm.enqueued',
          approvalId: entry.record.id,
          kind: entry.kind,
          deadlineAt: entry.deadlineAt,
          at: now,
        });
      }
    }
    let delivered = 0;
    for (const queued of outbox.list()) {
      if (queued.state !== 'queued') continue;
      const dueAt = this.#now();
      if (queued.nextAttemptAt > dueAt) continue;
      const record = this.#ledger.get(queued.approvalId);
      if (record === null) {
        this.#settleCancelled(outbox, queued, dueAt);
        continue;
      }
      const deadlineAt = this.#ledger.deadlineAt(record);
      if (
        deadlineAt !== queued.deadlineAt ||
        !this.#windowMatches(record, queued.kind) ||
        !this.#kindEnabled(queued.kind)
      ) {
        this.#settleCancelled(outbox, queued, dueAt);
        continue;
      }
      if (this.#deliveredMarker(record, queued.kind) === queued.deadlineAt) {
        try {
          outbox.markDelivered(queued.id, dueAt);
        } catch {
          // Another pass settled the entry concurrently; the ledger marker already exists.
        }
        continue;
      }
      const snooze = alarmSnoozeForWindow(
        this.#snoozeOf(record, queued.kind),
        queued.deadlineAt,
      );
      if (snooze !== null && dueAt < snooze.snoozedUntil) continue;
      const retry = alarmRetryForWindow(this.#retryOf(record, queued.kind), queued.deadlineAt);
      if (retry !== null) {
        if (retry.attempts >= this.#maxAttempts) {
          try {
            outbox.markDead(queued.id, dueAt, retry.attempts);
          } catch {
            // Another pass settled the entry concurrently; the budget stays spent.
            continue;
          }
          this.#emit({
            type: 'alarm.dead',
            approvalId: queued.approvalId,
            kind: queued.kind,
            deadlineAt: queued.deadlineAt,
            attempts: retry.attempts,
            at: dueAt,
          });
          continue;
        }
        if (dueAt < retry.retryAt) continue;
      }
      if (quietWindowsActiveAt(this.#quietWindows, record.slotId, dueAt)) continue;
      const attempts = retry?.attempts ?? queued.attempts;
      const outcome = await this.#deliverWindow(record, queued.kind, queued.deadlineAt, attempts);
      const settledAt = this.#now();
      if (outcome.type === 'delivered') {
        try {
          outbox.markDelivered(queued.id, settledAt);
        } catch {
          // Another pass settled the entry concurrently; the ledger marker records the delivery.
        }
        delivered += 1;
        this.#emit({
          type: 'alarm.delivered',
          approvalId: queued.approvalId,
          kind: queued.kind,
          deadlineAt: queued.deadlineAt,
          at: settledAt,
        });
      } else if (outcome.type === 'failed') {
        try {
          if (outcome.dead) {
            outbox.markDead(queued.id, settledAt, outcome.attempts);
          } else {
            outbox.markRetry(queued.id, settledAt, outcome.retryAt, outcome.attempts);
          }
        } catch {
          // Another pass settled the entry concurrently; the ledger retry state owns the budget.
        }
        this.#emitFailure(queued.approvalId, queued.kind, queued.deadlineAt, outcome, settledAt);
      } else {
        this.#settleCancelled(outbox, queued, settledAt);
      }
    }
    return delivered;
  }

  #dueWindows(now: number): Array<{
    readonly record: ExtensionApprovalRecord;
    readonly kind: ExtensionApprovalAlarmKind;
    readonly deadlineAt: number;
    readonly attempts: number;
  }> {
    const due: Array<{
      readonly record: ExtensionApprovalRecord;
      readonly kind: ExtensionApprovalAlarmKind;
      readonly deadlineAt: number;
      readonly attempts: number;
    }> = [];
    for (const record of this.#ledger.list()) {
      const deadlineAt = this.#ledger.deadlineAt(record);
      if (record.state === 'pending') {
        if (!this.#nearDue || record.nearDueAlarmDeadlineAt === deadlineAt) continue;
        if (deadlineAt - now > this.#nearDueMs) continue;
        const snooze = alarmSnoozeForWindow(record.nearDueAlarmSnooze, deadlineAt);
        if (snooze !== null && now < snooze.snoozedUntil) continue;
        const retry = alarmRetryForWindow(record.nearDueAlarmRetry, deadlineAt);
        if (retry !== null && !this.#retryDue(retry, now)) continue;
        due.push({ record, kind: 'near-due', deadlineAt, attempts: retry?.attempts ?? 0 });
      } else if (record.state === 'expired') {
        if (!this.#expired || record.expiredAlarmDeadlineAt === deadlineAt) continue;
        const snooze = alarmSnoozeForWindow(record.expiredAlarmSnooze, deadlineAt);
        if (snooze !== null && now < snooze.snoozedUntil) continue;
        const retry = alarmRetryForWindow(record.expiredAlarmRetry, deadlineAt);
        if (retry !== null && !this.#retryDue(retry, now)) continue;
        due.push({ record, kind: 'expired', deadlineAt, attempts: retry?.attempts ?? 0 });
      }
    }
    return due;
  }

  async #deliverWindow(
    record: ExtensionApprovalRecord,
    kind: ExtensionApprovalAlarmKind,
    deadlineAt: number,
    attempts: number,
  ): Promise<
    | { readonly type: 'delivered' }
    | { readonly type: 'stale' }
    | {
        readonly type: 'failed';
        readonly attempts: number;
        readonly retryAt: number;
        readonly dead: boolean;
      }
  > {
    const emittedAt = this.#now();
    const request = extensionApprovalRequestFromRecord(record);
    const alarm: ExtensionLifecycleApprovalAlarm = Object.freeze({
      approvalId: record.id,
      kind,
      requestedAt: record.requestedAt,
      deadlineAt,
      emittedAt,
      remainingMs: deadlineAt - emittedAt,
    });
    try {
      await this.#alarm(request, alarm);
    } catch {
      const retryAt = this.#now() + this.#backoffDelay(attempts + 1);
      try {
        const updated = this.#ledger.markAlarmFailed(record.id, kind, deadlineAt, retryAt);
        const retryState =
          kind === 'near-due' ? updated.nearDueAlarmRetry : updated.expiredAlarmRetry;
        const failedAttempts =
          alarmRetryForWindow(retryState, deadlineAt)?.attempts ?? attempts + 1;
        return {
          type: 'failed',
          attempts: failedAttempts,
          retryAt,
          dead: failedAttempts >= this.#maxAttempts,
        };
      } catch {
        // The record was decided or its window moved while the gate ran.
        return { type: 'stale' };
      }
    }
    try {
      this.#ledger.markAlarmed(record.id, kind, deadlineAt);
    } catch {
      // The window moved or the record was decided while the gate ran.
      return { type: 'stale' };
    }
    return { type: 'delivered' };
  }

  #emitFailure(
    approvalId: string,
    kind: ExtensionApprovalAlarmKind,
    deadlineAt: number,
    outcome: { readonly attempts: number; readonly retryAt: number; readonly dead: boolean },
    at: number,
  ): void {
    if (outcome.dead) {
      this.#emit({
        type: 'alarm.dead',
        approvalId,
        kind,
        deadlineAt,
        attempts: outcome.attempts,
        at,
      });
    } else {
      this.#emit({
        type: 'alarm.failed',
        approvalId,
        kind,
        deadlineAt,
        attempts: outcome.attempts,
        retryAt: outcome.retryAt,
        at,
      });
    }
  }

  #emit(input: ExtensionApprovalAlarmEventInput): void {
    if (this.#stream !== null) this.#stream.publish(input);
  }

  #settleCancelled(
    outbox: ExtensionApprovalAlarmOutbox,
    entry: ExtensionApprovalAlarmOutboxEntry,
    at: number,
  ): void {
    try {
      outbox.markCancelled(entry.id, at);
    } catch {
      // Another pass settled the entry concurrently.
      return;
    }
    this.#emit({
      type: 'alarm.cancelled',
      approvalId: entry.approvalId,
      kind: entry.kind,
      deadlineAt: entry.deadlineAt,
      at,
    });
  }

  #kindEnabled(kind: ExtensionApprovalAlarmKind): boolean {
    return kind === 'near-due' ? this.#nearDue : this.#expired;
  }

  #windowMatches(record: ExtensionApprovalRecord, kind: ExtensionApprovalAlarmKind): boolean {
    return kind === 'near-due' ? record.state === 'pending' : record.state === 'expired';
  }

  #deliveredMarker(
    record: ExtensionApprovalRecord,
    kind: ExtensionApprovalAlarmKind,
  ): number | undefined {
    return kind === 'near-due' ? record.nearDueAlarmDeadlineAt : record.expiredAlarmDeadlineAt;
  }

  #snoozeOf(
    record: ExtensionApprovalRecord,
    kind: ExtensionApprovalAlarmKind,
  ): ExtensionApprovalAlarmSnooze | undefined {
    return kind === 'near-due' ? record.nearDueAlarmSnooze : record.expiredAlarmSnooze;
  }

  #retryOf(
    record: ExtensionApprovalRecord,
    kind: ExtensionApprovalAlarmKind,
  ): ExtensionApprovalAlarmRetry | undefined {
    return kind === 'near-due' ? record.nearDueAlarmRetry : record.expiredAlarmRetry;
  }

  #retryDue(retry: ExtensionApprovalAlarmRetry, now: number): boolean {
    return retry.attempts < this.#maxAttempts && now >= retry.retryAt;
  }

  #backoffDelay(attempts: number): number {
    return Math.min(
      this.#backoffMs * 2 ** (attempts - 1),
      MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS,
    );
  }
}

/** Retry state that belongs to `deadlineAt`, or `null` for another window. */
function alarmRetryForWindow(
  retry: ExtensionApprovalAlarmRetry | undefined,
  deadlineAt: number,
): ExtensionApprovalAlarmRetry | null {
  return retry !== undefined && retry.deadlineAt === deadlineAt ? retry : null;
}

/** Snooze state that belongs to `deadlineAt`, or `null` for another window. */
function alarmSnoozeForWindow(
  snooze: ExtensionApprovalAlarmSnooze | undefined,
  deadlineAt: number,
): ExtensionApprovalAlarmSnooze | null {
  return snooze !== undefined && snooze.deadlineAt === deadlineAt ? snooze : null;
}
