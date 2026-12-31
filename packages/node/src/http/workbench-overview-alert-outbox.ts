/**
 * Durable webhook outbox for Workbench overview alert notifications.
 *
 * When the composition root configures `overviewAlertNotify`, every alert
 * transition into `firing` or back to `inactive` becomes a delivery entry per
 * selected receiver: silenced or inhibited events are recorded as `suppressed`
 * with the reason and without an attempt, while other events start `pending`
 * and are attempted immediately. Failed attempts stay pending with an
 * exponentially growing `nextAttemptAt` until the configured attempt budget is
 * spent and the entry becomes a dead letter. Dead entries can be replayed
 * explicitly; successful deliveries become `delivered`.
 *
 * Receivers carry their own URL, optional credentials, timeout, attempt budget,
 * base delay, retry jitter ceiling, delivery format and repeat interval.
 * Entries remember their receiver name so a restored ledger keeps routing
 * after a restart; deliveries whose receiver is no longer configured keep
 * retrying with an explanatory error until they are dead-lettered. Routes,
 * inhibitions and repeat decisions are made by the composition root from the
 * pure routing helpers. Retry delays grow exponentially with a deterministic
 * jitter offset derived from the delivery id and attempt number, so replicas
 * sharing one receiver spread their retry bursts without making schedules
 * unpredictable. Receivers with format `slack` receive a `{ text }` chat
 * message rendered once when the entry is created; receivers with format
 * `pagerduty` send Events API v2 payloads keyed by the receiver token as
 * routing key (`trigger` with a payload for firing and mixed batches,
 * `resolve` with the stable dedup key and no payload for resolved events) and
 * never send an Authorization header; receivers with format `opsgenie` send
 * Alerts API create payloads with an `Authorization: GenieKey <token>` header
 * for firing and mixed deliveries and POST the close body to
 * `<url>/<alias>/close?identifierType=alias` for resolved deliveries;
 * receivers with format `email` carry an `email` SMTP settings object instead
 * of a URL and send one plain-text message per entry through the built-in
 * SMTP client (success records status 250, failures record the SMTP error
 * without credentials); every other receiver keeps the canonical JSON
 * payload.
 *
 * Grouped targets buffer alerts per group key (receiver plus selected label
 * values): a new group waits `groupWaitMs`, later alerts wait at least
 * `groupIntervalMs` after the previous batch, and quiet groups repeat their
 * active firing alerts every `repeatIntervalMs`. When a buffered group or a
 * repeat becomes due, one batch delivery is recorded with the batch event
 * summarised as `firing`, `resolved` or `mixed` and every alert in the body.
 * Suppressed transitions are recorded as suppressed single deliveries and
 * still update the group's active alerts; suppressed repeats are omitted and
 * advance the repeat clock.
 *
 * The outbox is one atomically replaced schema 3 document (`0600`) under
 * `dataDir`, guarded by an insertion sequence, a bounded entry cap and a
 * bounded group cap. Schema 1 and schema 2 documents (without groups, batch
 * keys or receivers) still load and are rewritten as schema 3 on the next
 * save. A malformed or unreadable document loads as an empty outbox instead of
 * failing startup. Bodies are rendered once and replayed verbatim so a
 * receiver can deduplicate on the `x-nova-alert-delivery` header, and an
 * optional receiver secret signs the exact body with HMAC-SHA256. A previous
 * signing secret retained by a rotation still at the outbox clock is sent as
 * a second `x-nova-alert-signature-previous` signature until its window ends.
 * Tokens and secrets never appear in entries, errors or logs.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMAT,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_WAIT_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS,
  MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS,
  MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
  MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_ROUTE_DEPTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES,
  WORKBENCH_OVERVIEW_ALERT_COMPARATORS,
  WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS,
  WORKBENCH_OVERVIEW_ALERT_INHIBITION_EQUAL_LABELS,
  WORKBENCH_OVERVIEW_ALERT_METRICS,
  WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS,
  WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS,
  WORKBENCH_OVERVIEW_ALERT_SEVERITIES,
  buildWorkbenchOverviewAlertGroupBatch,
  formatWorkbenchOverviewAlertEmailBatch,
  formatWorkbenchOverviewAlertEmailNotification,
  formatWorkbenchOverviewAlertOpsgenieBatch,
  formatWorkbenchOverviewAlertOpsgenieNotification,
  formatWorkbenchOverviewAlertPagerDutyBatch,
  formatWorkbenchOverviewAlertPagerDutyNotification,
  formatWorkbenchOverviewAlertSlackBatch,
  formatWorkbenchOverviewAlertSlackNotification,
  isWorkbenchOverviewAlertGroupByLabel,
  isWorkbenchOverviewAlertId,
  isWorkbenchOverviewAlertInhibitionEqualLabel,
  isWorkbenchOverviewAlertMatcher,
  isWorkbenchOverviewAlertReceiverFormat,
  isWorkbenchOverviewAlertReceiverName,
  workbenchOverviewAlertGroupKey,
  workbenchOverviewAlertGroupLabels,
  workbenchOverviewAlertLabels,
  workbenchOverviewAlertOpsgenieDeliveryUrl,
  workbenchOverviewAlertOpsgenieGroupAlias,
  workbenchOverviewAlertOpsgenieRuleAlias,
  workbenchOverviewAlertRetryDelayMs,
  type WorkbenchOverviewAlertDeliveryTarget,
  type WorkbenchOverviewAlertGroupBatch,
  type WorkbenchOverviewAlertGroupByLabel,
  type WorkbenchOverviewAlertGroupingSettings,
  type WorkbenchOverviewAlertInhibition,
  type WorkbenchOverviewAlertInhibitionEqualLabel,
  type WorkbenchOverviewAlertMatcher,
  type WorkbenchOverviewAlertNotification,
  type WorkbenchOverviewAlertNotificationEvent,
  type WorkbenchOverviewAlertReceiverFormat,
  type WorkbenchOverviewAlertRoute,
  type WorkbenchOverviewAlertSeverity,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import { sendSmtpMessage, type SmtpSecurity } from './smtp-client.ts';
import {
  parseWorkbenchOverviewAlertEmailReceiver,
  type WorkbenchOverviewAlertEmailReceiver,
} from './workbench-overview-alert-email.ts';

/** Metadata file written under the data directory. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE = 'workbench-overview-alert-outbox.json';

/** Schema version written to the outbox document. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA = 3;

/** Earlier schema accepted on load and rewritten as the current schema. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_LEGACY_SCHEMA = 1;

/** Schema 2 adds receivers and suppression reasons to schema 1 entries. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_LEGACY_SCHEMA_V2 = 2;

/** Upper bound on delivery entries kept in one outbox. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES = 128;

/** Events a delivery entry can announce (`mixed` summarises grouped batches). */
export const WORKBENCH_OVERVIEW_ALERT_DELIVERY_EVENTS = Object.freeze([
  'firing',
  'resolved',
  'mixed',
] as const);

/** Delivery states stored in the outbox. */
export const WORKBENCH_OVERVIEW_ALERT_DELIVERY_STATES = Object.freeze([
  'pending',
  'delivered',
  'dead',
  'suppressed',
] as const);

/** State filters accepted by outbox listings. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_LIST_STATES = Object.freeze([
  'all',
  'pending',
  'delivered',
  'dead',
  'suppressed',
] as const);

/** Reasons an event was recorded as suppressed. */
export const WORKBENCH_OVERVIEW_ALERT_SUPPRESSION_REASONS = Object.freeze([
  'silence',
  'inhibition',
] as const);

/** Default timeout of one webhook attempt in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS = 5_000;

/** Smallest accepted webhook timeout in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS = 100;

/** Largest accepted webhook timeout in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS = 30_000;

/** Default attempts before a delivery becomes a dead letter. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS = 5;

/** Largest accepted attempt budget. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS = 10;

/** Default first retry delay in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS = 1_000;

/** Smallest accepted first retry delay in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS = 10;

/** Largest accepted first retry delay in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS = 60_000;

/** Upper cap of the exponential retry delay in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_RETRY_DELAY_MS = 3_600_000;

/** Header carrying the stable delivery identifier. */
export const WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER = 'x-nova-alert-delivery';

/** Header carrying the notification event name. */
export const WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER = 'x-nova-alert-event';

/** Header carrying the optional HMAC-SHA256 body signature. */
export const WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER = 'x-nova-alert-signature';

/** Header carrying the previous HMAC-SHA256 body signature during secret rotation. */
export const WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER =
  'x-nova-alert-signature-previous';

/** Largest stored body accepted when loading a document. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH = 32_768;

/** Largest group key length accepted when loading a document. */
const MAX_GROUP_KEY_LENGTH = 256;

/** Largest stored error message accepted when loading a document. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH = 512;

const DELIVERY_ID_PATTERN = /^d[1-9][0-9]{0,9}$/;
const ENTRY_KEYS_V1: ReadonlySet<string> = new Set([
  'deliveryId',
  'ruleId',
  'event',
  'state',
  'attempts',
  'maxAttempts',
  'body',
  'createdAt',
  'nextAttemptAt',
  'lastAttemptAt',
  'lastStatus',
  'lastError',
  'deliveredAt',
]);
const ENTRY_KEYS_V2: ReadonlySet<string> = new Set([
  ...ENTRY_KEYS_V1,
  'receiver',
  'suppressedBy',
]);
const ENTRY_KEYS_V3: ReadonlySet<string> = new Set([
  ...ENTRY_KEYS_V2,
  'groupKey',
  'alertCount',
]);
const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'sequence', 'entries']);
const DOCUMENT_KEYS_V3: ReadonlySet<string> = new Set([
  'schema',
  'sequence',
  'entries',
  'groups',
]);
const GROUP_KEYS: ReadonlySet<string> = new Set([
  'groupKey',
  'receiver',
  'groupLabels',
  'alerts',
  'active',
  'lastSentAt',
  'nextDispatchAt',
  'repeatIntervalMs',
  'updatedAt',
]);
const NOTIFICATION_KEYS: ReadonlySet<string> = new Set([
  'event',
  'ruleId',
  'metric',
  'comparator',
  'threshold',
  'severity',
  'value',
  'at',
  'firing',
]);
const NOTIFY_KEYS: ReadonlySet<string> = new Set([
  'url',
  'token',
  'secret',
  'timeoutMs',
  'maxAttempts',
  'baseDelayMs',
  'retryJitterMs',
  'format',
  'groupBy',
  'groupWaitMs',
  'groupIntervalMs',
  'repeatIntervalMs',
]);
const NOTIFY_GROUP_KEYS: ReadonlySet<string> = new Set([
  'receivers',
  'routes',
  'inhibitions',
  'groupBy',
  'groupWaitMs',
  'groupIntervalMs',
  'repeatIntervalMs',
]);
const RECEIVER_KEYS: ReadonlySet<string> = new Set([
  'name',
  'url',
  'email',
  'token',
  'secret',
  'timeoutMs',
  'maxAttempts',
  'baseDelayMs',
  'retryJitterMs',
  'repeatIntervalMs',
  'format',
]);
const ROUTE_KEYS: ReadonlySet<string> = new Set([
  'receiver',
  'ruleId',
  'severity',
  'matchers',
  'continue',
  'children',
  'groupBy',
  'groupWaitMs',
  'groupIntervalMs',
  'repeatIntervalMs',
]);
const INHIBITION_KEYS: ReadonlySet<string> = new Set([
  'sourceRuleId',
  'targetRuleId',
  'sourceMatchers',
  'targetMatchers',
  'equalLabels',
]);
const MAX_NOTIFY_URL_LENGTH = 2_048;
const MAX_NOTIFY_CREDENTIAL_LENGTH = 512;

/** State of one delivery entry. */
export type WorkbenchOverviewAlertDeliveryState =
  (typeof WORKBENCH_OVERVIEW_ALERT_DELIVERY_STATES)[number];

/** Listing filter accepted by the outbox. */
export type WorkbenchOverviewAlertOutboxListState =
  (typeof WORKBENCH_OVERVIEW_ALERT_OUTBOX_LIST_STATES)[number];

/** Reason a delivery entry was recorded as suppressed. */
export type WorkbenchOverviewAlertSuppressionReason =
  (typeof WORKBENCH_OVERVIEW_ALERT_SUPPRESSION_REASONS)[number];

/** Legacy single-webhook configuration accepted by the server options. */
export interface WorkbenchOverviewAlertWebhookOptions {
  readonly url: string;
  readonly token?: string;
  readonly secret?: string;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly retryJitterMs?: number;
  readonly format?: WorkbenchOverviewAlertReceiverFormat;
  readonly groupBy?: readonly WorkbenchOverviewAlertGroupByLabel[];
  readonly groupWaitMs?: number;
  readonly groupIntervalMs?: number;
  readonly repeatIntervalMs?: number | null;
}

/** SMTP settings accepted for a receiver with format `email`. */
export interface WorkbenchOverviewAlertEmailOptions {
  readonly host: string;
  readonly port?: number;
  readonly security?: SmtpSecurity;
  readonly from: string;
  readonly to: string | readonly string[];
  readonly username?: string;
  readonly password?: string;
  readonly ca?: string;
  readonly subjectPrefix?: string;
  readonly heloDomain?: string;
}

/** Receiver entry accepted in the grouped configuration. */
export interface WorkbenchOverviewAlertReceiverOptions {
  readonly name: string;
  /** Destination URL of web receivers; omitted by email receivers. */
  readonly url?: string;
  /** SMTP settings of email receivers; forbidden for web receivers. */
  readonly email?: WorkbenchOverviewAlertEmailOptions;
  readonly token?: string;
  readonly secret?: string;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly retryJitterMs?: number;
  readonly format?: WorkbenchOverviewAlertReceiverFormat;
  readonly repeatIntervalMs?: number;
}

/**
 * Route entry accepted in the grouped configuration. `receiver` may be omitted
 * only when `children` is non-empty, making the route a grouping node that
 * dispatches exclusively to its children.
 */
export interface WorkbenchOverviewAlertRouteOptions {
  readonly receiver?: string | null;
  readonly ruleId?: string | null;
  readonly severity?: WorkbenchOverviewAlertSeverity | null;
  readonly matchers?: readonly WorkbenchOverviewAlertMatcher[];
  readonly continue?: boolean;
  readonly children?: readonly WorkbenchOverviewAlertRouteOptions[];
  readonly groupBy?: readonly WorkbenchOverviewAlertGroupByLabel[];
  readonly groupWaitMs?: number;
  readonly groupIntervalMs?: number;
  readonly repeatIntervalMs?: number;
}

/**
 * Inhibition entry accepted in the grouped configuration: either the legacy
 * `sourceRuleId`/`targetRuleId` pair or label matcher lists with optional
 * equal labels.
 */
export interface WorkbenchOverviewAlertInhibitionOptions {
  readonly sourceRuleId?: string;
  readonly targetRuleId?: string;
  readonly sourceMatchers?: readonly WorkbenchOverviewAlertMatcher[];
  readonly targetMatchers?: readonly WorkbenchOverviewAlertMatcher[];
  readonly equalLabels?: readonly WorkbenchOverviewAlertInhibitionEqualLabel[];
}

/**
 * Grouped receiver, route and inhibition configuration. The optional top-level
 * grouping fields provide defaults for every receiver and are overridden per
 * route; grouping is disabled unless `groupBy` selects at least one label.
 */
export interface WorkbenchOverviewAlertNotifyOptions {
  readonly receivers: readonly WorkbenchOverviewAlertReceiverOptions[];
  readonly routes?: readonly WorkbenchOverviewAlertRouteOptions[];
  readonly inhibitions?: readonly WorkbenchOverviewAlertInhibitionOptions[];
  readonly groupBy?: readonly WorkbenchOverviewAlertGroupByLabel[];
  readonly groupWaitMs?: number;
  readonly groupIntervalMs?: number;
  readonly repeatIntervalMs?: number | null;
}

/** Configuration shape accepted by the `overviewAlertNotify` server option. */
export type WorkbenchOverviewAlertNotifyInput =
  | WorkbenchOverviewAlertWebhookOptions
  | WorkbenchOverviewAlertNotifyOptions;

/** Validated, frozen receiver configuration. */
export interface WorkbenchOverviewAlertReceiver {
  readonly name: string;
  /** Destination URL of web receivers, or `null` for email receivers. */
  readonly url: string | null;
  readonly token: string | null;
  readonly secret: string | null;
  /** SMTP settings of email receivers, or `null` for web receivers. */
  readonly email: WorkbenchOverviewAlertEmailReceiver | null;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly retryJitterMs: number;
  readonly format: WorkbenchOverviewAlertReceiverFormat;
  readonly repeatIntervalMs: number;
}

/** Previous HMAC signing secret still accepted for one receiver until `expiresAt`. */
export interface WorkbenchOverviewAlertSecretRotation {
  readonly receiver: string;
  readonly previousSecret: string;
  readonly expiresAt: number;
}

/** Validated, frozen notification configuration. */
export interface ResolvedWorkbenchOverviewAlertNotifyOptions {
  readonly receivers: readonly WorkbenchOverviewAlertReceiver[];
  readonly routes: readonly WorkbenchOverviewAlertRoute[];
  readonly inhibitions: readonly WorkbenchOverviewAlertInhibition[];
  readonly grouping: WorkbenchOverviewAlertGroupingSettings;
}

/** Event recorded on one delivery entry (group batches may be `mixed`). */
export type WorkbenchOverviewAlertDeliveryEvent =
  | WorkbenchOverviewAlertNotificationEvent
  | 'mixed';

/** Persisted outbox delivery entry. */
export interface WorkbenchOverviewAlertDeliveryEntry {
  readonly deliveryId: string;
  /** Rule of a single-event delivery, or `null` for a grouped batch. */
  readonly ruleId: string | null;
  readonly event: WorkbenchOverviewAlertDeliveryEvent;
  readonly state: WorkbenchOverviewAlertDeliveryState;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly body: string;
  readonly createdAt: number;
  readonly nextAttemptAt: number | null;
  readonly lastAttemptAt: number | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
  readonly receiver: string;
  readonly suppressedBy: WorkbenchOverviewAlertSuppressionReason | null;
  /** Group key of a grouped batch delivery, or `null` for a single event. */
  readonly groupKey: string | null;
  /** Number of alerts carried by the delivery (1 for single events). */
  readonly alertCount: number;
}

/** Durable buffered state of one alert group. */
export interface WorkbenchOverviewAlertGroup {
  readonly groupKey: string;
  readonly receiver: string;
  readonly groupLabels: Readonly<Record<string, string>>;
  /** Alerts buffered for the next batch, in arrival order. */
  readonly alerts: readonly WorkbenchOverviewAlertNotification[];
  /** Latest firing notification per active rule, ordered by first activation. */
  readonly active: readonly WorkbenchOverviewAlertNotification[];
  readonly lastSentAt: number | null;
  /** Time the buffered alerts become due, or `null` while the buffer is empty. */
  readonly nextDispatchAt: number | null;
  readonly repeatIntervalMs: number;
  readonly updatedAt: number;
}

/** Options accepted by `flush`. */
export interface WorkbenchOverviewAlertFlushOptions {
  /**
   * Re-evaluate suppression for each active alert of a repeated group batch.
   * A non-null reason omits the alert from the repeat batch; when every active
   * alert is suppressed no delivery is recorded and the repeat clock advances.
   */
  readonly suppressGroupRepeat?: (
    notification: WorkbenchOverviewAlertNotification,
  ) => WorkbenchOverviewAlertSuppressionReason | null;
}

/** Result of recording one alert transition into a group. */
export interface WorkbenchOverviewAlertGroupedOutcome {
  readonly group: WorkbenchOverviewAlertGroup;
  readonly entry: WorkbenchOverviewAlertDeliveryEntry | null;
}

/** Delivery counts per state. */
export interface WorkbenchOverviewAlertOutboxCounts {
  readonly pending: number;
  readonly delivered: number;
  readonly dead: number;
  readonly suppressed: number;
}

/** Options accepted by {@link WorkbenchOverviewAlertOutbox}. */
export interface WorkbenchOverviewAlertOutboxOptions {
  readonly endpoint: ResolvedWorkbenchOverviewAlertNotifyOptions;
  readonly filePath?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Previous signing secrets still accepted for rotated receivers. */
  readonly secretRotations?: readonly WorkbenchOverviewAlertSecretRotation[];
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseBoundedInteger(
  value: unknown,
  path: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseCredential(value: unknown, path: string): string | null {
  if (value === undefined) return null;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_NOTIFY_CREDENTIAL_LENGTH ||
    /\s/.test(value)
  ) {
    throw new ConfigError(
      path,
      `must be a non-empty string without whitespace of at most ${MAX_NOTIFY_CREDENTIAL_LENGTH} characters`,
    );
  }
  return value;
}

function parseNotifyUrl(value: unknown, path: string): string {
  let parsedUrl: URL | null = null;
  if (typeof value === 'string' && value.length > 0 && value.length <= MAX_NOTIFY_URL_LENGTH) {
    try {
      parsedUrl = new URL(value);
    } catch {
      parsedUrl = null;
    }
  }
  if (
    parsedUrl === null ||
    (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
    parsedUrl.hostname.length === 0
  ) {
    throw new ConfigError(path, 'must be an http or https URL');
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new ConfigError(path, 'must not embed credentials');
  }
  return value as string;
}

function parseGroupBy(value: unknown, path: string): readonly WorkbenchOverviewAlertGroupByLabel[] {
  if (!Array.isArray(value)) {
    throw new ConfigError(path, 'must be an array of label names');
  }
  if (value.length > WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS.length) {
    throw new ConfigError(
      path,
      `must contain at most ${WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS.length} labels`,
    );
  }
  const seen = new Set<string>();
  const labels: WorkbenchOverviewAlertGroupByLabel[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const label = value[index];
    if (!isWorkbenchOverviewAlertGroupByLabel(label)) {
      throw new ConfigError(
        `${path}[${index}]`,
        `must be one of ${WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS.join(', ')}`,
      );
    }
    if (seen.has(label)) {
      throw new ConfigError(`${path}[${index}]`, 'duplicates an earlier label');
    }
    seen.add(label);
    labels.push(label);
  }
  labels.sort();
  return Object.freeze(labels);
}

function parseOptionalBoundedInteger(
  value: unknown,
  path: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseRootGrouping(
  value: Record<string, unknown>,
): WorkbenchOverviewAlertGroupingSettings {
  const groupByRaw = value['groupBy'];
  const groupBy =
    groupByRaw === undefined
      ? DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING.groupBy
      : parseGroupBy(groupByRaw, 'overviewAlertNotify.groupBy');
  const groupWaitMs = parseBoundedInteger(
    value['groupWaitMs'],
    'overviewAlertNotify.groupWaitMs',
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING.groupWaitMs,
    0,
    MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_WAIT_MS,
  );
  const groupIntervalMs = parseBoundedInteger(
    value['groupIntervalMs'],
    'overviewAlertNotify.groupIntervalMs',
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING.groupIntervalMs,
    0,
    MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS,
  );
  const repeatRaw = value['repeatIntervalMs'];
  let repeatIntervalMs: number | null;
  if (repeatRaw === undefined || repeatRaw === null) {
    repeatIntervalMs = null;
  } else if (
    typeof repeatRaw === 'number' &&
    Number.isSafeInteger(repeatRaw) &&
    repeatRaw >= 0 &&
    repeatRaw <= MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS
  ) {
    repeatIntervalMs = repeatRaw;
  } else {
    throw new ConfigError(
      'overviewAlertNotify.repeatIntervalMs',
      `must be null or an integer between 0 and ${MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS}`,
    );
  }
  return Object.freeze({
    groupBy,
    groupWaitMs,
    groupIntervalMs,
    repeatIntervalMs,
  });
}

function parseReceiverFormat(
  value: unknown,
  path: string,
): WorkbenchOverviewAlertReceiverFormat {
  if (value === undefined) return DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMAT;
  if (!isWorkbenchOverviewAlertReceiverFormat(value)) {
    throw new ConfigError(
      path,
      `must be one of ${WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS.join(', ')}`,
    );
  }
  return value;
}

/**
 * Validate one receiver configuration object or management request body.
 * Accepts exactly the receiver keys (`name`, `url`, `email`, optional `token`,
 * `secret`, `timeoutMs`, `maxAttempts`, `baseDelayMs`, `retryJitterMs`,
 * `format` and `repeatIntervalMs`) and rejects unknown keys, non-HTTP(S)
 * URLs with embedded credentials, empty or whitespace credentials, invalid
 * receiver names and out-of-range budgets with `ConfigError` naming `path`.
 * Receivers with format `pagerduty` or `opsgenie` require a `token` (the
 * PagerDuty routing key or the Opsgenie GenieKey); receivers with format
 * `email` require `email` SMTP settings and forbid `url`, `token` and
 * `secret`, while other formats forbid `email`. The returned receiver is
 * frozen.
 */
export function parseWorkbenchOverviewAlertReceiver(
  value: unknown,
  path: string,
): WorkbenchOverviewAlertReceiver {
  if (!isPlainObject(value)) {
    throw new ConfigError(path, 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!RECEIVER_KEYS.has(key)) {
      throw new ConfigError(path, `option ${key} is not supported`);
    }
  }
  const name = value['name'];
  if (!isWorkbenchOverviewAlertReceiverName(name)) {
    throw new ConfigError(
      `${path}.name`,
      `must be a lowercase name of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH} characters`,
    );
  }
  const format = parseReceiverFormat(value['format'], `${path}.format`);
  if (format === 'email') {
    for (const unsupported of ['url', 'token', 'secret']) {
      if (value[unsupported] !== undefined) {
        throw new ConfigError(
          `${path}.${unsupported}`,
          'must be omitted for email receivers; configure the email object instead',
        );
      }
    }
    if (value['email'] === undefined) {
      throw new ConfigError(`${path}.email`, 'must be set for email receivers');
    }
    return Object.freeze({
      name,
      url: null,
      token: null,
      secret: null,
      email: parseWorkbenchOverviewAlertEmailReceiver(value['email'], `${path}.email`),
      timeoutMs: parseBoundedInteger(
        value['timeoutMs'],
        `${path}.timeoutMs`,
        DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
        MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
        MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
      ),
      maxAttempts: parseBoundedInteger(
        value['maxAttempts'],
        `${path}.maxAttempts`,
        DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
        1,
        MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
      ),
      baseDelayMs: parseBoundedInteger(
        value['baseDelayMs'],
        `${path}.baseDelayMs`,
        DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
        MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
        MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
      ),
      retryJitterMs: parseBoundedInteger(
        value['retryJitterMs'],
        `${path}.retryJitterMs`,
        DEFAULT_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
        0,
        MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
      ),
      format,
      repeatIntervalMs: parseBoundedInteger(
        value['repeatIntervalMs'],
        `${path}.repeatIntervalMs`,
        0,
        0,
        MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
      ),
    });
  }
  if (value['email'] !== undefined) {
    throw new ConfigError(`${path}.email`, 'is only supported for email receivers');
  }
  const token = parseCredential(value['token'], `${path}.token`);
  if ((format === 'pagerduty' || format === 'opsgenie') && token === null) {
    throw new ConfigError(`${path}.token`, `must be set for ${format} receivers`);
  }
  return Object.freeze({
    name,
    url: parseNotifyUrl(value['url'], `${path}.url`),
    token,
    secret: parseCredential(value['secret'], `${path}.secret`),
    email: null,
    timeoutMs: parseBoundedInteger(
      value['timeoutMs'],
      `${path}.timeoutMs`,
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
      MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
    ),
    maxAttempts: parseBoundedInteger(
      value['maxAttempts'],
      `${path}.maxAttempts`,
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
      1,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
    ),
    baseDelayMs: parseBoundedInteger(
      value['baseDelayMs'],
      `${path}.baseDelayMs`,
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
      MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
    ),
    retryJitterMs: parseBoundedInteger(
      value['retryJitterMs'],
      `${path}.retryJitterMs`,
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
      0,
      MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS,
    ),
    format,
    repeatIntervalMs: parseBoundedInteger(
      value['repeatIntervalMs'],
      `${path}.repeatIntervalMs`,
      0,
      0,
      MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
    ),
  });
}

function parseReceiver(value: unknown, index: number): WorkbenchOverviewAlertReceiver {
  return parseWorkbenchOverviewAlertReceiver(value, `overviewAlertNotify.receivers[${index}]`);
}

function parseNotifyMatchers(
  value: unknown,
  path: string,
): readonly WorkbenchOverviewAlertMatcher[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) {
    throw new ConfigError(path, 'must be an array of matchers');
  }
  if (value.length > MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS} matchers`,
    );
  }
  const matchers: WorkbenchOverviewAlertMatcher[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isWorkbenchOverviewAlertMatcher(entry)) {
      throw new ConfigError(
        `${path}[${index}]`,
        'must be a matcher with a known label, operator, non-empty value and valid regular expression',
      );
    }
    const key = `${entry.label}\u0000${entry.operator}\u0000${entry.value}`;
    if (seen.has(key)) {
      throw new ConfigError(`${path}[${index}]`, 'duplicates an earlier matcher');
    }
    seen.add(key);
    matchers.push(Object.freeze({ label: entry.label, operator: entry.operator, value: entry.value }));
  }
  return Object.freeze(matchers);
}

function routeIdentity(route: WorkbenchOverviewAlertRoute): string {
  const matcherKey = route.matchers
    .map((matcher) => `${matcher.label}${matcher.operator}${matcher.value}`)
    .join('&&');
  const childKey = route.children.map(routeIdentity).join(',');
  const groupingKey = [
    route.groupBy === undefined ? '' : route.groupBy.join('&'),
    route.groupWaitMs === undefined ? '' : String(route.groupWaitMs),
    route.groupIntervalMs === undefined ? '' : String(route.groupIntervalMs),
    route.repeatIntervalMs === undefined ? '' : String(route.repeatIntervalMs),
  ].join('\u0000');
  return `${route.receiver ?? ''}\u0000${route.ruleId ?? ''}\u0000${route.severity ?? ''}\u0000${matcherKey}\u0000${route.continue ? '1' : '0'}\u0000${groupingKey}\u0000[${childKey}]`;
}

function parseRoute(
  value: unknown,
  path: string,
  receiverNames: ReadonlySet<string>,
  depth: number,
  budget: { count: number },
): WorkbenchOverviewAlertRoute {
  if (!isPlainObject(value)) {
    throw new ConfigError(path, 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!ROUTE_KEYS.has(key)) {
      throw new ConfigError(path, `option ${key} is not supported`);
    }
  }
  budget.count += 1;
  if (budget.count > MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES) {
    throw new ConfigError(
      path,
      `routes must not exceed ${MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES} nodes in total`,
    );
  }
  const receiverRaw = value['receiver'];
  let receiver: string | null = null;
  if (receiverRaw !== undefined && receiverRaw !== null) {
    if (typeof receiverRaw !== 'string' || !receiverNames.has(receiverRaw)) {
      throw new ConfigError(`${path}.receiver`, 'must reference a configured receiver');
    }
    receiver = receiverRaw;
  }
  const ruleIdRaw = value['ruleId'] === undefined ? null : value['ruleId'];
  if (ruleIdRaw !== null && !isWorkbenchOverviewAlertId(ruleIdRaw)) {
    throw new ConfigError(`${path}.ruleId`, 'must be null or a valid alert rule identifier');
  }
  const severityRaw = value['severity'] === undefined ? null : value['severity'];
  if (
    severityRaw !== null &&
    !(WORKBENCH_OVERVIEW_ALERT_SEVERITIES as readonly unknown[]).includes(severityRaw)
  ) {
    throw new ConfigError(
      `${path}.severity`,
      `must be one of ${WORKBENCH_OVERVIEW_ALERT_SEVERITIES.join(', ')}`,
    );
  }
  const matchers = parseNotifyMatchers(value['matchers'], `${path}.matchers`);
  const continueRaw = value['continue'];
  if (continueRaw !== undefined && typeof continueRaw !== 'boolean') {
    throw new ConfigError(`${path}.continue`, 'must be a boolean');
  }
  if (ruleIdRaw === null && severityRaw === null && matchers.length === 0) {
    throw new ConfigError(path, 'must constrain ruleId, severity or matchers');
  }
  const rawChildren = value['children'];
  const children: WorkbenchOverviewAlertRoute[] = [];
  if (rawChildren !== undefined) {
    if (!Array.isArray(rawChildren)) {
      throw new ConfigError(`${path}.children`, 'must be an array of routes');
    }
    if (rawChildren.length > 0 && depth + 1 > MAX_WORKBENCH_OVERVIEW_ALERT_ROUTE_DEPTH) {
      throw new ConfigError(
        `${path}.children`,
        `must not nest deeper than ${MAX_WORKBENCH_OVERVIEW_ALERT_ROUTE_DEPTH} levels`,
      );
    }
    const seenChildren = new Set<string>();
    for (let index = 0; index < rawChildren.length; index += 1) {
      const childPath = `${path}.children[${index}]`;
      const child = parseRoute(rawChildren[index], childPath, receiverNames, depth + 1, budget);
      const key = routeIdentity(child);
      if (seenChildren.has(key)) {
        throw new ConfigError(childPath, 'duplicates an earlier route');
      }
      seenChildren.add(key);
      children.push(child);
    }
  }
  if (receiver === null && children.length === 0) {
    throw new ConfigError(
      `${path}.receiver`,
      'must reference a configured receiver or define child routes',
    );
  }
  const groupBy = value['groupBy'] === undefined
    ? undefined
    : parseGroupBy(value['groupBy'], `${path}.groupBy`);
  const groupWaitMs = parseOptionalBoundedInteger(
    value['groupWaitMs'],
    `${path}.groupWaitMs`,
    0,
    MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_WAIT_MS,
  );
  const groupIntervalMs = parseOptionalBoundedInteger(
    value['groupIntervalMs'],
    `${path}.groupIntervalMs`,
    0,
    MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS,
  );
  const repeatIntervalMs = parseOptionalBoundedInteger(
    value['repeatIntervalMs'],
    `${path}.repeatIntervalMs`,
    0,
    MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
  );
  return Object.freeze({
    receiver,
    ruleId: ruleIdRaw as string | null,
    severity: severityRaw as WorkbenchOverviewAlertSeverity | null,
    matchers,
    continue: continueRaw === true,
    children: Object.freeze(children),
    ...(groupBy === undefined ? {} : { groupBy }),
    ...(groupWaitMs === undefined ? {} : { groupWaitMs }),
    ...(groupIntervalMs === undefined ? {} : { groupIntervalMs }),
    ...(repeatIntervalMs === undefined ? {} : { repeatIntervalMs }),
  });
}

function exactAlertName(matchers: readonly WorkbenchOverviewAlertMatcher[]): string | null {
  const matcher = matchers.find(
    (candidate) => candidate.label === 'alertname' && candidate.operator === '=',
  );
  return matcher === undefined ? null : matcher.value;
}

function parseInhibition(value: unknown, index: number): WorkbenchOverviewAlertInhibition {
  const base = `overviewAlertNotify.inhibitions[${index}]`;
  if (!isPlainObject(value)) {
    throw new ConfigError(base, 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!INHIBITION_KEYS.has(key)) {
      throw new ConfigError(base, `option ${key} is not supported`);
    }
  }
  const hasLegacy = value['sourceRuleId'] !== undefined || value['targetRuleId'] !== undefined;
  const hasMatchers =
    value['sourceMatchers'] !== undefined ||
    value['targetMatchers'] !== undefined ||
    value['equalLabels'] !== undefined;
  if (hasLegacy && hasMatchers) {
    throw new ConfigError(
      base,
      'cannot combine sourceRuleId and targetRuleId with sourceMatchers, targetMatchers or equalLabels',
    );
  }
  if (hasLegacy) {
    const sourceRuleId = value['sourceRuleId'];
    if (!isWorkbenchOverviewAlertId(sourceRuleId)) {
      throw new ConfigError(`${base}.sourceRuleId`, 'must be a valid alert rule identifier');
    }
    const targetRuleId = value['targetRuleId'];
    if (!isWorkbenchOverviewAlertId(targetRuleId)) {
      throw new ConfigError(`${base}.targetRuleId`, 'must be a valid alert rule identifier');
    }
    if (sourceRuleId === targetRuleId) {
      throw new ConfigError(base, 'sourceRuleId and targetRuleId must differ');
    }
    return Object.freeze({
      sourceMatchers: Object.freeze([
        Object.freeze({ label: 'alertname' as const, operator: '=' as const, value: sourceRuleId }),
      ]),
      targetMatchers: Object.freeze([
        Object.freeze({ label: 'alertname' as const, operator: '=' as const, value: targetRuleId }),
      ]),
      equalLabels: Object.freeze([]),
    });
  }
  const sourceMatchers = parseNotifyMatchers(value['sourceMatchers'], `${base}.sourceMatchers`);
  const targetMatchers = parseNotifyMatchers(value['targetMatchers'], `${base}.targetMatchers`);
  if (sourceMatchers.length === 0 && targetMatchers.length === 0) {
    throw new ConfigError(base, 'must constrain sourceMatchers or targetMatchers');
  }
  const rawEqualLabels = value['equalLabels'];
  const equalLabels: WorkbenchOverviewAlertInhibitionEqualLabel[] = [];
  if (rawEqualLabels !== undefined) {
    if (!Array.isArray(rawEqualLabels)) {
      throw new ConfigError(`${base}.equalLabels`, 'must be an array of label names');
    }
    const seenEqual = new Set<string>();
    for (let labelIndex = 0; labelIndex < rawEqualLabels.length; labelIndex += 1) {
      const label = rawEqualLabels[labelIndex];
      if (!isWorkbenchOverviewAlertInhibitionEqualLabel(label)) {
        throw new ConfigError(
          `${base}.equalLabels[${labelIndex}]`,
          `must be one of ${WORKBENCH_OVERVIEW_ALERT_INHIBITION_EQUAL_LABELS.join(', ')}`,
        );
      }
      if (seenEqual.has(label)) {
        throw new ConfigError(`${base}.equalLabels[${labelIndex}]`, 'duplicates an earlier label');
      }
      seenEqual.add(label);
      equalLabels.push(label);
    }
  }
  const sourceRule = exactAlertName(sourceMatchers);
  if (sourceRule !== null && sourceRule === exactAlertName(targetMatchers)) {
    throw new ConfigError(base, 'must reference different alert rules');
  }
  return Object.freeze({
    sourceMatchers,
    targetMatchers,
    equalLabels: Object.freeze(equalLabels),
  });
}

function parseGroupedNotifyOptions(
  value: Record<string, unknown>,
): ResolvedWorkbenchOverviewAlertNotifyOptions {
  for (const key of Object.keys(value)) {
    if (!NOTIFY_GROUP_KEYS.has(key)) {
      throw new ConfigError('overviewAlertNotify', `option ${key} is not supported`);
    }
  }
  const rawReceivers = value['receivers'];
  if (!Array.isArray(rawReceivers)) {
    throw new ConfigError('overviewAlertNotify.receivers', 'must be an array');
  }
  if (rawReceivers.length === 0 || rawReceivers.length > MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS) {
    throw new ConfigError(
      'overviewAlertNotify.receivers',
      `must contain between 1 and ${MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS} receivers`,
    );
  }
  const receivers: WorkbenchOverviewAlertReceiver[] = [];
  const receiverNames = new Set<string>();
  for (let index = 0; index < rawReceivers.length; index += 1) {
    const receiver = parseReceiver(rawReceivers[index], index);
    if (receiverNames.has(receiver.name)) {
      throw new ConfigError(
        `overviewAlertNotify.receivers[${index}].name`,
        `duplicates receiver ${receiver.name}`,
      );
    }
    receiverNames.add(receiver.name);
    receivers.push(receiver);
  }

  const rawRoutes = value['routes'] === undefined ? [] : value['routes'];
  if (!Array.isArray(rawRoutes)) {
    throw new ConfigError('overviewAlertNotify.routes', 'must be an array');
  }
  if (rawRoutes.length > MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES) {
    throw new ConfigError(
      'overviewAlertNotify.routes',
      `must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES} routes`,
    );
  }
  const routes: WorkbenchOverviewAlertRoute[] = [];
  const seenRoutes = new Set<string>();
  const budget = { count: 0 };
  for (let index = 0; index < rawRoutes.length; index += 1) {
    const route = parseRoute(
      rawRoutes[index],
      `overviewAlertNotify.routes[${index}]`,
      receiverNames,
      1,
      budget,
    );
    const key = routeIdentity(route);
    if (seenRoutes.has(key)) {
      throw new ConfigError(`overviewAlertNotify.routes[${index}]`, 'duplicates an earlier route');
    }
    seenRoutes.add(key);
    routes.push(route);
  }
  if (routes.length > 0 && !receiverNames.has(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER)) {
    throw new ConfigError(
      'overviewAlertNotify.routes',
      `requires a receiver named ${DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER}`,
    );
  }

  const rawInhibitions = value['inhibitions'] === undefined ? [] : value['inhibitions'];
  if (!Array.isArray(rawInhibitions)) {
    throw new ConfigError('overviewAlertNotify.inhibitions', 'must be an array');
  }
  if (rawInhibitions.length > MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS) {
    throw new ConfigError(
      'overviewAlertNotify.inhibitions',
      `must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS} inhibitions`,
    );
  }
  const inhibitions: WorkbenchOverviewAlertInhibition[] = [];
  const seenInhibitions = new Set<string>();
  for (let index = 0; index < rawInhibitions.length; index += 1) {
    const inhibition = parseInhibition(rawInhibitions[index], index);
    const matcherKey = (matchers: readonly WorkbenchOverviewAlertMatcher[]): string =>
      matchers.map((matcher) => `${matcher.label}${matcher.operator}${matcher.value}`).join('&&');
    const key = `${matcherKey(inhibition.sourceMatchers)}\u0000${matcherKey(inhibition.targetMatchers)}\u0000${inhibition.equalLabels.join('&&')}`;
    if (seenInhibitions.has(key)) {
      throw new ConfigError(
        `overviewAlertNotify.inhibitions[${index}]`,
        'duplicates an earlier inhibition',
      );
    }
    seenInhibitions.add(key);
    inhibitions.push(inhibition);
  }

  return Object.freeze({
    receivers: Object.freeze(receivers),
    routes: Object.freeze(routes),
    inhibitions: Object.freeze(inhibitions),
    grouping: parseRootGrouping(value),
  });
}

/**
 * Validate the `overviewAlertNotify` server option. Accepts either the legacy
 * single-webhook shape (`url` with optional token, secret and budgets) or the
 * grouped shape (`receivers` with optional `routes` and `inhibitions`).
 * Unknown fields, non-HTTP(S) URLs, embedded credentials, empty or whitespace
 * credentials, invalid or duplicate receiver names, routes referencing unknown
 * receivers, routes without a rule or severity constraint, routes without a
 * `default` receiver, self or duplicate inhibitions and out-of-range budgets
 * are rejected with `ConfigError` at startup instead of on the first alert.
 */
export function parseWorkbenchOverviewAlertNotifyOptions(
  value: unknown,
): ResolvedWorkbenchOverviewAlertNotifyOptions {
  if (!isPlainObject(value)) {
    throw new ConfigError('overviewAlertNotify', 'must be an object');
  }
  if ('receivers' in value) return parseGroupedNotifyOptions(value);
  for (const key of Object.keys(value)) {
    if (!NOTIFY_KEYS.has(key)) {
      throw new ConfigError('overviewAlertNotify', `option ${key} is not supported`);
    }
  }
  if (value['format'] === 'email') {
    throw new ConfigError(
      'overviewAlertNotify.format',
      'email receivers require the grouped receivers shape',
    );
  }
  const receiver = parseWorkbenchOverviewAlertReceiver(
    {
      name: DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER,
      url: value['url'],
      token: value['token'],
      secret: value['secret'],
      timeoutMs: value['timeoutMs'],
      maxAttempts: value['maxAttempts'],
      baseDelayMs: value['baseDelayMs'],
      retryJitterMs: value['retryJitterMs'],
      format: value['format'],
    },
    'overviewAlertNotify',
  );
  return Object.freeze({
    receivers: Object.freeze([receiver]),
    routes: Object.freeze([]),
    inhibitions: Object.freeze([]),
    grouping: parseRootGrouping(value),
  });
}

function nullableBoundedInteger(value: unknown, min: number, max: number): value is number | null {
  if (value === null) return true;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isControlFreeString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function decodeNotification(value: unknown): WorkbenchOverviewAlertNotification | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!NOTIFICATION_KEYS.has(key)) return null;
  }
  const event = value['event'];
  if (
    !(WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS as readonly unknown[]).includes(event)
  ) {
    return null;
  }
  const ruleId = value['ruleId'];
  if (!isWorkbenchOverviewAlertId(ruleId)) return null;
  const metric = value['metric'];
  if (!(WORKBENCH_OVERVIEW_ALERT_METRICS as readonly unknown[]).includes(metric)) return null;
  const comparator = value['comparator'];
  if (!(WORKBENCH_OVERVIEW_ALERT_COMPARATORS as readonly unknown[]).includes(comparator)) {
    return null;
  }
  const threshold = value['threshold'];
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) return null;
  const severity = value['severity'];
  if (!(WORKBENCH_OVERVIEW_ALERT_SEVERITIES as readonly unknown[]).includes(severity)) {
    return null;
  }
  const alertValue = value['value'];
  if (typeof alertValue !== 'number' || !Number.isFinite(alertValue)) return null;
  const at = value['at'];
  if (!isNonNegativeInteger(at)) return null;
  const firing = value['firing'];
  if (typeof firing !== 'boolean' || firing !== (event === 'firing')) return null;
  return Object.freeze({
    event: event as WorkbenchOverviewAlertNotificationEvent,
    ruleId,
    metric: metric as WorkbenchOverviewAlertNotification['metric'],
    comparator: comparator as WorkbenchOverviewAlertNotification['comparator'],
    threshold,
    severity: severity as WorkbenchOverviewAlertNotification['severity'],
    value: alertValue,
    at,
    firing,
  });
}

function decodeGroupLabels(value: unknown): Readonly<Record<string, string>> | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS.length) {
    return null;
  }
  const labels: Record<string, string> = {};
  for (const key of keys) {
    if (!isWorkbenchOverviewAlertGroupByLabel(key)) return null;
    const labelValue = value[key];
    if (
      typeof labelValue !== 'string' ||
      labelValue.length === 0 ||
      labelValue.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(labelValue)
    ) {
      return null;
    }
    labels[key] = labelValue;
  }
  return Object.freeze(labels);
}

function decodeGroup(value: unknown): WorkbenchOverviewAlertGroup | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!GROUP_KEYS.has(key)) return null;
  }
  const receiver = value['receiver'];
  if (!isWorkbenchOverviewAlertReceiverName(receiver)) return null;
  const groupLabels = decodeGroupLabels(value['groupLabels']);
  if (groupLabels === null) return null;
  const groupKey = value['groupKey'];
  if (typeof groupKey !== 'string' || groupKey !== workbenchOverviewAlertGroupKey(receiver, groupLabels)) {
    return null;
  }
  const rawAlerts = value['alerts'];
  if (!Array.isArray(rawAlerts) || rawAlerts.length > MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS) {
    return null;
  }
  const alerts: WorkbenchOverviewAlertNotification[] = [];
  for (const raw of rawAlerts) {
    const alert = decodeNotification(raw);
    if (alert === null) return null;
    alerts.push(alert);
  }
  const rawActive = value['active'];
  if (!Array.isArray(rawActive) || rawActive.length > MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS) {
    return null;
  }
  const active: WorkbenchOverviewAlertNotification[] = [];
  const activeRules = new Set<string>();
  for (const raw of rawActive) {
    const alert = decodeNotification(raw);
    if (alert === null || alert.event !== 'firing') return null;
    if (activeRules.has(alert.ruleId)) return null;
    activeRules.add(alert.ruleId);
    active.push(alert);
  }
  const lastSentAt = value['lastSentAt'];
  if (!nullableBoundedInteger(lastSentAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  const nextDispatchAt = value['nextDispatchAt'];
  if (!nullableBoundedInteger(nextDispatchAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  if ((alerts.length === 0) !== (nextDispatchAt === null)) return null;
  const repeatIntervalMs = value['repeatIntervalMs'];
  if (
    typeof repeatIntervalMs !== 'number' ||
    !Number.isSafeInteger(repeatIntervalMs) ||
    repeatIntervalMs < 0 ||
    repeatIntervalMs > MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS
  ) {
    return null;
  }
  const updatedAt = value['updatedAt'];
  if (!isNonNegativeInteger(updatedAt)) return null;
  return Object.freeze({
    groupKey,
    receiver,
    groupLabels,
    alerts: Object.freeze(alerts),
    active: Object.freeze(active),
    lastSentAt,
    nextDispatchAt,
    repeatIntervalMs,
    updatedAt,
  });
}

function decodeEntry(
  value: unknown,
  schema: number,
): WorkbenchOverviewAlertDeliveryEntry | null {
  if (!isPlainObject(value)) return null;
  const allowedKeys =
    schema === WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA
      ? ENTRY_KEYS_V3
      : schema === WORKBENCH_OVERVIEW_ALERT_OUTBOX_LEGACY_SCHEMA_V2
        ? ENTRY_KEYS_V2
        : ENTRY_KEYS_V1;
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) return null;
  }
  const deliveryId = value['deliveryId'];
  if (typeof deliveryId !== 'string' || !DELIVERY_ID_PATTERN.test(deliveryId)) return null;
  const rawEvent = value['event'];
  if (!(WORKBENCH_OVERVIEW_ALERT_DELIVERY_EVENTS as readonly unknown[]).includes(rawEvent)) {
    return null;
  }
  const state = value['state'];
  if (!(WORKBENCH_OVERVIEW_ALERT_DELIVERY_STATES as readonly unknown[]).includes(state)) {
    return null;
  }
  const maxAttempts = value['maxAttempts'];
  if (
    typeof maxAttempts !== 'number' ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS
  ) {
    return null;
  }
  const attempts = value['attempts'];
  if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > maxAttempts) {
    return null;
  }
  const body = value['body'];
  if (
    typeof body !== 'string' ||
    body.length === 0 ||
    body.length > MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH
  ) {
    return null;
  }
  const createdAt = value['createdAt'];
  if (!isNonNegativeInteger(createdAt)) return null;
  const nextAttemptAt = value['nextAttemptAt'];
  if (!nullableBoundedInteger(nextAttemptAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  const lastAttemptAt = value['lastAttemptAt'];
  if (!nullableBoundedInteger(lastAttemptAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  const lastStatus = value['lastStatus'];
  if (!nullableBoundedInteger(lastStatus, 100, 599)) return null;
  const lastError = value['lastError'];
  if (
    lastError !== null &&
    (typeof lastError !== 'string' || lastError.length > MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH)
  ) {
    return null;
  }
  const deliveredAt = value['deliveredAt'];
  if (!nullableBoundedInteger(deliveredAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  let receiver: string;
  let suppressedBy: WorkbenchOverviewAlertSuppressionReason | null;
  let ruleId: string | null;
  let event: WorkbenchOverviewAlertDeliveryEvent;
  let groupKey: string | null;
  let alertCount: number;
  if (schema === WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA) {
    const rawReceiver = value['receiver'];
    if (!isWorkbenchOverviewAlertReceiverName(rawReceiver)) return null;
    receiver = rawReceiver;
    const rawSuppressedBy = value['suppressedBy'];
    if (
      rawSuppressedBy !== null &&
      !(WORKBENCH_OVERVIEW_ALERT_SUPPRESSION_REASONS as readonly unknown[]).includes(rawSuppressedBy)
    ) {
      return null;
    }
    suppressedBy = rawSuppressedBy as WorkbenchOverviewAlertSuppressionReason | null;
    const rawGroupKey = value['groupKey'];
    const rawAlertCount = value['alertCount'];
    if (rawGroupKey === null) {
      if (!isWorkbenchOverviewAlertId(value['ruleId'])) return null;
      ruleId = value['ruleId'];
      if (
        !(WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS as readonly unknown[]).includes(rawEvent)
      ) {
        return null;
      }
      event = rawEvent as WorkbenchOverviewAlertNotificationEvent;
      if (rawAlertCount !== 1) return null;
      alertCount = 1;
      groupKey = null;
    } else {
      if (
        typeof rawGroupKey !== 'string' ||
        rawGroupKey.length === 0 ||
        rawGroupKey.length > MAX_GROUP_KEY_LENGTH ||
        !isControlFreeString(rawGroupKey)
      ) {
        return null;
      }
      if (value['ruleId'] !== null) return null;
      ruleId = null;
      event = rawEvent as WorkbenchOverviewAlertDeliveryEvent;
      if (
        typeof rawAlertCount !== 'number' ||
        !Number.isSafeInteger(rawAlertCount) ||
        rawAlertCount < 1 ||
        rawAlertCount > MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS
      ) {
        return null;
      }
      alertCount = rawAlertCount;
      groupKey = rawGroupKey;
    }
  } else {
    if (
      !isWorkbenchOverviewAlertId(value['ruleId']) ||
      !(WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS as readonly unknown[]).includes(rawEvent)
    ) {
      return null;
    }
    ruleId = value['ruleId'];
    event = rawEvent as WorkbenchOverviewAlertNotificationEvent;
    groupKey = null;
    alertCount = 1;
    if (schema === WORKBENCH_OVERVIEW_ALERT_OUTBOX_LEGACY_SCHEMA_V2) {
      const rawReceiver = value['receiver'];
      if (!isWorkbenchOverviewAlertReceiverName(rawReceiver)) return null;
      receiver = rawReceiver;
      const rawSuppressedBy = value['suppressedBy'];
      if (
        rawSuppressedBy !== null &&
        !(WORKBENCH_OVERVIEW_ALERT_SUPPRESSION_REASONS as readonly unknown[]).includes(rawSuppressedBy)
      ) {
        return null;
      }
      suppressedBy = rawSuppressedBy as WorkbenchOverviewAlertSuppressionReason | null;
    } else {
      receiver = DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER;
      suppressedBy = state === 'suppressed' ? 'silence' : null;
    }
  }
  if (state === 'pending') {
    if (attempts >= maxAttempts || nextAttemptAt === null || deliveredAt !== null || suppressedBy !== null) {
      return null;
    }
  } else if (state === 'delivered') {
    if (attempts < 1 || nextAttemptAt !== null || deliveredAt === null || suppressedBy !== null) {
      return null;
    }
  } else if (state === 'dead') {
    if (
      attempts !== maxAttempts ||
      nextAttemptAt !== null ||
      deliveredAt !== null ||
      suppressedBy !== null
    ) {
      return null;
    }
  } else if (attempts !== 0 || nextAttemptAt !== null || deliveredAt !== null || suppressedBy === null) {
    return null;
  }
  return Object.freeze({
    deliveryId,
    ruleId,
    event,
    state: state as WorkbenchOverviewAlertDeliveryState,
    attempts,
    maxAttempts,
    body,
    createdAt,
    nextAttemptAt,
    lastAttemptAt,
    lastStatus,
    lastError,
    deliveredAt,
    receiver,
    suppressedBy,
    groupKey,
    alertCount,
  });
}

interface DecodedOutboxDocument {
  readonly sequence: number;
  readonly entries: readonly WorkbenchOverviewAlertDeliveryEntry[];
  readonly groups: readonly WorkbenchOverviewAlertGroup[];
}

function decodeDocument(value: unknown): DecodedOutboxDocument | null {
  if (!isPlainObject(value)) return null;
  const schema = value['schema'];
  if (
    schema !== WORKBENCH_OVERVIEW_ALERT_OUTBOX_LEGACY_SCHEMA &&
    schema !== WORKBENCH_OVERVIEW_ALERT_OUTBOX_LEGACY_SCHEMA_V2 &&
    schema !== WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA
  ) {
    return null;
  }
  const allowedKeys =
    schema === WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA ? DOCUMENT_KEYS_V3 : DOCUMENT_KEYS;
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) return null;
  }
  const sequence = value['sequence'];
  if (!isNonNegativeInteger(sequence)) return null;
  const rawEntries = value['entries'];
  if (!Array.isArray(rawEntries)) return null;
  if (rawEntries.length > MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES) return null;
  const entries: WorkbenchOverviewAlertDeliveryEntry[] = [];
  let previous = 0;
  for (const raw of rawEntries) {
    const entry = decodeEntry(raw, schema);
    if (entry === null) return null;
    const numericId = Number(entry.deliveryId.slice(1));
    if (numericId <= previous || numericId > sequence) return null;
    previous = numericId;
    entries.push(entry);
  }
  const groups: WorkbenchOverviewAlertGroup[] = [];
  if (schema === WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA) {
    const rawGroups = value['groups'];
    if (!Array.isArray(rawGroups) || rawGroups.length > MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS) {
      return null;
    }
    const groupKeys = new Set<string>();
    for (const raw of rawGroups) {
      const group = decodeGroup(raw);
      if (group === null) return null;
      if (groupKeys.has(group.groupKey)) return null;
      groupKeys.add(group.groupKey);
      groups.push(group);
    }
  }
  return { sequence, entries: Object.freeze(entries), groups: Object.freeze(groups) };
}

interface DeliveryOutcome {
  readonly ok: boolean;
  readonly status: number | null;
  readonly error: string | null;
}

function deliveryFailureMessage(cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.length === 0 ? fallback : message;
}

function singleDeliveryBody(
  deliveryId: string,
  notification: WorkbenchOverviewAlertNotification,
  receiver: WorkbenchOverviewAlertReceiver,
): string {
  if (receiver.format === 'pagerduty') {
    return formatWorkbenchOverviewAlertPagerDutyNotification(notification, receiver.token!);
  }
  if (receiver.format === 'opsgenie') {
    return formatWorkbenchOverviewAlertOpsgenieNotification(notification);
  }
  if (receiver.format === 'slack') {
    return JSON.stringify({ text: formatWorkbenchOverviewAlertSlackNotification(notification) });
  }
  if (receiver.format === 'email') {
    return JSON.stringify(
      formatWorkbenchOverviewAlertEmailNotification(notification, receiver.email!.subjectPrefix),
    );
  }
  return JSON.stringify({ deliveryId, ...notification });
}

function batchDeliveryBody(
  deliveryId: string,
  batch: WorkbenchOverviewAlertGroupBatch,
  receiver: WorkbenchOverviewAlertReceiver,
): string {
  if (receiver.format === 'pagerduty') {
    return formatWorkbenchOverviewAlertPagerDutyBatch(batch, receiver.token!);
  }
  if (receiver.format === 'opsgenie') {
    return formatWorkbenchOverviewAlertOpsgenieBatch(batch);
  }
  if (receiver.format === 'slack') {
    return JSON.stringify({ text: formatWorkbenchOverviewAlertSlackBatch(batch) });
  }
  if (receiver.format === 'email') {
    return JSON.stringify(
      formatWorkbenchOverviewAlertEmailBatch(batch, receiver.email!.subjectPrefix),
    );
  }
  return JSON.stringify({ deliveryId, ...batch });
}

/** Durable, bounded outbox that delivers alert notifications over HTTP. */
export class WorkbenchOverviewAlertOutbox {
  #receivers: ReadonlyMap<string, WorkbenchOverviewAlertReceiver>;
  #secretRotations: ReadonlyMap<string, WorkbenchOverviewAlertSecretRotation>;
  readonly #filePath: string | null;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #entries: WorkbenchOverviewAlertDeliveryEntry[] = [];
  #groups: WorkbenchOverviewAlertGroup[] = [];
  #sequence = 0;
  #chain: Promise<void> = Promise.resolve();

  constructor(options: WorkbenchOverviewAlertOutboxOptions) {
    this.#receivers = new Map(
      options.endpoint.receivers.map((receiver) => [receiver.name, receiver]),
    );
    this.#secretRotations = new Map(
      (options.secretRotations ?? []).map((rotation) => [rotation.receiver, rotation]),
    );
    this.#filePath = options.filePath ?? null;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? (() => Date.now());
    this.#restore();
  }

  #restore(): void {
    if (this.#filePath === null) return;
    let text: string;
    try {
      text = readFileSync(this.#filePath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const document = decodeDocument(parsed);
    if (document === null) return;
    this.#sequence = document.sequence;
    this.#entries = [...document.entries];
    this.#groups = [...document.groups];
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA,
      sequence: this.#sequence,
      entries: this.#entries,
      groups: this.#groups,
    })}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
    }
  }

  #pushEntry(entry: WorkbenchOverviewAlertDeliveryEntry): void {
    while (this.#entries.length >= MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES) {
      const index = this.#entries.findIndex((candidate) => candidate.state !== 'pending');
      this.#entries.splice(index === -1 ? 0 : index, 1);
    }
    this.#entries.push(entry);
  }

  #createSingleEntry(
    notification: WorkbenchOverviewAlertNotification,
    receiverName: string,
    receiver: WorkbenchOverviewAlertReceiver,
    at: number,
    suppressedBy: WorkbenchOverviewAlertSuppressionReason | null,
  ): WorkbenchOverviewAlertDeliveryEntry {
    this.#sequence += 1;
    const deliveryId = `d${this.#sequence}`;
    const body = singleDeliveryBody(deliveryId, notification, receiver);
    return Object.freeze({
      deliveryId,
      ruleId: notification.ruleId,
      event: notification.event,
      state: suppressedBy === null ? 'pending' : 'suppressed',
      attempts: 0,
      maxAttempts: receiver.maxAttempts,
      body,
      createdAt: at,
      nextAttemptAt: suppressedBy === null ? at : null,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
      receiver: receiverName,
      suppressedBy,
      groupKey: null,
      alertCount: 1,
    });
  }

  #createBatchEntry(
    group: WorkbenchOverviewAlertGroup,
    alerts: readonly WorkbenchOverviewAlertNotification[],
    at: number,
    receiver: WorkbenchOverviewAlertReceiver,
  ): WorkbenchOverviewAlertDeliveryEntry {
    this.#sequence += 1;
    const deliveryId = `d${this.#sequence}`;
    const batch = buildWorkbenchOverviewAlertGroupBatch(
      group.groupKey,
      group.receiver,
      group.groupLabels,
      alerts,
      at,
    );
    const body = batchDeliveryBody(deliveryId, batch, receiver);
    return Object.freeze({
      deliveryId,
      ruleId: null,
      event: batch.event,
      state: 'pending',
      attempts: 0,
      maxAttempts: receiver.maxAttempts,
      body,
      createdAt: at,
      nextAttemptAt: at,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
      receiver: group.receiver,
      suppressedBy: null,
      groupKey: group.groupKey,
      alertCount: alerts.length,
    });
  }

  #updateActive(
    active: readonly WorkbenchOverviewAlertNotification[],
    notifications: readonly WorkbenchOverviewAlertNotification[],
  ): readonly WorkbenchOverviewAlertNotification[] {
    const next = [...active];
    for (const notification of notifications) {
      const index = next.findIndex((candidate) => candidate.ruleId === notification.ruleId);
      if (notification.firing) {
        if (index === -1) next.push(notification);
        else next[index] = notification;
      } else if (index !== -1) {
        next.splice(index, 1);
      }
    }
    return Object.freeze(next);
  }

  #storeGroup(index: number, group: WorkbenchOverviewAlertGroup): void {
    if (index === -1) this.#groups.push(group);
    else this.#groups[index] = group;
  }

  #evictOldestGroup(): void {
    if (this.#groups.length < MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS) return;
    let oldest = 0;
    for (let cursor = 1; cursor < this.#groups.length; cursor += 1) {
      if (this.#groups[cursor]!.updatedAt < this.#groups[oldest]!.updatedAt) oldest = cursor;
    }
    this.#groups.splice(oldest, 1);
  }

  /**
   * Append one notification delivery for `receiver` (the `default` receiver
   * when omitted). `silenced: true` records a `suppressed` entry reason
   * `silence`; otherwise `inhibited: true` records reason `inhibition`; both
   * prefer `silence`. Suppressed entries never schedule an attempt. When the
   * entry cap is reached the oldest non-pending entry is evicted first (or the
   * oldest entry when every entry is pending). An unknown receiver name is
   * rejected with 422 `E_VIEW_BAD_INPUT`.
   */
  enqueue(
    notification: WorkbenchOverviewAlertNotification,
    options: {
      readonly receiver?: string;
      readonly silenced?: boolean;
      readonly inhibited?: boolean;
    } = {},
  ): WorkbenchOverviewAlertDeliveryEntry {
    const receiverName = options.receiver ?? DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER;
    const receiver = this.#receivers.get(receiverName);
    if (receiver === undefined) {
      throw new NovaError('E_VIEW_BAD_INPUT', `alert receiver ${receiverName} is not configured`);
    }
    const createdAt = this.#now();
    const silenced = options.silenced === true;
    const inhibited = options.inhibited === true;
    const suppressedBy: WorkbenchOverviewAlertSuppressionReason | null = silenced
      ? 'silence'
      : inhibited
        ? 'inhibition'
        : null;
    const entry = this.#createSingleEntry(
      notification,
      receiverName,
      receiver,
      createdAt,
      suppressedBy,
    );
    this.#pushEntry(entry);
    this.#save();
    return entry;
  }

  /**
   * Record one alert transition for a grouped target. The alert joins the
   * group identified by `target.receiver` and the selected label values, or
   * creates the group (evicting the least recently updated group once
   * {@link MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS} groups exist). A newly created
   * group dispatches after `groupWaitMs`; later alerts into a previously sent
   * group dispatch no sooner than `groupIntervalMs` after the last send.
   * Suppressed transitions are recorded as suppressed single deliveries, still
   * update the group's active firing alerts and seed the repeat clock of a
   * group that has never sent. When the alert buffer reaches
   * {@link MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS} buffered alerts they are
   * dispatched immediately as a pending batch. Requires a configured receiver
   * and a non-empty `groupBy`; otherwise rejects with 422 `E_VIEW_BAD_INPUT`.
   */
  recordGrouped(
    notification: WorkbenchOverviewAlertNotification,
    target: WorkbenchOverviewAlertDeliveryTarget,
    options: {
      readonly at?: number;
      readonly silenced?: boolean;
      readonly inhibited?: boolean;
    } = {},
  ): WorkbenchOverviewAlertGroupedOutcome {
    const receiver = this.#receivers.get(target.receiver);
    if (receiver === undefined) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `alert receiver ${target.receiver} is not configured`,
      );
    }
    if (target.groupBy.length === 0) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        'grouped alert delivery requires at least one group label',
      );
    }
    const at = options.at ?? this.#now();
    const labels = workbenchOverviewAlertLabels(notification);
    const groupLabels = workbenchOverviewAlertGroupLabels(target.groupBy, labels);
    const groupKey = workbenchOverviewAlertGroupKey(target.receiver, groupLabels);
    const repeatIntervalMs = target.repeatIntervalMs ?? receiver.repeatIntervalMs;
    let index = this.#groups.findIndex((group) => group.groupKey === groupKey);
    let existing = index === -1 ? undefined : this.#groups[index]!;
    if (existing === undefined) {
      this.#evictOldestGroup();
      existing = Object.freeze({
        groupKey,
        receiver: target.receiver,
        groupLabels,
        alerts: Object.freeze([]),
        active: Object.freeze([]),
        lastSentAt: null,
        nextDispatchAt: null,
        repeatIntervalMs,
        updatedAt: at,
      });
      index = -1;
    }
    const silenced = options.silenced === true;
    const inhibited = options.inhibited === true;
    const suppressedBy: WorkbenchOverviewAlertSuppressionReason | null = silenced
      ? 'silence'
      : inhibited
        ? 'inhibition'
        : null;
    if (suppressedBy !== null) {
      const entry = this.#createSingleEntry(
        notification,
        target.receiver,
        receiver,
        at,
        suppressedBy,
      );
      this.#pushEntry(entry);
      const active = this.#updateActive(existing.active, [notification]);
      const lastSentAt =
        existing.lastSentAt === null && notification.firing ? at : existing.lastSentAt;
      const group = Object.freeze({
        ...existing,
        active,
        lastSentAt,
        repeatIntervalMs,
        updatedAt: at,
      });
      this.#storeGroup(index, group);
      this.#save();
      return Object.freeze({ group, entry });
    }
    let alerts = [...existing.alerts];
    let active = existing.active;
    let lastSentAt = existing.lastSentAt;
    let nextDispatchAt = existing.nextDispatchAt;
    let entry: WorkbenchOverviewAlertDeliveryEntry | null = null;
    if (alerts.length >= MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS) {
      entry = this.#createBatchEntry(existing, alerts, at, receiver);
      this.#pushEntry(entry);
      active = this.#updateActive(active, alerts);
      alerts = [];
      lastSentAt = at;
      nextDispatchAt = null;
    }
    if (alerts.length === 0) {
      nextDispatchAt =
        lastSentAt === null ? at + target.groupWaitMs : Math.max(at, lastSentAt + target.groupIntervalMs);
    }
    alerts.push(notification);
    const group = Object.freeze({
      ...existing,
      alerts: Object.freeze(alerts),
      active,
      nextDispatchAt,
      lastSentAt,
      repeatIntervalMs,
      updatedAt: at,
    });
    this.#storeGroup(index, group);
    this.#save();
    return Object.freeze({ group, entry });
  }

  /** Frozen entries in insertion order, optionally filtered by state. */
  list(
    state: WorkbenchOverviewAlertOutboxListState = 'all',
  ): readonly WorkbenchOverviewAlertDeliveryEntry[] {
    return Object.freeze(
      state === 'all'
        ? [...this.#entries]
        : this.#entries.filter((entry) => entry.state === state),
    );
  }

  /** Frozen buffered alert groups in creation order. */
  listGroups(): readonly WorkbenchOverviewAlertGroup[] {
    return Object.freeze([...this.#groups]);
  }

  /**
   * Replace the receiver set used by subsequent enqueues, group dispatches
   * and delivery attempts. Pending entries whose receiver was removed stay in
   * the ledger and fail delivery until replayed after the receiver returns.
   */
  updateReceivers(receivers: readonly WorkbenchOverviewAlertReceiver[]): void {
    this.#receivers = new Map(receivers.map((receiver) => [receiver.name, receiver]));
  }

  /**
   * Replace the previous signing secrets kept for rotated receivers. A
   * rotation whose `expiresAt` is not after the outbox clock stops signing
   * deliveries with the previous secret.
   */
  updateSecretRotations(rotations: readonly WorkbenchOverviewAlertSecretRotation[]): void {
    this.#secretRotations = new Map(
      rotations.map((rotation) => [rotation.receiver, rotation]),
    );
  }

  /** Delivery counts per state. */
  counts(): WorkbenchOverviewAlertOutboxCounts {
    let pending = 0;
    let delivered = 0;
    let dead = 0;
    let suppressed = 0;
    for (const entry of this.#entries) {
      if (entry.state === 'pending') pending += 1;
      else if (entry.state === 'delivered') delivered += 1;
      else if (entry.state === 'dead') dead += 1;
      else suppressed += 1;
    }
    return Object.freeze({ pending, delivered, dead, suppressed });
  }

  /**
   * Creation time of the most recent firing entry recorded for `ruleId` and
   * `receiver`, or `null` when none is retained in the bounded ledger. Repeat
   * intervals use this clock regardless of the entry's delivery state.
   */
  lastFiringNotificationAt(ruleId: string, receiver: string): number | null {
    for (let index = this.#entries.length - 1; index >= 0; index -= 1) {
      const entry = this.#entries[index]!;
      if (
        entry.ruleId === ruleId &&
        entry.receiver === receiver &&
        entry.event === 'firing'
      ) {
        return entry.createdAt;
      }
    }
    return null;
  }

  /**
   * Dispatch every group whose buffer or repeat is due, then attempt every
   * pending entry whose `nextAttemptAt` has passed. Calls are serialized so
   * overlapping flushes never deliver the same entry twice.
   */
  flush(options: WorkbenchOverviewAlertFlushOptions = {}): Promise<void> {
    const run = this.#chain.then(() => this.#flushDue(options));
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #dispatchDueGroups(now: number, options: WorkbenchOverviewAlertFlushOptions): void {
    let changed = false;
    for (let index = 0; index < this.#groups.length; index += 1) {
      const group = this.#groups[index]!;
      const receiver = this.#receivers.get(group.receiver);
      if (receiver === undefined) continue;
      if (
        group.alerts.length > 0 &&
        group.nextDispatchAt !== null &&
        group.nextDispatchAt <= now
      ) {
        const entry = this.#createBatchEntry(group, group.alerts, now, receiver);
        this.#pushEntry(entry);
        const active = this.#updateActive(group.active, group.alerts);
        this.#groups[index] = Object.freeze({
          ...group,
          alerts: Object.freeze([]),
          active,
          lastSentAt: now,
          nextDispatchAt: null,
          updatedAt: now,
        });
        changed = true;
        continue;
      }
      if (
        group.alerts.length === 0 &&
        group.active.length > 0 &&
        group.lastSentAt !== null &&
        group.repeatIntervalMs > 0 &&
        group.lastSentAt + group.repeatIntervalMs <= now
      ) {
        const suppress = options.suppressGroupRepeat;
        const deliverable: WorkbenchOverviewAlertNotification[] = [];
        for (const alert of group.active) {
          const reason = suppress === undefined ? null : suppress(alert);
          if (reason === null) {
            deliverable.push(Object.freeze({ ...alert, event: 'firing', firing: true, at: now }));
          }
        }
        if (deliverable.length > 0) {
          const entry = this.#createBatchEntry(group, deliverable, now, receiver);
          this.#pushEntry(entry);
        }
        this.#groups[index] = Object.freeze({
          ...group,
          lastSentAt: now,
          updatedAt: now,
        });
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  async #flushDue(options: WorkbenchOverviewAlertFlushOptions): Promise<void> {
    const now = this.#now();
    this.#dispatchDueGroups(now, options);
    const due = this.#entries.filter(
      (entry) =>
        entry.state === 'pending' &&
        entry.nextAttemptAt !== null &&
        entry.nextAttemptAt <= now,
    );
    for (const entry of due) {
      const attemptAt = this.#now();
      const attempts = entry.attempts + 1;
      const outcome = await this.#deliver(entry);
      const index = this.#entries.findIndex(
        (candidate) => candidate.deliveryId === entry.deliveryId,
      );
      if (index === -1) continue;
      let updated: WorkbenchOverviewAlertDeliveryEntry;
      if (outcome.ok) {
        updated = Object.freeze({
          ...entry,
          state: 'delivered',
          attempts,
          lastAttemptAt: attemptAt,
          lastStatus: outcome.status,
          lastError: null,
          nextAttemptAt: null,
          deliveredAt: attemptAt,
        });
      } else if (attempts >= entry.maxAttempts) {
        updated = Object.freeze({
          ...entry,
          state: 'dead',
          attempts,
          lastAttemptAt: attemptAt,
          lastStatus: outcome.status,
          lastError: outcome.error,
          nextAttemptAt: null,
          deliveredAt: null,
        });
      } else {
        const receiver = this.#receivers.get(entry.receiver);
        const delay = workbenchOverviewAlertRetryDelayMs({
          attempts,
          baseDelayMs:
            receiver === undefined
              ? DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS
              : receiver.baseDelayMs,
          maxDelayMs: MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_RETRY_DELAY_MS,
          jitterMs:
            receiver === undefined
              ? DEFAULT_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS
              : receiver.retryJitterMs,
          key: `${entry.deliveryId}:${attempts}`,
        });
        updated = Object.freeze({
          ...entry,
          state: 'pending',
          attempts,
          lastAttemptAt: attemptAt,
          lastStatus: outcome.status,
          lastError: outcome.error,
          nextAttemptAt: attemptAt + delay,
          deliveredAt: null,
        });
      }
      this.#entries[index] = updated;
      this.#save();
    }
  }

  async #deliverEmail(
    receiver: WorkbenchOverviewAlertReceiver,
    entry: WorkbenchOverviewAlertDeliveryEntry,
  ): Promise<DeliveryOutcome> {
    const email = receiver.email!;
    let message: { readonly subject?: unknown; readonly text?: unknown };
    try {
      message = JSON.parse(entry.body) as { readonly subject?: unknown; readonly text?: unknown };
    } catch {
      return { ok: false, status: null, error: 'email delivery body is malformed' };
    }
    if (typeof message.subject !== 'string' || typeof message.text !== 'string') {
      return { ok: false, status: null, error: 'email delivery body is malformed' };
    }
    try {
      await sendSmtpMessage(
        {
          host: email.host,
          port: email.port,
          from: email.from,
          to: email.to,
          security: email.security,
          timeoutMs: receiver.timeoutMs,
          heloDomain: email.heloDomain,
          ...(email.username === null
            ? {}
            : { username: email.username, password: email.password! }),
          ...(email.ca === null ? {} : { ca: email.ca }),
        },
        { subject: message.subject, text: message.text },
      );
      return { ok: true, status: 250, error: null };
    } catch (cause) {
      const error = deliveryFailureMessage(cause, 'email delivery failed');
      return {
        ok: false,
        status: null,
        error: error.slice(0, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH),
      };
    }
  }

  async #deliver(entry: WorkbenchOverviewAlertDeliveryEntry): Promise<DeliveryOutcome> {
    const receiver = this.#receivers.get(entry.receiver);
    if (receiver === undefined) {
      return {
        ok: false,
        status: null,
        error: `receiver ${entry.receiver} is not configured`,
      };
    }
    if (receiver.format === 'email') {
      return this.#deliverEmail(receiver, entry);
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER]: entry.deliveryId,
      [WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER]: entry.event,
    };
    if (receiver.token !== null && receiver.format !== 'pagerduty') {
      headers['authorization'] =
        receiver.format === 'opsgenie'
          ? `GenieKey ${receiver.token}`
          : `Bearer ${receiver.token}`;
    }
    if (receiver.secret !== null) {
      headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER] =
        `sha256=${createHmac('sha256', receiver.secret).update(entry.body).digest('hex')}`;
      const rotation = this.#secretRotations.get(receiver.name);
      if (rotation !== undefined && rotation.expiresAt > this.#now()) {
        headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_PREVIOUS_HEADER] =
          `sha256=${createHmac('sha256', rotation.previousSecret).update(entry.body).digest('hex')}`;
      }
    }
    const url =
      receiver.format === 'opsgenie' && entry.event === 'resolved'
        ? workbenchOverviewAlertOpsgenieDeliveryUrl(
            receiver.url!,
            entry.ruleId !== null
              ? workbenchOverviewAlertOpsgenieRuleAlias(entry.ruleId)
              : workbenchOverviewAlertOpsgenieGroupAlias(entry.groupKey!),
            true,
          )
        : receiver.url!;
    try {
      const response = await this.#fetch(url, {
        method: 'POST',
        headers,
        body: entry.body,
        signal: AbortSignal.timeout(receiver.timeoutMs),
      });
      const text = await response.text();
      if (response.ok) {
        return { ok: true, status: response.status, error: null };
      }
      const detail = text.slice(0, 200);
      const error =
        detail.length === 0
          ? `webhook responded ${response.status}`
          : `webhook responded ${response.status}: ${detail}`;
      return { ok: false, status: response.status, error: error.slice(0, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH) };
    } catch (cause) {
      const error = deliveryFailureMessage(cause, 'webhook delivery failed');
      return { ok: false, status: null, error: error.slice(0, MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ERROR_LENGTH) };
    }
  }

  /**
   * Return a dead delivery to `pending` with a fresh attempt budget and an
   * immediate schedule. Returns `null` when the delivery does not exist and
   * rejects other states with 422 `E_VIEW_BAD_INPUT`.
   */
  replay(deliveryId: string): WorkbenchOverviewAlertDeliveryEntry | null {
    const index = this.#entries.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index === -1) return null;
    const entry = this.#entries[index]!;
    if (entry.state !== 'dead') {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `alert delivery ${deliveryId} is ${entry.state}; only dead deliveries can be replayed`,
      );
    }
    const updated: WorkbenchOverviewAlertDeliveryEntry = Object.freeze({
      ...entry,
      state: 'pending',
      attempts: 0,
      nextAttemptAt: this.#now(),
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
    });
    this.#entries[index] = updated;
    this.#save();
    return updated;
  }
}
