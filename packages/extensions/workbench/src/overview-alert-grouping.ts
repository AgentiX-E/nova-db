/**
 * Workbench overview alert grouping: group label projection, deterministic
 * group keys and batch payloads.
 *
 * Everything in this module is pure. A group is identified by its receiver and
 * the selected alert label values, batched notification payloads disclose the
 * group labels alongside every alert, and the batch event summarises whether
 * the alerts are all firing, all resolved or mixed. Stateful buffering, timing
 * and delivery live in the node package.
 */
import { NovaError } from './errors.ts';
import type {
  WorkbenchOverviewAlertLabels,
} from './overview-alert-matchers.ts';
import type {
  WorkbenchOverviewAlertNotification,
} from './overview-alert-notifications.ts';

/** Labels that alert grouping may select. */
export const WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS = Object.freeze([
  'alertname',
  'metric',
  'comparator',
  'severity',
] as const);

/** One alert label that grouping may select. */
export type WorkbenchOverviewAlertGroupByLabel =
  (typeof WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS)[number];

/** Longest accepted wait before the first notification of a new group. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_WAIT_MS = 300_000;

/** Longest accepted interval between batches of one group. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_INTERVAL_MS = 3_600_000;

/** Maximum number of alerts buffered in one group before it is flushed. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_GROUP_ALERTS = 64;

/** Maximum number of groups retained by one outbox. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_GROUPS = 64;

/** Events a grouped batch delivery can announce. */
export const WORKBENCH_OVERVIEW_ALERT_BATCH_EVENTS = Object.freeze([
  'firing',
  'resolved',
  'mixed',
] as const);

/** One batch delivery event. */
export type WorkbenchOverviewAlertBatchEvent =
  (typeof WORKBENCH_OVERVIEW_ALERT_BATCH_EVENTS)[number];

/** Grouping settings effective for one delivery target. */
export interface WorkbenchOverviewAlertGroupingSettings {
  /** Labels whose values split alerts into separate groups; empty disables grouping. */
  readonly groupBy: readonly WorkbenchOverviewAlertGroupByLabel[];
  /** Delay before the first notification of a newly created group is sent. */
  readonly groupWaitMs: number;
  /** Minimum delay after a send before buffered alerts of the group are sent. */
  readonly groupIntervalMs: number;
  /** Repeat delay for a quiet group, or `null` to use the receiver's repeat interval. */
  readonly repeatIntervalMs: number | null;
}

/** Default grouping settings: grouping is disabled and timing is immediate. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_GROUPING: WorkbenchOverviewAlertGroupingSettings =
  Object.freeze({
    groupBy: Object.freeze([]),
    groupWaitMs: 0,
    groupIntervalMs: 0,
    repeatIntervalMs: null,
  });

/** One receiver with the grouping settings resolved along its matched route chain. */
export interface WorkbenchOverviewAlertDeliveryTarget
  extends WorkbenchOverviewAlertGroupingSettings {
  readonly receiver: string;
}

/** Batch payload describing every alert dispatched for one group. */
export interface WorkbenchOverviewAlertGroupBatch {
  readonly groupKey: string;
  readonly receiver: string;
  readonly groupLabels: Readonly<Record<string, string>>;
  readonly event: WorkbenchOverviewAlertBatchEvent;
  readonly alerts: readonly WorkbenchOverviewAlertNotification[];
  readonly sentAt: number;
}

/** Whether `value` is one of the labels grouping may select. */
export function isWorkbenchOverviewAlertGroupByLabel(
  value: unknown,
): value is WorkbenchOverviewAlertGroupByLabel {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_ALERT_GROUP_BY_LABELS as readonly string[]).includes(value)
  );
}

/**
 * Project the selected labels of one alert into a frozen record ordered by
 * label name. Labels not listed in `groupBy` are omitted and repeated entries
 * in `groupBy` collapse into one key.
 */
export function workbenchOverviewAlertGroupLabels(
  groupBy: readonly WorkbenchOverviewAlertGroupByLabel[],
  labels: WorkbenchOverviewAlertLabels,
): Readonly<Record<string, string>> {
  const selected: Record<string, string> = {};
  for (const label of [...groupBy].sort()) {
    selected[label] = labels[label];
  }
  return Object.freeze(selected);
}

/**
 * Deterministic human-readable group key: the receiver name followed by
 * `|` and the sorted `label=value` pairs joined with `,` (or `receiver|` when
 * no labels were selected).
 */
export function workbenchOverviewAlertGroupKey(
  receiver: string,
  groupLabels: Readonly<Record<string, string>>,
): string {
  const pairs = Object.keys(groupLabels)
    .sort()
    .map((label) => `${label}=${groupLabels[label]}`);
  return `${receiver}|${pairs.join(',')}`;
}

/**
 * Summarise a non-empty batch: `firing` when every alert fires, `resolved`
 * when every alert resolved and `mixed` otherwise. An empty batch is rejected
 * with 422 `E_VIEW_BAD_INPUT`.
 */
export function workbenchOverviewAlertGroupBatchEvent(
  alerts: readonly WorkbenchOverviewAlertNotification[],
): WorkbenchOverviewAlertBatchEvent {
  if (alerts.length === 0) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'alert group batch must contain at least one alert');
  }
  let firing = 0;
  for (const alert of alerts) {
    if (alert.firing) firing += 1;
  }
  if (firing === alerts.length) return 'firing';
  if (firing === 0) return 'resolved';
  return 'mixed';
}

/** Freeze a batch payload from its group identity, alerts and dispatch time. */
export function buildWorkbenchOverviewAlertGroupBatch(
  groupKey: string,
  receiver: string,
  groupLabels: Readonly<Record<string, string>>,
  alerts: readonly WorkbenchOverviewAlertNotification[],
  sentAt: number,
): WorkbenchOverviewAlertGroupBatch {
  const frozenAlerts = Object.freeze([...alerts]);
  return Object.freeze({
    groupKey,
    receiver,
    groupLabels,
    event: workbenchOverviewAlertGroupBatchEvent(frozenAlerts),
    alerts: frozenAlerts,
    sentAt,
  });
}
