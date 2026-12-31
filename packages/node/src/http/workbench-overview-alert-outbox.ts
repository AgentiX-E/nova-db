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
 * base delay and repeat interval. Entries remember their receiver name so a
 * restored ledger keeps routing after a restart; deliveries whose receiver is
 * no longer configured keep retrying with an explanatory error until they are
 * dead-lettered. Routes, inhibitions and repeat decisions are made by the
 * composition root from the pure routing helpers.
 *
 * The outbox is one atomically replaced schema 2 document (`0600`) under
 * `dataDir`, guarded by an insertion sequence and bounded entry cap. Schema 1
 * documents (single webhook, no receiver or suppression reason) still load and
 * are rewritten as schema 2 on the next save. A malformed or unreadable
 * document loads as an empty outbox instead of failing startup. Bodies are
 * rendered once and replayed verbatim so a receiver can deduplicate on the
 * `x-nova-alert-delivery` header, and an optional receiver secret signs the
 * exact body with HMAC-SHA256. Tokens and secrets never appear in entries,
 * errors or logs.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER,
  MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS,
  MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
  MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_ROUTE_DEPTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES,
  WORKBENCH_OVERVIEW_ALERT_INHIBITION_EQUAL_LABELS,
  WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS,
  WORKBENCH_OVERVIEW_ALERT_SEVERITIES,
  isWorkbenchOverviewAlertId,
  isWorkbenchOverviewAlertInhibitionEqualLabel,
  isWorkbenchOverviewAlertMatcher,
  isWorkbenchOverviewAlertReceiverName,
  type WorkbenchOverviewAlertInhibition,
  type WorkbenchOverviewAlertInhibitionEqualLabel,
  type WorkbenchOverviewAlertMatcher,
  type WorkbenchOverviewAlertNotification,
  type WorkbenchOverviewAlertNotificationEvent,
  type WorkbenchOverviewAlertRoute,
  type WorkbenchOverviewAlertSeverity,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';

/** Metadata file written under the data directory. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE = 'workbench-overview-alert-outbox.json';

/** Schema version written to the outbox document. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA = 2;

/** Earlier schema accepted on load and rewritten as the current schema. */
export const WORKBENCH_OVERVIEW_ALERT_OUTBOX_LEGACY_SCHEMA = 1;

/** Upper bound on delivery entries kept in one outbox. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES = 128;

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

/** Largest stored body accepted when loading a document. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_BODY_LENGTH = 4_096;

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
const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'sequence', 'entries']);
const NOTIFY_KEYS: ReadonlySet<string> = new Set([
  'url',
  'token',
  'secret',
  'timeoutMs',
  'maxAttempts',
  'baseDelayMs',
]);
const NOTIFY_GROUP_KEYS: ReadonlySet<string> = new Set(['receivers', 'routes', 'inhibitions']);
const RECEIVER_KEYS: ReadonlySet<string> = new Set([
  'name',
  'url',
  'token',
  'secret',
  'timeoutMs',
  'maxAttempts',
  'baseDelayMs',
  'repeatIntervalMs',
]);
const ROUTE_KEYS: ReadonlySet<string> = new Set([
  'receiver',
  'ruleId',
  'severity',
  'matchers',
  'continue',
  'children',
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
}

/** Receiver entry accepted in the grouped configuration. */
export interface WorkbenchOverviewAlertReceiverOptions {
  readonly name: string;
  readonly url: string;
  readonly token?: string;
  readonly secret?: string;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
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

/** Grouped receiver, route and inhibition configuration. */
export interface WorkbenchOverviewAlertNotifyOptions {
  readonly receivers: readonly WorkbenchOverviewAlertReceiverOptions[];
  readonly routes?: readonly WorkbenchOverviewAlertRouteOptions[];
  readonly inhibitions?: readonly WorkbenchOverviewAlertInhibitionOptions[];
}

/** Configuration shape accepted by the `overviewAlertNotify` server option. */
export type WorkbenchOverviewAlertNotifyInput =
  | WorkbenchOverviewAlertWebhookOptions
  | WorkbenchOverviewAlertNotifyOptions;

/** Validated, frozen receiver configuration. */
export interface WorkbenchOverviewAlertReceiver {
  readonly name: string;
  readonly url: string;
  readonly token: string | null;
  readonly secret: string | null;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly repeatIntervalMs: number;
}

/** Validated, frozen notification configuration. */
export interface ResolvedWorkbenchOverviewAlertNotifyOptions {
  readonly receivers: readonly WorkbenchOverviewAlertReceiver[];
  readonly routes: readonly WorkbenchOverviewAlertRoute[];
  readonly inhibitions: readonly WorkbenchOverviewAlertInhibition[];
}

/** Persisted outbox delivery entry. */
export interface WorkbenchOverviewAlertDeliveryEntry {
  readonly deliveryId: string;
  readonly ruleId: string;
  readonly event: WorkbenchOverviewAlertNotificationEvent;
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

function parseReceiver(value: unknown, index: number): WorkbenchOverviewAlertReceiver {
  const base = `overviewAlertNotify.receivers[${index}]`;
  if (!isPlainObject(value)) {
    throw new ConfigError(base, 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!RECEIVER_KEYS.has(key)) {
      throw new ConfigError(base, `option ${key} is not supported`);
    }
  }
  const name = value['name'];
  if (!isWorkbenchOverviewAlertReceiverName(name)) {
    throw new ConfigError(
      `${base}.name`,
      `must be a lowercase name of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH} characters`,
    );
  }
  return Object.freeze({
    name,
    url: parseNotifyUrl(value['url'], `${base}.url`),
    token: parseCredential(value['token'], `${base}.token`),
    secret: parseCredential(value['secret'], `${base}.secret`),
    timeoutMs: parseBoundedInteger(
      value['timeoutMs'],
      `${base}.timeoutMs`,
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
      MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
    ),
    maxAttempts: parseBoundedInteger(
      value['maxAttempts'],
      `${base}.maxAttempts`,
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
      1,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
    ),
    baseDelayMs: parseBoundedInteger(
      value['baseDelayMs'],
      `${base}.baseDelayMs`,
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
      MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
    ),
    repeatIntervalMs: parseBoundedInteger(
      value['repeatIntervalMs'],
      `${base}.repeatIntervalMs`,
      0,
      0,
      MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS,
    ),
  });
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
  return `${route.receiver ?? ''}\u0000${route.ruleId ?? ''}\u0000${route.severity ?? ''}\u0000${matcherKey}\u0000${route.continue ? '1' : '0'}\u0000[${childKey}]`;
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
  return Object.freeze({
    receiver,
    ruleId: ruleIdRaw as string | null,
    severity: severityRaw as WorkbenchOverviewAlertSeverity | null,
    matchers,
    continue: continueRaw === true,
    children: Object.freeze(children),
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
  const receiver = Object.freeze({
    name: DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER,
    url: parseNotifyUrl(value['url'], 'overviewAlertNotify.url'),
    token: parseCredential(value['token'], 'overviewAlertNotify.token'),
    secret: parseCredential(value['secret'], 'overviewAlertNotify.secret'),
    timeoutMs: parseBoundedInteger(
      value['timeoutMs'],
      'overviewAlertNotify.timeoutMs',
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
      MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_TIMEOUT_MS,
    ),
    maxAttempts: parseBoundedInteger(
      value['maxAttempts'],
      'overviewAlertNotify.maxAttempts',
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
      1,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_MAX_ATTEMPTS,
    ),
    baseDelayMs: parseBoundedInteger(
      value['baseDelayMs'],
      'overviewAlertNotify.baseDelayMs',
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
      MIN_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
      MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS,
    ),
    repeatIntervalMs: 0,
  });
  return Object.freeze({
    receivers: Object.freeze([receiver]),
    routes: Object.freeze([]),
    inhibitions: Object.freeze([]),
  });
}

function nullableBoundedInteger(value: unknown, min: number, max: number): value is number | null {
  if (value === null) return true;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function decodeEntry(
  value: unknown,
  schema: number,
): WorkbenchOverviewAlertDeliveryEntry | null {
  if (!isPlainObject(value)) return null;
  const allowedKeys = schema === WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA ? ENTRY_KEYS_V2 : ENTRY_KEYS_V1;
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) return null;
  }
  const deliveryId = value['deliveryId'];
  if (typeof deliveryId !== 'string' || !DELIVERY_ID_PATTERN.test(deliveryId)) return null;
  const ruleId = value['ruleId'];
  if (!isWorkbenchOverviewAlertId(ruleId)) return null;
  const event = value['event'];
  if (!(WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS as readonly unknown[]).includes(event)) {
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
  } else {
    receiver = DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER;
    suppressedBy = state === 'suppressed' ? 'silence' : null;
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
    event: event as WorkbenchOverviewAlertNotificationEvent,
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
  });
}

interface DecodedOutboxDocument {
  readonly sequence: number;
  readonly entries: readonly WorkbenchOverviewAlertDeliveryEntry[];
}

function decodeDocument(value: unknown): DecodedOutboxDocument | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  const schema = value['schema'];
  if (
    schema !== WORKBENCH_OVERVIEW_ALERT_OUTBOX_LEGACY_SCHEMA &&
    schema !== WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA
  ) {
    return null;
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
  return { sequence, entries: Object.freeze(entries) };
}

interface DeliveryOutcome {
  readonly ok: boolean;
  readonly status: number | null;
  readonly error: string | null;
}

/** Durable, bounded outbox that delivers alert notifications over HTTP. */
export class WorkbenchOverviewAlertOutbox {
  readonly #receivers: ReadonlyMap<string, WorkbenchOverviewAlertReceiver>;
  readonly #filePath: string | null;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #entries: WorkbenchOverviewAlertDeliveryEntry[] = [];
  #sequence = 0;
  #chain: Promise<void> = Promise.resolve();

  constructor(options: WorkbenchOverviewAlertOutboxOptions) {
    this.#receivers = new Map(
      options.endpoint.receivers.map((receiver) => [receiver.name, receiver]),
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
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA,
      sequence: this.#sequence,
      entries: this.#entries,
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
    this.#sequence += 1;
    const deliveryId = `d${this.#sequence}`;
    const silenced = options.silenced === true;
    const inhibited = options.inhibited === true;
    const suppressedBy: WorkbenchOverviewAlertSuppressionReason | null = silenced
      ? 'silence'
      : inhibited
        ? 'inhibition'
        : null;
    const entry: WorkbenchOverviewAlertDeliveryEntry = Object.freeze({
      deliveryId,
      ruleId: notification.ruleId,
      event: notification.event,
      state: suppressedBy === null ? 'pending' : 'suppressed',
      attempts: 0,
      maxAttempts: receiver.maxAttempts,
      body: JSON.stringify({ deliveryId, ...notification }),
      createdAt,
      nextAttemptAt: suppressedBy === null ? createdAt : null,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      deliveredAt: null,
      receiver: receiverName,
      suppressedBy,
    });
    while (this.#entries.length >= MAX_WORKBENCH_OVERVIEW_ALERT_OUTBOX_ENTRIES) {
      const index = this.#entries.findIndex((candidate) => candidate.state !== 'pending');
      this.#entries.splice(index === -1 ? 0 : index, 1);
    }
    this.#entries.push(entry);
    this.#save();
    return entry;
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
   * Attempt every pending entry whose `nextAttemptAt` has passed. Calls are
   * serialized so overlapping flushes never deliver the same entry twice.
   */
  flush(): Promise<void> {
    const run = this.#chain.then(() => this.#flushDue());
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #flushDue(): Promise<void> {
    const now = this.#now();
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
        const baseDelayMs =
          receiver === undefined
            ? DEFAULT_WORKBENCH_OVERVIEW_ALERT_NOTIFY_BASE_DELAY_MS
            : receiver.baseDelayMs;
        const delay = Math.min(
          baseDelayMs * 2 ** (attempts - 1),
          MAX_WORKBENCH_OVERVIEW_ALERT_NOTIFY_RETRY_DELAY_MS,
        );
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

  async #deliver(entry: WorkbenchOverviewAlertDeliveryEntry): Promise<DeliveryOutcome> {
    const receiver = this.#receivers.get(entry.receiver);
    if (receiver === undefined) {
      return {
        ok: false,
        status: null,
        error: `receiver ${entry.receiver} is not configured`,
      };
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER]: entry.deliveryId,
      [WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER]: entry.event,
    };
    if (receiver.token !== null) {
      headers['authorization'] = `Bearer ${receiver.token}`;
    }
    if (receiver.secret !== null) {
      headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER] =
        `sha256=${createHmac('sha256', receiver.secret).update(entry.body).digest('hex')}`;
    }
    try {
      const response = await this.#fetch(receiver.url, {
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
      const message = cause instanceof Error ? cause.message : String(cause);
      const error = message.length === 0 ? 'webhook delivery failed' : message;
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
