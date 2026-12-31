/**
 * Workbench overview alert notification routing, inhibition and repeat
 * payloads.
 *
 * Everything in this module is pure: receiver names are validated against a
 * bounded slug shape, routes turn a rule and severity into the receiver names
 * that should be notified, inhibitions suppress firing events while a source
 * rule is firing, and sustained firing rules can build repeat payloads.
 * Configuration parsing, delivery and persistence live in the node package.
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
}

/** One directed inhibition: a firing source suppresses a target's firing events. */
export interface WorkbenchOverviewAlertInhibition {
  readonly sourceRuleId: string;
  readonly targetRuleId: string;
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
 * Without routes every configured receiver is notified. With routes, matching
 * routes (in order, deduplicated) select receivers; a route matches when its
 * `ruleId` (compared with `alertname`), its `severity` and every label matcher
 * all hold. When nothing matches the `default` receiver is used. A route naming
 * a receiver that is not configured is ignored, and an unmatched event without
 * a `default` receiver yields no receivers.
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
  }
  if (selected.length > 0) return Object.freeze(selected);
  return Object.freeze(
    receiverNames.includes(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER)
      ? [DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER]
      : [],
  );
}

/**
 * Whether `ruleId`'s event is inhibited. Only firing events are suppressed:
 * when a configured source rule is firing, the target rule's firing event is
 * not sent, while a resolved event stays deliverable.
 */
export function isWorkbenchOverviewAlertInhibited(
  inhibitions: readonly WorkbenchOverviewAlertInhibition[],
  ruleId: string,
  event: WorkbenchOverviewAlertNotificationEvent,
  firingRuleIds: ReadonlySet<string>,
): boolean {
  if (event !== 'firing') return false;
  return inhibitions.some(
    (inhibition) =>
      inhibition.targetRuleId === ruleId && firingRuleIds.has(inhibition.sourceRuleId),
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
