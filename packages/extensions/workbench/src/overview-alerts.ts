/**
 * Workbench overview alert rules.
 *
 * Threshold rules are evaluated against the latest bounded overview summary.
 * The module is pure: it validates untrusted rule documents, maps a closed set
 * of overview metrics to numbers and reports which rules are currently firing.
 * Storage and HTTP wiring live in the composition root and gateway.
 */
import { NovaError } from './errors.ts';
import type { WorkbenchOverview } from './overview.ts';

/** Overview metrics an alert rule may observe. */
export const WORKBENCH_OVERVIEW_ALERT_METRICS = [
  'requests.total',
  'queries.total',
  'queries.errors',
  'approvals.pending',
  'replication.conflicts',
  'replication.syncDown',
  'runs.failed',
  'storage.droppedFrames',
] as const;

/** One recognised overview alert metric name. */
export type WorkbenchOverviewAlertMetric = (typeof WORKBENCH_OVERVIEW_ALERT_METRICS)[number];

/** Comparisons an alert rule may apply to its metric value. */
export const WORKBENCH_OVERVIEW_ALERT_COMPARATORS = ['gt', 'gte', 'lt', 'lte', 'eq'] as const;

/** One recognised alert comparator. */
export type WorkbenchOverviewAlertComparator =
  (typeof WORKBENCH_OVERVIEW_ALERT_COMPARATORS)[number];

/** Severities an alert rule may declare. */
export const WORKBENCH_OVERVIEW_ALERT_SEVERITIES = ['warning', 'critical'] as const;

/** One recognised alert severity. */
export type WorkbenchOverviewAlertSeverity = (typeof WORKBENCH_OVERVIEW_ALERT_SEVERITIES)[number];

/** Maximum number of alert rules accepted in one document. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RULES = 32;

/** Maximum length of an alert rule identifier. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_ID_LENGTH = 64;

/** Validated, frozen threshold rule stored on the node. */
export interface WorkbenchOverviewAlertRule {
  readonly id: string;
  readonly metric: WorkbenchOverviewAlertMetric;
  readonly comparator: WorkbenchOverviewAlertComparator;
  readonly threshold: number;
  readonly severity: WorkbenchOverviewAlertSeverity;
}

/** Evaluation of one rule against the latest overview. */
export interface WorkbenchOverviewAlertEvaluation {
  readonly id: string;
  readonly metric: WorkbenchOverviewAlertMetric;
  readonly comparator: WorkbenchOverviewAlertComparator;
  readonly threshold: number;
  readonly severity: WorkbenchOverviewAlertSeverity;
  /** Observed metric value at evaluation time. */
  readonly value: number;
  /** Whether the comparison currently holds. */
  readonly firing: boolean;
}

/** Frozen report served by `GET /workbench/overview/alerts`. */
export interface WorkbenchOverviewAlertReport {
  readonly evaluatedAt: number;
  readonly rules: number;
  readonly firing: number;
  readonly alerts: readonly WorkbenchOverviewAlertEvaluation[];
}

const RULE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'metric',
  'comparator',
  'threshold',
  'severity',
]);
const BODY_KEYS: ReadonlySet<string> = new Set(['rules']);
const ALERT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const METRIC_NAMES: ReadonlySet<string> = new Set(WORKBENCH_OVERVIEW_ALERT_METRICS);
const COMPARATOR_NAMES: ReadonlySet<string> = new Set(WORKBENCH_OVERVIEW_ALERT_COMPARATORS);
const SEVERITY_NAMES: ReadonlySet<string> = new Set(WORKBENCH_OVERVIEW_ALERT_SEVERITIES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function parseRule(value: unknown, index: number): WorkbenchOverviewAlertRule {
  if (!isRecord(value)) reject(`rules[${index}] must be an object`);
  for (const key of Object.keys(value)) {
    if (!RULE_KEYS.has(key)) reject(`rules[${index}].${key} is not a supported field`);
  }
  const id = value['id'];
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > MAX_WORKBENCH_OVERVIEW_ALERT_ID_LENGTH ||
    !ALERT_ID_PATTERN.test(id)
  ) {
    reject(
      `rules[${index}].id must match ${String(ALERT_ID_PATTERN)} with at most ${MAX_WORKBENCH_OVERVIEW_ALERT_ID_LENGTH} characters`,
    );
  }
  const metric = value['metric'];
  if (typeof metric !== 'string' || !METRIC_NAMES.has(metric)) {
    reject(
      `rules[${index}].metric must be one of ${WORKBENCH_OVERVIEW_ALERT_METRICS.join(', ')}`,
    );
  }
  const comparator = value['comparator'];
  if (typeof comparator !== 'string' || !COMPARATOR_NAMES.has(comparator)) {
    reject(
      `rules[${index}].comparator must be one of ${WORKBENCH_OVERVIEW_ALERT_COMPARATORS.join(', ')}`,
    );
  }
  const threshold = value['threshold'];
  if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 0) {
    reject(`rules[${index}].threshold must be a non-negative integer`);
  }
  const severityRaw = value['severity'] ?? 'warning';
  if (typeof severityRaw !== 'string' || !SEVERITY_NAMES.has(severityRaw)) {
    reject(
      `rules[${index}].severity must be one of ${WORKBENCH_OVERVIEW_ALERT_SEVERITIES.join(', ')}`,
    );
  }
  return Object.freeze({
    id,
    metric: metric as WorkbenchOverviewAlertMetric,
    comparator: comparator as WorkbenchOverviewAlertComparator,
    threshold,
    severity: severityRaw as WorkbenchOverviewAlertSeverity,
  });
}

/**
 * Validate an untrusted `{ rules: [...] }` document and return frozen rules.
 * Unknown fields, duplicate identifiers, invalid metric/comparator/severity
 * names, non-integer or negative thresholds and oversized rule sets are
 * rejected with `E_VIEW_BAD_INPUT`. A missing severity defaults to `warning`.
 */
export function parseWorkbenchOverviewAlertRules(
  value: unknown,
): readonly WorkbenchOverviewAlertRule[] {
  if (!isRecord(value)) reject('body must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!BODY_KEYS.has(key)) reject(`body.${key} is not a supported field`);
  }
  const rawRules = value['rules'];
  if (!Array.isArray(rawRules)) reject('body.rules must be an array');
  if (rawRules.length > MAX_WORKBENCH_OVERVIEW_ALERT_RULES) {
    reject(`body.rules must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_RULES} rules`);
  }
  const rules: WorkbenchOverviewAlertRule[] = [];
  const seen: Set<string> = new Set();
  for (let index = 0; index < rawRules.length; index += 1) {
    const rule = parseRule(rawRules[index], index);
    if (seen.has(rule.id)) reject(`rules[${index}].id duplicates rule ${rule.id}`);
    seen.add(rule.id);
    rules.push(rule);
  }
  return Object.freeze(rules);
}

function metricValue(overview: WorkbenchOverview, metric: WorkbenchOverviewAlertMetric): number {
  switch (metric) {
    case 'requests.total':
      return overview.requests.total;
    case 'queries.total':
      return overview.queries.total;
    case 'queries.errors':
      return overview.queries.error;
    case 'approvals.pending':
      return overview.extensions.approvalsPending;
    case 'replication.conflicts':
      return overview.replication.conflicts;
    case 'replication.syncDown':
      return overview.replication.sync.down;
    case 'runs.failed':
      return overview.runs.failed;
    case 'storage.droppedFrames':
      return overview.storage.droppedFrames;
  }
}

function compare(
  value: number,
  comparator: WorkbenchOverviewAlertComparator,
  threshold: number,
): boolean {
  switch (comparator) {
    case 'gt':
      return value > threshold;
    case 'gte':
      return value >= threshold;
    case 'lt':
      return value < threshold;
    case 'lte':
      return value <= threshold;
    case 'eq':
      return value === threshold;
  }
}

/**
 * Evaluate every rule against one overview summary. The report preserves the
 * rule order, repeats each rule's condition and observed value alongside its
 * firing state and never mutates the input.
 */
export function evaluateWorkbenchOverviewAlerts(
  rules: readonly WorkbenchOverviewAlertRule[],
  overview: WorkbenchOverview,
  evaluatedAt: number,
): WorkbenchOverviewAlertReport {
  const alerts: WorkbenchOverviewAlertEvaluation[] = rules.map((rule) => {
    const value = metricValue(overview, rule.metric);
    return Object.freeze({
      id: rule.id,
      metric: rule.metric,
      comparator: rule.comparator,
      threshold: rule.threshold,
      severity: rule.severity,
      value,
      firing: compare(value, rule.comparator, rule.threshold),
    });
  });
  let firing = 0;
  for (const alert of alerts) {
    if (alert.firing) firing += 1;
  }
  return Object.freeze({
    evaluatedAt,
    rules: alerts.length,
    firing,
    alerts: Object.freeze(alerts),
  });
}
