/**
 * Workbench overview alert label matchers.
 *
 * Overview alerts expose a small, fixed label set derived from the rule and
 * the event (`alertname`, `metric`, `comparator`, `severity`). Matchers use
 * Prometheus-style operators: `=` and `!=` compare the exact label value and
 * `=~` / `!~` evaluate an anchored regular expression (`^(?:pattern)$`).
 * Everything in this module is pure and shared by routes, silences and the
 * node configuration parser.
 */
import { NovaError } from './errors.ts';

/** Labels available on every Workbench overview alert event. */
export const WORKBENCH_OVERVIEW_ALERT_LABEL_NAMES = Object.freeze([
  'alertname',
  'metric',
  'comparator',
  'severity',
] as const);

/** One recognised alert label name. */
export type WorkbenchOverviewAlertLabelName =
  (typeof WORKBENCH_OVERVIEW_ALERT_LABEL_NAMES)[number];

/** Operators accepted by an alert label matcher. */
export const WORKBENCH_OVERVIEW_ALERT_MATCHER_OPERATORS = Object.freeze([
  '=',
  '!=',
  '=~',
  '!~',
] as const);

/** One recognised alert label matcher operator. */
export type WorkbenchOverviewAlertMatcherOperator =
  (typeof WORKBENCH_OVERVIEW_ALERT_MATCHER_OPERATORS)[number];

/** Maximum number of matchers accepted by one route or silence. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS = 16;

/** Maximum length of a matcher value (literal or regular expression). */
export const MAX_WORKBENCH_OVERVIEW_ALERT_MATCHER_VALUE_LENGTH = 128;

/** Complete label set of one alert event. */
export type WorkbenchOverviewAlertLabels = Readonly<
  Record<WorkbenchOverviewAlertLabelName, string>
>;

/** Source fields a complete alert label set is derived from. */
export interface WorkbenchOverviewAlertLabelSource {
  readonly ruleId: string;
  readonly metric: string;
  readonly comparator: string;
  readonly severity: string;
}

/** One label matcher: `label operator value`. */
export interface WorkbenchOverviewAlertMatcher {
  readonly label: WorkbenchOverviewAlertLabelName;
  readonly operator: WorkbenchOverviewAlertMatcherOperator;
  readonly value: string;
}

const MATCHER_KEYS: ReadonlySet<string> = new Set(['label', 'operator', 'value']);
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is one of the fixed alert label names. */
export function isWorkbenchOverviewAlertLabelName(
  value: unknown,
): value is WorkbenchOverviewAlertLabelName {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_ALERT_LABEL_NAMES as readonly string[]).includes(value)
  );
}

/** Whether `value` is one of the supported matcher operators. */
export function isWorkbenchOverviewAlertMatcherOperator(
  value: unknown,
): value is WorkbenchOverviewAlertMatcherOperator {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_ALERT_MATCHER_OPERATORS as readonly string[]).includes(value)
  );
}

function isMatcherValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WORKBENCH_OVERVIEW_ALERT_MATCHER_VALUE_LENGTH &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

function compiles(pattern: string): boolean {
  try {
    void new RegExp(`^(?:${pattern})$`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `value` is a complete, well-formed matcher. The object must carry
 * exactly `label`, `operator` and `value`; the label must be one of the fixed
 * alert labels, the operator one of `=`, `!=`, `=~`, `!~`, and the value a
 * non-empty string of at most 128 printable characters. Regular-expression
 * operators additionally require the value to compile when anchored.
 */
export function isWorkbenchOverviewAlertMatcher(
  value: unknown,
): value is WorkbenchOverviewAlertMatcher {
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (!MATCHER_KEYS.has(key)) return false;
  }
  const label = value['label'];
  const operator = value['operator'];
  const operand = value['value'];
  if (!isWorkbenchOverviewAlertLabelName(label)) return false;
  if (!isWorkbenchOverviewAlertMatcherOperator(operator)) return false;
  if (!isMatcherValue(operand)) return false;
  if (operator === '=~' || operator === '!~') return compiles(operand);
  return true;
}

/**
 * Build the frozen label set of one alert event. `alertname` carries the rule
 * identifier; `metric`, `comparator` and `severity` copy the event fields.
 */
export function workbenchOverviewAlertLabels(
  source: WorkbenchOverviewAlertLabelSource,
): WorkbenchOverviewAlertLabels {
  return Object.freeze({
    alertname: source.ruleId,
    metric: source.metric,
    comparator: source.comparator,
    severity: source.severity,
  });
}

/**
 * Evaluate one matcher against a complete label set. Equality compares the
 * full label value; regular expressions are anchored at both ends, matching
 * Prometheus matcher semantics.
 */
export function matchWorkbenchOverviewAlertMatcher(
  matcher: WorkbenchOverviewAlertMatcher,
  labels: WorkbenchOverviewAlertLabels,
): boolean {
  const actual = labels[matcher.label];
  if (matcher.operator === '=') return actual === matcher.value;
  if (matcher.operator === '!=') return actual !== matcher.value;
  const matched = new RegExp(`^(?:${matcher.value})$`).test(actual);
  return matcher.operator === '=~' ? matched : !matched;
}

/** Whether every matcher matches; an empty list matches every label set. */
export function matchesWorkbenchOverviewAlertMatchers(
  matchers: readonly WorkbenchOverviewAlertMatcher[],
  labels: WorkbenchOverviewAlertLabels,
): boolean {
  return matchers.every((matcher) => matchWorkbenchOverviewAlertMatcher(matcher, labels));
}

/**
 * Parse an untrusted matcher list from a request body or configuration value.
 * Missing values yield an empty list; anything else must be an array of at
 * most 16 distinct valid matchers or is rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewAlertMatchers(
  value: unknown,
  field: string,
): readonly WorkbenchOverviewAlertMatcher[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${field} must be an array`);
  }
  if (value.length > MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      `${field} must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_MATCHERS} matchers`,
    );
  }
  const matchers: WorkbenchOverviewAlertMatcher[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isWorkbenchOverviewAlertMatcher(entry)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `${field}[${index}] must be a matcher with label, operator and value`,
      );
    }
    const key = `${entry.label}\u0000${entry.operator}\u0000${entry.value}`;
    if (seen.has(key)) {
      throw new NovaError('E_VIEW_BAD_INPUT', `${field}[${index}] duplicates an earlier matcher`);
    }
    seen.add(key);
    matchers.push(Object.freeze(entry));
  }
  return Object.freeze(matchers);
}
