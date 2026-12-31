/**
 * Workbench overview alert notification routing, inhibition and repeat
 * payloads.
 *
 * Everything in this module is pure: receiver names are validated against a
 * bounded slug shape, routes form an Alertmanager-style tree whose nodes match
 * a rule, severity and label matchers and nest child routes, inhibitions
 * suppress firing events while a matching firing source rule is active, and
 * sustained firing rules can build repeat payloads. Configuration parsing,
 * delivery and persistence live in the node package.
 */
import {
  matchesWorkbenchOverviewAlertMatchers,
  type WorkbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertMatcher,
} from './overview-alert-matchers.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING,
  type WorkbenchOverviewAlertDeliveryTarget,
  type WorkbenchOverviewAlertGroupByLabel,
  type WorkbenchOverviewAlertGroupingSettings,
} from './overview-alert-grouping.ts';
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

/** Maximum nesting depth of the route tree (top-level routes are depth 1). */
export const MAX_WORKBENCH_OVERVIEW_ALERT_ROUTE_DEPTH = 4;

/** Maximum length of a receiver name. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVER_NAME_LENGTH = 32;

/** Longest accepted repeat interval for sustained firing rules (7 days). */
export const MAX_WORKBENCH_OVERVIEW_ALERT_REPEAT_INTERVAL_MS = 604_800_000;

/** Receiver name that receives events no route matched. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER = 'default';

const RECEIVER_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;

/** One route node mapping a rule, severity and/or label matchers to a receiver. */
export interface WorkbenchOverviewAlertRoute {
  /**
   * Receiver notified when this node matches and none of its children
   * selected a receiver, or `null` for a grouping node that only dispatches
   * to its children.
   */
  readonly receiver: string | null;
  /** Rule the route matches, or `null` for every rule. */
  readonly ruleId: string | null;
  /** Severity the route matches, or `null` for every severity. */
  readonly severity: WorkbenchOverviewAlertSeverity | null;
  /** Label matchers that must all match, or an empty list for no constraint. */
  readonly matchers: readonly WorkbenchOverviewAlertMatcher[];
  /**
   * Whether evaluation continues with later sibling routes after this route
   * (or one of its children) selected receivers. The first matching sibling
   * stops evaluation unless `continue` is `true`.
   */
  readonly continue: boolean;
  /** Child routes evaluated before this node's own receiver is used. */
  readonly children: readonly WorkbenchOverviewAlertRoute[];
  /** Labels grouping alerts for this node; overrides the inherited setting. */
  readonly groupBy?: readonly WorkbenchOverviewAlertGroupByLabel[];
  /** Wait before the first batch of this node's groups; overrides the inherited setting. */
  readonly groupWaitMs?: number;
  /** Minimum delay between batches of this node's groups; overrides the inherited setting. */
  readonly groupIntervalMs?: number;
  /** Repeat delay of this node's groups; overrides the inherited setting or receiver default. */
  readonly repeatIntervalMs?: number;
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

function routeMatches(
  route: WorkbenchOverviewAlertRoute,
  labels: WorkbenchOverviewAlertLabels,
): boolean {
  if (route.ruleId !== null && route.ruleId !== labels.alertname) return false;
  if (route.severity !== null && route.severity !== labels.severity) return false;
  return matchesWorkbenchOverviewAlertMatchers(route.matchers, labels);
}

function resolveRouteGrouping(
  route: WorkbenchOverviewAlertRoute,
  inherited: WorkbenchOverviewAlertGroupingSettings,
): WorkbenchOverviewAlertGroupingSettings {
  return Object.freeze({
    groupBy: route.groupBy !== undefined ? route.groupBy : inherited.groupBy,
    groupWaitMs: route.groupWaitMs !== undefined ? route.groupWaitMs : inherited.groupWaitMs,
    groupIntervalMs:
      route.groupIntervalMs !== undefined ? route.groupIntervalMs : inherited.groupIntervalMs,
    repeatIntervalMs:
      route.repeatIntervalMs !== undefined ? route.repeatIntervalMs : inherited.repeatIntervalMs,
  });
}

function pushTarget(
  selected: WorkbenchOverviewAlertDeliveryTarget[],
  receiver: string,
  grouping: WorkbenchOverviewAlertGroupingSettings,
): void {
  if (selected.some((target) => target.receiver === receiver)) return;
  selected.push(
    Object.freeze({
      receiver,
      groupBy: Object.freeze([...grouping.groupBy]),
      groupWaitMs: grouping.groupWaitMs,
      groupIntervalMs: grouping.groupIntervalMs,
      repeatIntervalMs: grouping.repeatIntervalMs,
    }),
  );
}

function selectFromRoutes(
  routes: readonly WorkbenchOverviewAlertRoute[],
  receiverNames: readonly string[],
  labels: WorkbenchOverviewAlertLabels,
  selected: WorkbenchOverviewAlertDeliveryTarget[],
  inherited: WorkbenchOverviewAlertGroupingSettings,
): boolean {
  let anyMatched = false;
  for (const route of routes) {
    if (!routeMatches(route, labels)) continue;
    const grouping = resolveRouteGrouping(route, inherited);
    const childMatched = selectFromRoutes(
      route.children,
      receiverNames,
      labels,
      selected,
      grouping,
    );
    let matched = childMatched;
    if (!childMatched && route.receiver !== null && receiverNames.includes(route.receiver)) {
      pushTarget(selected, route.receiver, grouping);
      matched = true;
    }
    if (!matched) continue;
    anyMatched = true;
    if (!route.continue) break;
  }
  return anyMatched;
}

/**
 * Receiver names that should be notified for one alert label set.
 *
 * Without routes every configured receiver is notified. With routes, the
 * top-level routes form an Alertmanager-style tree: a sibling list is walked
 * in order, a node only applies when its `ruleId` (compared with `alertname`),
 * its `severity` and every label matcher all hold, and matching nodes first
 * evaluate their children (which therefore inherit the parent's constraints).
 * When none of a node's children selected a receiver, the node's own receiver
 * is used if it names a configured receiver; a node naming an unconfigured
 * receiver selects nothing and evaluation keeps going. The first matching
 * sibling that selected receivers stops the walk unless it sets `continue`, in
 * which case later siblings accumulate receivers in order without duplicates.
 * When nothing matches (or every match was ignored) the `default` receiver is
 * used, and an unmatched event without a `default` receiver yields no receivers.
 */
export function selectWorkbenchOverviewAlertDeliveryTargets(
  receiverNames: readonly string[],
  routes: readonly WorkbenchOverviewAlertRoute[],
  labels: WorkbenchOverviewAlertLabels,
  defaults: WorkbenchOverviewAlertGroupingSettings = DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING,
): readonly WorkbenchOverviewAlertDeliveryTarget[] {
  if (routes.length === 0) {
    const broadcast: WorkbenchOverviewAlertDeliveryTarget[] = [];
    for (const receiver of receiverNames) pushTarget(broadcast, receiver, defaults);
    return Object.freeze(broadcast);
  }
  const selected: WorkbenchOverviewAlertDeliveryTarget[] = [];
  selectFromRoutes(routes, receiverNames, labels, selected, defaults);
  if (selected.length > 0) return Object.freeze(selected);
  const fallback: WorkbenchOverviewAlertDeliveryTarget[] = [];
  if (receiverNames.includes(DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER)) {
    pushTarget(fallback, DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER, defaults);
  }
  return Object.freeze(fallback);
}

/** Receiver names of {@link selectWorkbenchOverviewAlertDeliveryTargets}. */
export function selectWorkbenchOverviewAlertReceivers(
  receiverNames: readonly string[],
  routes: readonly WorkbenchOverviewAlertRoute[],
  labels: WorkbenchOverviewAlertLabels,
): readonly string[] {
  return Object.freeze(
    selectWorkbenchOverviewAlertDeliveryTargets(receiverNames, routes, labels).map(
      (target) => target.receiver,
    ),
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
