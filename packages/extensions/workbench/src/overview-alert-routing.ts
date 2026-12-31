/**
 * Workbench overview alert notification routing, inhibition and repeat
 * payloads.
 *
 * Everything in this module is pure: receiver names are validated against a
 * bounded slug shape, routes turn a rule, severity and label matchers into the
 * receiver names that should be notified using Alertmanager-style first-match
 * evaluation with explicit `continue`, inhibitions suppress firing events
 * while a matching firing source rule is active, and sustained firing rules can
 * build repeat payloads. Configuration parsing, delivery and persistence live
 * in the node package.
 */
import {
  matchesWorkbenchOverviewAlertMatchers,
  type WorkbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertMatcher,
} from './overview-alert-matchers.ts';
import type {
  WorkbenchOverviewAlertNotification,
  WorkbenchOverviewAlertNotificationEvent,
} from './overview-alert-notifications.ts';
import type {
  WorkbenchOverviewAlertRule,
  WorkbenchOverviewAlertSeverity,
} from './overview-alerts.ts';

/** Maximum number of notification receivers one node may configure. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS = 16;

/** Maximum number of routes one node may configure. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES = 64;

/** Maximum number of inhibition pairs one node may configure. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_INHIBITIONS = 32;

/** Maximum length of a receiver name. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH = 32;

/** Longest accepted repeat interval for sustained firing rules (7 days). */
export const MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS = 604_800_000;

/** Receiver name that receives events no route matched. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER = 'default';

const RECEIVER_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;

/** One route mapping a rule, severity and/or label matchers to a receiver name. */
export interface WorkbenchOverviewAlertRoute {
  readonly receiver: string;
  /** Rule the route matches, or `null` for every rule. */
  readonly ruleId: string | null;
  /** Severity the route matches, or `null` for every severity. */
  readonly severity: WorkbenchOverviewAlertSeverity | null;
  /** Label matchers that must all match, or an empty list for no constraint. */
  readonly matchers: readonly WorkbenchOverviewAlertMatcher[];
  /**
   * Whether evaluation continues with later routes after this route matched.
   * The first matching route stops evaluation unless `continue` is `true`.
   */
  readonly continue: boolean;
}

/** Labels whose values must agree between an inhibiting source and its target. */
export const WORKBENCH_OVERVIEW_ALERT_INHIBITION_EQUAL_LABELS = Object.freeze([
  'metric',
  'comparator',
  'severity',
] as const);

/** One label that must carry the same value on an inhibition source and target. */
export type WorkbenchOverviewAlertInhibitionEqualLabel =
  (typeof WORKBENCH_OVERVIEW_ALERT_INHIBITION_EQUAL_LABELS)[number];

/**
 * One inhibition: a firing alert matched by `sourceMatchers` suppresses firing
 * events of a different rule matched by `targetMatchers` when every label in
 * `equalLabels` carries the same value on both alerts.
 */
export interface WorkbenchOverviewAlertInhibition {
  readonly sourceMatchers: readonly WorkbenchOverviewAlertMatcher[];
  readonly targetMatchers: readonly WorkbenchOverviewAlertMatcher[];
  readonly equalLabels: readonly WorkbenchOverviewAlertInhibitionEqualLabel[];
}

/** Whether `value` is one of the labels an inhibition may require to be equal. */
export function isWorkbenchOverviewAlertInhibitionEqualLabel(
  value: unknown,
): value is WorkbenchOverviewAlertInhibitionEqualLabel {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_ALERT_INHIBITION_EQUAL_LABELS as readonly string[]).includes(value)
  );
}

/** Whether a value is a well-formed receiver name (lowercase slug, at most 32 characters). */
export function isWorkbenchOverviewAlertReceiverName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH &&
    RECEIVER_NAME_PATTERN.test(value)
  );
}

/**
 * Receiver names that should be notified for one alert label set.
 *
 * Without routes every configured receiver is notified. With routes, routes
 * are evaluated in order and a route matches when its `ruleId` (compared with
 * `alertname`), its `severity` and every label matcher all hold. The first
 * matching route selects its receiver and stops evaluation unless it sets
 * `continue`; continued routes accumulate receivers in order and skip
 * duplicates. A route naming a receiver that is not configured is ignored and
 * evaluation keeps going. When nothing matches (or every match was ignored)
 * the `default` receiver is used, and an unmatched event without a `default`
 * receiver yields no receivers.
 */
export function selectWorkbenchOverviewAlertReceivers(
  receiverNames: readonly string[],
  routes: readonly WorkbenchOverviewAlertRoute[],
  labels: WorkbenchOverviewAlertLabels,
): readonly string[] {
  if (routes.length === 0) return Object.freeze([...receiverNames]);
  const selected: string[] = [];
  for (const route of routes) {
    if (route.ruleId !== null && route.ruleId !== labels.alertname) continue;
    if (route.severity !== null && route.severity !== labels.severity) continue;
    if (!matchesWorkbenchOverviewAlertMatchers(route.matchers, labels)) continue;
    if (!receiverNames.includes(route.receiver)) continue;
    if (!selected.includes(route.receiver)) selected.push(route.receiver);
    if (!route.continue) break;
  }
  if (selected.length > 0) return Object.freeze(selected);
  return Object.freeze(
    receiverNames.includes(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER)
      ? [DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER]
      : [],
  );
}

/**
 * Whether the target alert's event is inhibited. Only firing events are
 * suppressed: when a firing alert of a different rule matches the inhibition's
 * source matchers and agrees with the target on every equal label, the target
 * firing event is not sent while a resolved event stays deliverable. An alert
 * never inhibits itself: a source carrying the same `alertname` as the target
 * rule is ignored.
 */
export function isWorkbenchOverviewAlertInhibited(
  inhibitions: readonly WorkbenchOverviewAlertInhibition[],
  targetLabels: WorkbenchOverviewAlertLabels,
  event: WorkbenchOverviewAlertNotificationEvent,
  firingLabels: readonly WorkbenchOverviewAlertLabels[],
): boolean {
  if (event !== 'firing') return false;
  return inhibitions.some(
    (inhibition) =>
      matchesWorkbenchOverviewAlertMatchers(inhibition.targetMatchers, targetLabels) &&
      firingLabels.some(
        (source) =>
          source.alertname !== targetLabels.alertname &&
          inhibition.equalLabels.every((label) => source[label] === targetLabels[label]) &&
          matchesWorkbenchOverviewAlertMatchers(inhibition.sourceMatchers, source),
      ),
  );
}

/** Build a repeat firing payload for a rule that keeps firing. */
export function buildWorkbenchOverviewAlertRepeatNotification(
  rule: Pick<
    WorkbenchOverviewAlertRule,
    'id' | 'metric' | 'comparator' | 'threshold' | 'severity'
  >,
  value: number,
  at: number,
): WorkbenchOverviewAlertNotification {
  return Object.freeze({
    event: 'firing',
    ruleId: rule.id,
    metric: rule.metric,
    comparator: rule.comparator,
    threshold: rule.threshold,
    severity: rule.severity,
    value,
    at,
    firing: true,
  });
}
