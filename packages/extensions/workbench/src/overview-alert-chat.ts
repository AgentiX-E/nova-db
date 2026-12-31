/**
 * Workbench overview alert delivery formats: canonical JSON webhooks and
 * Slack-compatible chat messages.
 *
 * Everything in this module is pure. JSON receivers keep the canonical
 * single-alert and group-batch payloads; Slack-compatible receivers get a
 * `{ text }` payload with Slack mrkdwn escaping and a bounded text length.
 * Formatting happens once when a delivery entry is created, so the exact
 * bytes that were signed are replayed verbatim.
 */
import type {
  WorkbenchOverviewAlertGroupBatch,
} from './overview-alert-grouping.ts';
import type {
  WorkbenchOverviewAlertNotification,
} from './overview-alert-notifications.ts';

/** Delivery formats a receiver may request. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS = Object.freeze([
  'json',
  'slack',
] as const);

/** One recognised receiver delivery format. */
export type WorkbenchOverviewAlertReceiverFormat =
  (typeof WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS)[number];

/** Default receiver format: the canonical JSON delivery payload. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMAT: WorkbenchOverviewAlertReceiverFormat =
  'json';

/** Largest Slack message text emitted in UTF-16 code units. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH = 4_000;

/** Whether `value` is one of the supported receiver formats. */
export function isWorkbenchOverviewAlertReceiverFormat(
  value: unknown,
): value is WorkbenchOverviewAlertReceiverFormat {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS as readonly string[]).includes(value)
  );
}

function escapeSlackText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function truncateSlackText(text: string): string {
  if (text.length <= MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH) return text;
  return `${text.slice(0, MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH - 3)}...`;
}

function slackAlertSummary(notification: WorkbenchOverviewAlertNotification): string {
  return `${escapeSlackText(notification.ruleId)} | ${escapeSlackText(notification.severity)} | ${escapeSlackText(notification.metric)} ${escapeSlackText(notification.comparator)} ${notification.threshold} (value ${notification.value})`;
}

/**
 * Render one alert notification as Slack mrkdwn text. The event name is
 * uppercased in a bold prefix, followed by the rule, severity, metric,
 * comparator, threshold and observed value. Text longer than
 * {@link MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH} is truncated with a
 * trailing `...`.
 */
export function formatWorkbenchOverviewAlertSlackNotification(
  notification: WorkbenchOverviewAlertNotification,
): string {
  const text = `*[${notification.event.toUpperCase()}]* ${slackAlertSummary(notification)}`;
  return truncateSlackText(text);
}

/**
 * Render one group batch as Slack mrkdwn text: a bold event heading naming the
 * alert count and group key followed by one bullet line per alert. Text longer
 * than {@link MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH} is truncated with
 * a trailing `...`.
 */
export function formatWorkbenchOverviewAlertSlackBatch(
  batch: WorkbenchOverviewAlertGroupBatch,
): string {
  const count = batch.alerts.length;
  const lines = [
    `*[${batch.event.toUpperCase()}]* ${count} ${count === 1 ? 'alert' : 'alerts'} in group ${escapeSlackText(batch.groupKey)}`,
  ];
  for (const alert of batch.alerts) {
    const prefix = alert.firing ? 'FIRING' : 'RESOLVED';
    lines.push(`- ${prefix} ${slackAlertSummary(alert)}`);
  }
  return truncateSlackText(lines.join('\n'));
}
