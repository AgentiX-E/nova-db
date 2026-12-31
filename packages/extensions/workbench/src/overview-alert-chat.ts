/**
 * Workbench overview alert delivery formats: canonical JSON webhooks,
 * Slack-compatible chat messages, PagerDuty Events API v2 events and Opsgenie
 * Alerts API alerts and closes. Email receivers render plain-text messages
 * through `overview-alert-email.ts`.
 *
 * Everything in this module is pure. JSON receivers keep the canonical
 * single-alert and group-batch payloads; Slack-compatible receivers get a
 * `{ text }` payload with Slack mrkdwn escaping and a bounded text length;
 * PagerDuty receivers get an Events API v2 enqueue payload keyed by the
 * receiver token (routing key) with a stable dedup key and `trigger`/`resolve`
 * actions; Opsgenie receivers get an Alerts API create payload keyed by the
 * receiver token (GenieKey) with a stable alias, and resolved deliveries are
 * routed to the alias close endpoint. Formatting happens once when a delivery
 * entry is created, so the exact bytes that were signed are replayed verbatim.
 */
import type {
  WorkbenchOverviewAlertGroupBatch,
} from './overview-alert-grouping.ts';
import type {
  WorkbenchOverviewAlertNotification,
} from './overview-alert-notifications.ts';
import type {
  WorkbenchOverviewAlertSeverity,
} from './overview-alerts.ts';

/** Delivery formats a receiver may request. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS = Object.freeze([
  'json',
  'slack',
  'pagerduty',
  'opsgenie',
  'email',
] as const);

/** One recognised receiver delivery format. */
export type WorkbenchOverviewAlertReceiverFormat =
  (typeof WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMATS)[number];

/** Default receiver format: the canonical JSON delivery payload. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_RECEIVER_FORMAT: WorkbenchOverviewAlertReceiverFormat =
  'json';

/** Largest Slack message text emitted in UTF-16 code units. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH = 4_000;

/** Largest PagerDuty Events API v2 `payload.summary` text length. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_SUMMARY_LENGTH = 1_024;

/** Largest PagerDuty Events API v2 `dedup_key` length. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_DEDUP_KEY_LENGTH = 255;

/** Largest Opsgenie Alerts API `message` length. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_MESSAGE_LENGTH = 130;

/** Largest Opsgenie Alerts API `alias` length. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_ALIAS_LENGTH = 512;

/** Stable prefix of every generated PagerDuty dedup key and Opsgenie alias. */
const ONCALL_KEY_PREFIX = 'novadb:';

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
  return truncateText(text, MAX_WORKBENCH_OVERVIEW_ALERT_SLACK_TEXT_LENGTH);
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 3)}...`;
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

function alertSummaryText(notification: WorkbenchOverviewAlertNotification): string {
  return `${notification.ruleId} | ${notification.severity} | ${notification.metric} ${notification.comparator} ${notification.threshold} (value ${notification.value})`;
}

function batchSeverity(
  alerts: readonly WorkbenchOverviewAlertNotification[],
): WorkbenchOverviewAlertSeverity {
  return alerts.some((alert) => alert.severity === 'critical') ? 'critical' : 'warning';
}

/**
 * Stable PagerDuty Events API v2 dedup key for one rule:
 * `novadb:<ruleId>`, truncated with a trailing `...` to
 * {@link MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_DEDUP_KEY_LENGTH}.
 */
export function workbenchOverviewAlertPagerDutyRuleDedupKey(ruleId: string): string {
  return truncateText(
    `${ONCALL_KEY_PREFIX}${ruleId}`,
    MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_DEDUP_KEY_LENGTH,
  );
}

/**
 * Stable PagerDuty Events API v2 dedup key for one group batch:
 * `novadb:group:<groupKey>`, truncated to
 * {@link MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_DEDUP_KEY_LENGTH}.
 */
export function workbenchOverviewAlertPagerDutyGroupDedupKey(groupKey: string): string {
  return truncateText(
    `${ONCALL_KEY_PREFIX}group:${groupKey}`,
    MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_DEDUP_KEY_LENGTH,
  );
}

/**
 * Render one alert notification as a PagerDuty Events API v2 enqueue payload.
 * Firing notifications send `event_action: trigger` with a `payload` carrying
 * the summary (capped at {@link MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_SUMMARY_LENGTH}),
 * source `nova-db`, the alert severity, an ISO timestamp, component, group,
 * class and the rule fields as `custom_details`; resolved notifications send
 * `event_action: resolve` with the same dedup key and no payload. The receiver
 * token is the routing key.
 */
export function formatWorkbenchOverviewAlertPagerDutyNotification(
  notification: WorkbenchOverviewAlertNotification,
  routingKey: string,
): string {
  const dedupKey = workbenchOverviewAlertPagerDutyRuleDedupKey(notification.ruleId);
  if (!notification.firing) {
    return JSON.stringify({
      routing_key: routingKey,
      event_action: 'resolve',
      dedup_key: dedupKey,
    });
  }
  const timestamp = new Date(notification.at).toISOString();
  return JSON.stringify({
    routing_key: routingKey,
    event_action: 'trigger',
    dedup_key: dedupKey,
    payload: {
      summary: truncateText(
        alertSummaryText(notification),
        MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_SUMMARY_LENGTH,
      ),
      source: 'nova-db',
      severity: notification.severity,
      timestamp,
      component: 'nova-db-workbench',
      group: notification.ruleId,
      class: notification.metric,
      custom_details: {
        ruleId: notification.ruleId,
        metric: notification.metric,
        comparator: notification.comparator,
        threshold: notification.threshold,
        value: notification.value,
        severity: notification.severity,
        event: notification.event,
        at: notification.at,
      },
    },
  });
}

/**
 * Render one group batch as a PagerDuty Events API v2 enqueue payload. A fully
 * resolved batch sends `event_action: resolve` with the group dedup key and no
 * payload; firing and mixed batches send `trigger` with a summary naming the
 * alert count and group key, the highest batch severity and every alert as
 * structured `custom_details`.
 */
export function formatWorkbenchOverviewAlertPagerDutyBatch(
  batch: WorkbenchOverviewAlertGroupBatch,
  routingKey: string,
): string {
  const dedupKey = workbenchOverviewAlertPagerDutyGroupDedupKey(batch.groupKey);
  if (batch.event === 'resolved') {
    return JSON.stringify({
      routing_key: routingKey,
      event_action: 'resolve',
      dedup_key: dedupKey,
    });
  }
  const count = batch.alerts.length;
  const severity = batchSeverity(batch.alerts);
  return JSON.stringify({
    routing_key: routingKey,
    event_action: 'trigger',
    dedup_key: dedupKey,
    payload: {
      summary: truncateText(
        `${count} ${count === 1 ? 'alert' : 'alerts'} in group ${batch.groupKey}`,
        MAX_WORKBENCH_OVERVIEW_ALERT_PAGERDUTY_SUMMARY_LENGTH,
      ),
      source: 'nova-db',
      severity,
      timestamp: new Date(batch.sentAt).toISOString(),
      component: 'nova-db-workbench',
      group: batch.groupKey,
      custom_details: {
        groupKey: batch.groupKey,
        event: batch.event,
        alertCount: count,
        alerts: batch.alerts.map((alert) => ({
          ruleId: alert.ruleId,
          event: alert.event,
          severity: alert.severity,
          metric: alert.metric,
          comparator: alert.comparator,
          threshold: alert.threshold,
          value: alert.value,
          at: alert.at,
        })),
      },
    },
  });
}

/**
 * Stable Opsgenie Alerts API alias for one rule: `novadb:<ruleId>`,
 * truncated to {@link MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_ALIAS_LENGTH}.
 */
export function workbenchOverviewAlertOpsgenieRuleAlias(ruleId: string): string {
  return truncateText(
    `${ONCALL_KEY_PREFIX}${ruleId}`,
    MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_ALIAS_LENGTH,
  );
}

/**
 * Stable Opsgenie Alerts API alias for one group batch:
 * `novadb:group:<groupKey>`, truncated to
 * {@link MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_ALIAS_LENGTH}.
 */
export function workbenchOverviewAlertOpsgenieGroupAlias(groupKey: string): string {
  return truncateText(
    `${ONCALL_KEY_PREFIX}group:${groupKey}`,
    MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_ALIAS_LENGTH,
  );
}

function opsgeniePriority(severity: WorkbenchOverviewAlertSeverity): string {
  return severity === 'critical' ? 'P1' : 'P3';
}

/**
 * Render one alert notification as an Opsgenie Alerts API create-alert body.
 * Firing notifications set `message` (capped at
 * {@link MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_MESSAGE_LENGTH}), the resolved
 * alias, a description, priority `P1` for critical and `P3` for warning,
 * source `nova-db`, tags and string-valued `details`; resolved notifications
 * return the close body `{ "source": "nova-db" }` because closing is performed
 * by the close endpoint derived from the alias.
 */
export function formatWorkbenchOverviewAlertOpsgenieNotification(
  notification: WorkbenchOverviewAlertNotification,
): string {
  if (!notification.firing) {
    return JSON.stringify({ source: 'nova-db' });
  }
  const timestamp = new Date(notification.at).toISOString();
  return JSON.stringify({
    message: truncateText(
      alertSummaryText(notification),
      MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_MESSAGE_LENGTH,
    ),
    alias: workbenchOverviewAlertOpsgenieRuleAlias(notification.ruleId),
    description: `${notification.metric} ${notification.comparator} ${notification.threshold} (value ${notification.value}) at ${timestamp}`,
    priority: opsgeniePriority(notification.severity),
    source: 'nova-db',
    tags: ['novadb', 'workbench', `event:${notification.event}`, `severity:${notification.severity}`],
    details: {
      ruleId: notification.ruleId,
      metric: notification.metric,
      comparator: notification.comparator,
      threshold: String(notification.threshold),
      value: String(notification.value),
      severity: notification.severity,
      event: notification.event,
      at: timestamp,
    },
  });
}

/**
 * Render one group batch as an Opsgenie Alerts API create-alert body. Fully
 * resolved batches return the close body `{ "source": "nova-db" }`; firing
 * and mixed batches name the alert count and group key in `message`, carry
 * the highest batch severity as priority and expose the group fields as
 * string-valued `details`.
 */
export function formatWorkbenchOverviewAlertOpsgenieBatch(
  batch: WorkbenchOverviewAlertGroupBatch,
): string {
  if (batch.event === 'resolved') {
    return JSON.stringify({ source: 'nova-db' });
  }
  const count = batch.alerts.length;
  const severity = batchSeverity(batch.alerts);
  const timestamp = new Date(batch.sentAt).toISOString();
  return JSON.stringify({
    message: truncateText(
      `${count} ${count === 1 ? 'alert' : 'alerts'} in group ${batch.groupKey}`,
      MAX_WORKBENCH_OVERVIEW_ALERT_OPSGENIE_MESSAGE_LENGTH,
    ),
    alias: workbenchOverviewAlertOpsgenieGroupAlias(batch.groupKey),
    description: `NovaDB overview alert group ${batch.groupKey} with ${count} alert(s)`,
    priority: opsgeniePriority(severity),
    source: 'nova-db',
    tags: ['novadb', 'workbench', `event:${batch.event}`, `severity:${severity}`],
    details: {
      groupKey: batch.groupKey,
      event: batch.event,
      alertCount: String(count),
      severity,
      at: timestamp,
    },
  });
}

/**
 * Delivery URL for an Opsgenie receiver: the configured create-alert URL for
 * firing and mixed deliveries, or `<url>/<alias>/close?identifierType=alias`
 * for resolved deliveries (trailing slashes on the base URL are removed and
 * the alias is percent-encoded).
 */
export function workbenchOverviewAlertOpsgenieDeliveryUrl(
  url: string,
  alias: string,
  resolved: boolean,
): string {
  if (!resolved) return url;
  return `${url.replace(/\/+$/, '')}/${encodeURIComponent(alias)}/close?identifierType=alias`;
}
