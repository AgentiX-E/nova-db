/**
 * Workbench overview alert email rendering.
 *
 * Everything in this module is pure. Email receivers get one plain-text
 * message per delivery entry with a single-line subject (prefixed by the
 * receiver's optional subject prefix and capped at
 * {@link MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_SUBJECT_LENGTH}) and a body that
 * names every field of the alert or every alert of a group batch. Rendering
 * happens once when a delivery entry is created, so a replayed entry sends
 * the exact same subject and text.
 */
import type {
  WorkbenchOverviewAlertGroupBatch,
} from './overview-alert-grouping.ts';
import type {
  WorkbenchOverviewAlertNotification,
} from './overview-alert-notifications.ts';

/** Largest email subject emitted in UTF-16 code units. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_SUBJECT_LENGTH = 200;

/** Largest email body emitted in UTF-16 code units. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_TEXT_LENGTH = 16_000;

/** One rendered plain-text alert email. */
export interface WorkbenchOverviewAlertEmailMessage {
  readonly subject: string;
  readonly text: string;
}

function truncateEmailText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 3)}...`;
}

function emailSubject(prefix: string | null, base: string): string {
  const singleLine = `${prefix === null ? '' : prefix}${base}`.replace(/[\r\n]+/g, ' ');
  return truncateEmailText(singleLine, MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_SUBJECT_LENGTH);
}

function alertDetailLines(notification: WorkbenchOverviewAlertNotification): readonly string[] {
  return [
    `event: ${notification.event}`,
    `rule: ${notification.ruleId}`,
    `severity: ${notification.severity}`,
    `metric: ${notification.metric}`,
    `comparator: ${notification.comparator}`,
    `threshold: ${notification.threshold}`,
    `value: ${notification.value}`,
    `at: ${new Date(notification.at).toISOString()}`,
  ];
}

/**
 * Render one alert notification as a plain-text email. The subject names the
 * uppercased event, severity, rule, metric, comparator, threshold and value;
 * the body lists every alert field on its own line.
 */
export function formatWorkbenchOverviewAlertEmailNotification(
  notification: WorkbenchOverviewAlertNotification,
  subjectPrefix: string | null = null,
): WorkbenchOverviewAlertEmailMessage {
  const subject = emailSubject(
    subjectPrefix,
    `${notification.event.toUpperCase()} ${notification.severity} ${notification.ruleId}: ${notification.metric} ${notification.comparator} ${notification.threshold} (value ${notification.value})`,
  );
  const text = truncateEmailText(
    [
      'NovaDB workbench alert',
      ...alertDetailLines(notification),
    ].join('\n'),
    MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_TEXT_LENGTH,
  );
  return Object.freeze({ subject, text });
}

/**
 * Render one group batch as a plain-text email. The subject names the
 * uppercased batch event, alert count and group key; the body repeats the
 * group fields and lists one line per alert in arrival order.
 */
export function formatWorkbenchOverviewAlertEmailBatch(
  batch: WorkbenchOverviewAlertGroupBatch,
  subjectPrefix: string | null = null,
): WorkbenchOverviewAlertEmailMessage {
  const count = batch.alerts.length;
  const subject = emailSubject(
    subjectPrefix,
    `${batch.event.toUpperCase()} ${count} ${count === 1 ? 'alert' : 'alerts'} in group ${batch.groupKey}`,
  );
  const lines = [
    'NovaDB workbench alert group',
    `event: ${batch.event}`,
    `group: ${batch.groupKey}`,
    `alerts: ${count}`,
  ];
  for (const alert of batch.alerts) {
    const prefix = alert.event.toUpperCase();
    lines.push(
      `- ${prefix} ${alert.severity} ${alert.ruleId} | ${alert.metric} ${alert.comparator} ${alert.threshold} (value ${alert.value}) at ${new Date(alert.at).toISOString()}`,
    );
  }
  const text = truncateEmailText(
    lines.join('\n'),
    MAX_WORKBENCH_OVERVIEW_ALERT_EMAIL_TEXT_LENGTH,
  );
  return Object.freeze({ subject, text });
}
