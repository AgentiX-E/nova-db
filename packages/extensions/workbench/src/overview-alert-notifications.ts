/**
 * Workbench overview alert notifications: silences, event payloads and
 * silence matching.
 *
 * Everything in this module is pure. Alert transitions are turned into
 * outbound webhook payloads, time-boxed silences are validated and frozen,
 * and callers can ask whether a rule firing at an instant is silenced.
 * Silences remember the principal that created them so operators can audit
 * who scheduled a suppression window. Delivery, retries, persistence and
 * HTTP routes live in the node package.
 */
import { NovaError } from './errors.ts';
import {
  matchesWorkbenchOverviewAlertMatchers,
  parseWorkbenchOverviewAlertMatchers,
  type WorkbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertMatcher,
} from './overview-alert-matchers.ts';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_ID_LENGTH,
  isWorkbenchOverviewAlertId,
  type WorkbenchOverviewAlertComparator,
  type WorkbenchOverviewAlertMetric,
  type WorkbenchOverviewAlertRule,
  type WorkbenchOverviewAlertSeverity,
  type WorkbenchOverviewAlertTransition,
} from './overview-alerts.ts';

/** Events an outbound alert notification can announce. */
export const WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS = ['firing', 'resolved'] as const;

/** One recognised alert notification event. */
export type WorkbenchOverviewAlertNotificationEvent =
  (typeof WORKBENCH_OVERVIEW_ALERT_NOTIFICATION_EVENTS)[number];

/** Maximum number of silences kept on one node. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES = 32;

/** Maximum length of a silence identifier. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ID_LENGTH = 64;

/** Maximum length of a silence reason. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_REASON_LENGTH = 200;

/** Longest accepted silence window (30 days). */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_WINDOW_MS = 2_592_000_000;

/** Longest accepted silence creator identifier. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_OWNER_LENGTH = 128;

/** Time-boxed suppression of notifications selected by rule and/or matchers. */
export interface WorkbenchOverviewAlertSilence {
  readonly id: string;
  /** Rule whose notifications are suppressed, or `null` for every rule. */
  readonly ruleId: string | null;
  /** Label matchers that must all match, or an empty list for no constraint. */
  readonly matchers: readonly WorkbenchOverviewAlertMatcher[];
  readonly startsAt: number;
  readonly endsAt: number;
  readonly reason: string;
  readonly createdAt: number;
  /** Principal that created the silence, or `''` for legacy documents. */
  readonly createdBy: string;
}

/** Outbound payload describing one firing or resolved alert event. */
export interface WorkbenchOverviewAlertNotification {
  readonly event: WorkbenchOverviewAlertNotificationEvent;
  readonly ruleId: string;
  readonly metric: WorkbenchOverviewAlertMetric;
  readonly comparator: WorkbenchOverviewAlertComparator;
  readonly threshold: number;
  readonly severity: WorkbenchOverviewAlertSeverity;
  readonly value: number;
  readonly at: number;
  readonly firing: boolean;
}

const SILENCE_INPUT_KEYS: ReadonlySet<string> = new Set([
  'id',
  'ruleId',
  'matchers',
  'startsAt',
  'endsAt',
  'reason',
]);
const SILENCE_UPDATE_KEYS: ReadonlySet<string> = new Set([
  'ruleId',
  'matchers',
  'startsAt',
  'endsAt',
  'reason',
]);
const SILENCE_KEYS: ReadonlySet<string> = new Set([...SILENCE_INPUT_KEYS, 'createdAt', 'createdBy']);
const SILENCE_DOCUMENT_KEYS: ReadonlySet<string> = new Set(['silences']);
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

/**
 * Whether a value is a well-formed silence identifier: the same bounded
 * lowercase identifier shape used by alert rules.
 */
export function isWorkbenchOverviewAlertSilenceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ID_LENGTH &&
    isWorkbenchOverviewAlertId(value)
  );
}

function parseSilenceOwner(value: unknown, label: string): string {
  if (value === undefined) return '';
  if (
    typeof value !== 'string' ||
    value.length > MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_OWNER_LENGTH ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    reject(
      `${label} must be a string of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_OWNER_LENGTH} printable characters`,
    );
  }
  return value;
}

function parseSilenceFields(
  value: Record<string, unknown>,
  label: string,
  createdAt: number,
  createdBy: string,
): WorkbenchOverviewAlertSilence {
  const id = value['id'];
  if (!isWorkbenchOverviewAlertSilenceId(id)) {
    reject(
      `${label}.id must match the alert rule identifier shape with at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ID_LENGTH} characters`,
    );
  }
  const ruleId = value['ruleId'];
  if (ruleId !== null && !isWorkbenchOverviewAlertId(ruleId)) {
    reject(`${label}.ruleId must be null or a valid alert rule identifier`);
  }
  const startsAt = value['startsAt'];
  if (typeof startsAt !== 'number' || !Number.isSafeInteger(startsAt) || startsAt < 0) {
    reject(`${label}.startsAt must be a non-negative integer`);
  }
  const endsAt = value['endsAt'];
  if (typeof endsAt !== 'number' || !Number.isSafeInteger(endsAt) || endsAt <= startsAt) {
    reject(`${label}.endsAt must be an integer greater than startsAt`);
  }
  if (endsAt - startsAt > MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_WINDOW_MS) {
    reject(
      `${label}.endsAt must be at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_WINDOW_MS} ms after startsAt`,
    );
  }
  const reasonRaw = value['reason'] ?? '';
  if (
    typeof reasonRaw !== 'string' ||
    reasonRaw.length > MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_REASON_LENGTH ||
    CONTROL_CHARACTER_PATTERN.test(reasonRaw)
  ) {
    reject(
      `${label}.reason must be a string of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_REASON_LENGTH} printable characters`,
    );
  }
  const matchers = parseWorkbenchOverviewAlertMatchers(
    value['matchers'],
    `${label}.matchers`,
  );
  return Object.freeze({
    id,
    ruleId,
    matchers,
    startsAt,
    endsAt,
    reason: reasonRaw,
    createdAt,
    createdBy,
  });
}

/**
 * Validate an untrusted silence creation body and stamp it with `createdAt`
 * and the creating principal (`createdBy`, defaulting to an empty string).
 * `reason` defaults to an empty string and `matchers` defaults to an empty
 * list; unknown fields, malformed identifiers, invalid or duplicate matchers,
 * inverted or oversized windows, non-printable reasons and non-printable
 * creator identifiers are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewAlertSilence(
  value: unknown,
  createdAt: number,
  createdBy: string = '',
): WorkbenchOverviewAlertSilence {
  if (!isRecord(value)) reject('body must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!SILENCE_INPUT_KEYS.has(key)) reject(`body.${key} is not a supported field`);
  }
  if (value['ruleId'] === undefined) reject('body.ruleId must be null or a valid alert rule identifier');
  return parseSilenceFields(
    value,
    'body',
    createdAt,
    parseSilenceOwner(createdBy, 'createdBy'),
  );
}

/**
 * Validate an untrusted silence update body against an existing silence and
 * return the merged, frozen silence. Only `ruleId`, `matchers`, `startsAt`,
 * `endsAt` and `reason` may be updated, at least one of them is required, and
 * the update body cannot change `id`, `createdAt` or `createdBy` (those keys
 * are rejected as unsupported). Extending a silence is an `endsAt` update and
 * still obeys the longest-window bound. The merged result is re-validated
 * with the same rules as a newly created silence.
 */
export function parseWorkbenchOverviewAlertSilenceUpdate(
  value: unknown,
  existing: WorkbenchOverviewAlertSilence,
): WorkbenchOverviewAlertSilence {
  if (!isRecord(value)) reject('body must be a JSON object');
  let updated = false;
  for (const key of Object.keys(value)) {
    if (!SILENCE_UPDATE_KEYS.has(key)) reject(`body.${key} is not a supported field`);
    updated = true;
  }
  if (!updated) reject('body must update at least one field');
  const merged: Record<string, unknown> = {
    id: existing.id,
    ruleId: value['ruleId'] !== undefined ? value['ruleId'] : existing.ruleId,
    matchers: value['matchers'] !== undefined ? value['matchers'] : existing.matchers,
    startsAt: value['startsAt'] !== undefined ? value['startsAt'] : existing.startsAt,
    endsAt: value['endsAt'] !== undefined ? value['endsAt'] : existing.endsAt,
    reason: value['reason'] !== undefined ? value['reason'] : existing.reason,
  };
  return parseSilenceFields(merged, 'body', existing.createdAt, existing.createdBy);
}

/**
 * Whether `principal` created `silence`. An empty principal never owns a
 * silence, including legacy silences whose `createdBy` is empty.
 */
export function isWorkbenchOverviewAlertSilenceOwnedBy(
  silence: WorkbenchOverviewAlertSilence,
  principal: string,
): boolean {
  return principal.length > 0 && silence.createdBy === principal;
}

/**
 * Validate an untrusted `{ silences: [...] }` document and return frozen
 * silences. Legacy documents without `createdBy` load with an empty owner.
 * Duplicate identifiers, missing or non-integer `createdAt` values, unknown
 * fields and oversized lists are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewAlertSilences(
  value: unknown,
): readonly WorkbenchOverviewAlertSilence[] {
  if (!isRecord(value)) reject('body must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!SILENCE_DOCUMENT_KEYS.has(key)) reject(`body.${key} is not a supported field`);
  }
  const raw = value['silences'];
  if (!Array.isArray(raw)) reject('body.silences must be an array');
  if (raw.length > MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES) {
    reject(`body.silences must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES} silences`);
  }
  const seen: Set<string> = new Set();
  const silences: WorkbenchOverviewAlertSilence[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const label = `silences[${index}]`;
    const entry = raw[index];
    if (!isRecord(entry)) reject(`${label} must be an object`);
    for (const key of Object.keys(entry)) {
      if (!SILENCE_KEYS.has(key)) reject(`${label}.${key} is not a supported field`);
    }
    const createdAt = entry['createdAt'];
    if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0) {
      reject(`${label}.createdAt must be a non-negative integer`);
    }
    const silence = parseSilenceFields(
      entry,
      label,
      createdAt,
      parseSilenceOwner(entry['createdBy'], `${label}.createdBy`),
    );
    if (seen.has(silence.id)) reject(`${label}.id duplicates silence ${silence.id}`);
    seen.add(silence.id);
    silences.push(silence);
  }
  return Object.freeze(silences);
}

/** Whether a silence covers the instant `at` (start inclusive, end exclusive). */
export function isWorkbenchOverviewAlertSilenceActive(
  silence: WorkbenchOverviewAlertSilence,
  at: number,
): boolean {
  return at >= silence.startsAt && at < silence.endsAt;
}

/**
 * Whether any silence suppresses notifications for `labels` at the instant
 * `at`. A silence with `ruleId === null` matches every rule and every matcher
 * must hold; an empty matcher list imposes no label constraint.
 */
export function isWorkbenchOverviewAlertSilenced(
  silences: readonly WorkbenchOverviewAlertSilence[],
  labels: WorkbenchOverviewAlertLabels,
  at: number,
): boolean {
  return silences.some(
    (silence) =>
      (silence.ruleId === null || silence.ruleId === labels.alertname) &&
      matchesWorkbenchOverviewAlertMatchers(silence.matchers, labels) &&
      isWorkbenchOverviewAlertSilenceActive(silence, at),
  );
}

/**
 * Map one transition of `rule` to an outbound notification. Only transitions
 * into `firing` and transitions from `firing` back to `inactive` notify;
 * pending entries and cancelled pending rules return `null`, as does a
 * transition recorded for a different rule.
 */
export function buildWorkbenchOverviewAlertNotification(
  rule: Pick<
    WorkbenchOverviewAlertRule,
    'id' | 'metric' | 'comparator' | 'threshold'
  >,
  transition: WorkbenchOverviewAlertTransition,
): WorkbenchOverviewAlertNotification | null {
  if (transition.ruleId !== rule.id) return null;
  const firing = transition.to === 'firing' && transition.from !== 'firing';
  const resolved = transition.from === 'firing' && transition.to === 'inactive';
  if (!firing && !resolved) return null;
  const event: WorkbenchOverviewAlertNotificationEvent = firing ? 'firing' : 'resolved';
  return Object.freeze({
    event,
    ruleId: rule.id,
    metric: rule.metric,
    comparator: rule.comparator,
    threshold: rule.threshold,
    severity: transition.severity,
    value: transition.value,
    at: transition.at,
    firing,
  });
}
