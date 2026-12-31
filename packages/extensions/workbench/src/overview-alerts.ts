/**
 * Workbench overview alert rules and lifecycle.
 *
 * Threshold rules are evaluated against the latest bounded overview summary.
 * The module is pure: it validates untrusted rule and tracker-state documents,
 * maps a closed set of overview metrics to numbers and advances a small
 * pending -> firing -> inactive state machine with a bounded transition log.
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

/** Lifecycle states one alert rule can be in. */
export const WORKBENCH_OVERVIEW_ALERT_STATES = ['inactive', 'pending', 'firing'] as const;

/** One recognised alert lifecycle state. */
export type WorkbenchOverviewAlertState = (typeof WORKBENCH_OVERVIEW_ALERT_STATES)[number];

/** Maximum number of alert rules accepted in one document. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RULES = 32;

/** Maximum length of an alert rule identifier. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_ID_LENGTH = 64;

/** Maximum sustained duration a rule may wait before firing. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_FOR_MS = 86_400_000;

/** Maximum number of transitions retained in the tracker history. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_HISTORY = 100;

/** Validated, frozen threshold rule stored on the node. */
export interface WorkbenchOverviewAlertRule {
  readonly id: string;
  readonly metric: WorkbenchOverviewAlertMetric;
  readonly comparator: WorkbenchOverviewAlertComparator;
  readonly threshold: number;
  readonly severity: WorkbenchOverviewAlertSeverity;
  /** Sustained duration in ms the condition must hold before firing. */
  readonly for: number;
}

/** One recorded lifecycle transition of an alert rule. */
export interface WorkbenchOverviewAlertTransition {
  readonly at: number;
  readonly ruleId: string;
  readonly from: WorkbenchOverviewAlertState;
  readonly to: WorkbenchOverviewAlertState;
  readonly value: number;
  readonly severity: WorkbenchOverviewAlertSeverity;
}

/** Persisted active state of one rule. */
export interface WorkbenchOverviewAlertRuleState {
  readonly id: string;
  readonly state: 'pending' | 'firing';
  readonly since: number;
  /** Signature of the condition the state was observed under. */
  readonly condition: string;
}

/** Frozen, restorable snapshot of the alert lifecycle tracker. */
export interface WorkbenchOverviewAlertTrackerSnapshot {
  readonly rules: readonly WorkbenchOverviewAlertRuleState[];
  readonly history: readonly WorkbenchOverviewAlertTransition[];
}

/** Evaluation of one rule against the latest overview. */
export interface WorkbenchOverviewAlertEvaluation {
  readonly id: string;
  readonly metric: WorkbenchOverviewAlertMetric;
  readonly comparator: WorkbenchOverviewAlertComparator;
  readonly threshold: number;
  readonly severity: WorkbenchOverviewAlertSeverity;
  readonly for: number;
  /** Observed metric value at evaluation time. */
  readonly value: number;
  /** Whether the rule is effectively firing after its sustained duration. */
  readonly firing: boolean;
  /** Effective lifecycle state. */
  readonly state: WorkbenchOverviewAlertState;
  /** Epoch ms when the current pending or firing state began, else `null`. */
  readonly since: number | null;
}

/** Frozen report served by `GET /workbench/overview/alerts`. */
export interface WorkbenchOverviewAlertReport {
  readonly evaluatedAt: number;
  readonly rules: number;
  readonly firing: number;
  readonly pending: number;
  readonly alerts: readonly WorkbenchOverviewAlertEvaluation[];
  /** Retained transition log newest last, capped at the history limit. */
  readonly history: readonly WorkbenchOverviewAlertTransition[];
  /** Transitions produced by this evaluation only; empty for stateless calls. */
  readonly transitions: readonly WorkbenchOverviewAlertTransition[];
}

const RULE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'metric',
  'comparator',
  'threshold',
  'severity',
  'for',
]);
const BODY_KEYS: ReadonlySet<string> = new Set(['rules']);
const SNAPSHOT_KEYS: ReadonlySet<string> = new Set(['rules', 'history']);
const RULE_STATE_KEYS: ReadonlySet<string> = new Set(['id', 'state', 'since', 'condition']);
const TRANSITION_KEYS: ReadonlySet<string> = new Set([
  'at',
  'ruleId',
  'from',
  'to',
  'value',
  'severity',
]);
const ALERT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const CONDITION_PATTERN = /^[a-z0-9.]+\|[a-z]+\|\d+\|\d+$/;
const METRIC_NAMES: ReadonlySet<string> = new Set(WORKBENCH_OVERVIEW_ALERT_METRICS);
const COMPARATOR_NAMES: ReadonlySet<string> = new Set(WORKBENCH_OVERVIEW_ALERT_COMPARATORS);
const SEVERITY_NAMES: ReadonlySet<string> = new Set(WORKBENCH_OVERVIEW_ALERT_SEVERITIES);
const STATE_NAMES: ReadonlySet<string> = new Set(WORKBENCH_OVERVIEW_ALERT_STATES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function isValidRuleId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WORKBENCH_OVERVIEW_ALERT_ID_LENGTH &&
    ALERT_ID_PATTERN.test(value)
  );
}

/** Whether a value is a well-formed overview alert rule identifier. */
export function isWorkbenchOverviewAlertId(value: unknown): value is string {
  return isValidRuleId(value);
}

function parseRule(value: unknown, index: number): WorkbenchOverviewAlertRule {
  if (!isRecord(value)) reject(`rules[${index}] must be an object`);
  for (const key of Object.keys(value)) {
    if (!RULE_KEYS.has(key)) reject(`rules[${index}].${key} is not a supported field`);
  }
  const id = value['id'];
  if (!isValidRuleId(id)) {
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
  const forRaw = value['for'] === undefined ? 0 : value['for'];
  if (
    typeof forRaw !== 'number' ||
    !Number.isSafeInteger(forRaw) ||
    forRaw < 0 ||
    forRaw > MAX_WORKBENCH_OVERVIEW_ALERT_FOR_MS
  ) {
    reject(
      `rules[${index}].for must be an integer between 0 and ${MAX_WORKBENCH_OVERVIEW_ALERT_FOR_MS}`,
    );
  }
  return Object.freeze({
    id,
    metric: metric as WorkbenchOverviewAlertMetric,
    comparator: comparator as WorkbenchOverviewAlertComparator,
    threshold,
    severity: severityRaw as WorkbenchOverviewAlertSeverity,
    for: forRaw,
  });
}

/**
 * Validate an untrusted `{ rules: [...] }` document and return frozen rules.
 * Unknown fields, duplicate identifiers, invalid metric/comparator/severity
 * names, non-integer or negative thresholds, out-of-range `for` durations and
 * oversized rule sets are rejected with `E_VIEW_BAD_INPUT`. Missing severity
 * defaults to `warning` and missing `for` defaults to `0`.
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

function parseTransition(value: unknown, index: number): WorkbenchOverviewAlertTransition {
  if (!isRecord(value)) reject(`history[${index}] must be an object`);
  for (const key of Object.keys(value)) {
    if (!TRANSITION_KEYS.has(key)) reject(`history[${index}].${key} is not a supported field`);
  }
  const at = value['at'];
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    reject(`history[${index}].at must be a non-negative integer`);
  }
  const ruleId = value['ruleId'];
  if (!isValidRuleId(ruleId)) reject(`history[${index}].ruleId must be a valid rule identifier`);
  const from = value['from'];
  if (typeof from !== 'string' || !STATE_NAMES.has(from)) {
    reject(`history[${index}].from must be one of ${WORKBENCH_OVERVIEW_ALERT_STATES.join(', ')}`);
  }
  const to = value['to'];
  if (typeof to !== 'string' || !STATE_NAMES.has(to)) {
    reject(`history[${index}].to must be one of ${WORKBENCH_OVERVIEW_ALERT_STATES.join(', ')}`);
  }
  if (from === to) reject(`history[${index}] must transition between distinct states`);
  const observed = value['value'];
  if (
    typeof observed !== 'number' ||
    !Number.isSafeInteger(observed) ||
    observed < 0
  ) {
    reject(`history[${index}].value must be a non-negative integer`);
  }
  const severity = value['severity'];
  if (typeof severity !== 'string' || !SEVERITY_NAMES.has(severity)) {
    reject(
      `history[${index}].severity must be one of ${WORKBENCH_OVERVIEW_ALERT_SEVERITIES.join(', ')}`,
    );
  }
  return Object.freeze({
    at,
    ruleId,
    from: from as WorkbenchOverviewAlertState,
    to: to as WorkbenchOverviewAlertState,
    value: observed,
    severity: severity as WorkbenchOverviewAlertSeverity,
  });
}

/**
 * Validate an untrusted tracker snapshot document and return a frozen copy.
 * Unknown fields, oversized lists, duplicate rule identifiers, inactive or
 * non-string persisted states, condition signatures that cannot match any
 * rule and malformed transitions are rejected with `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewAlertTrackerSnapshot(
  value: unknown,
): WorkbenchOverviewAlertTrackerSnapshot {
  if (!isRecord(value)) reject('snapshot must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!SNAPSHOT_KEYS.has(key)) reject(`snapshot.${key} is not a supported field`);
  }
  const rawRules = value['rules'];
  if (!Array.isArray(rawRules)) reject('snapshot.rules must be an array');
  if (rawRules.length > MAX_WORKBENCH_OVERVIEW_ALERT_RULES) {
    reject(`snapshot.rules must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_RULES} entries`);
  }
  const rules: WorkbenchOverviewAlertRuleState[] = [];
  const seen: Set<string> = new Set();
  for (let index = 0; index < rawRules.length; index += 1) {
    const raw = rawRules[index];
    if (!isRecord(raw)) reject(`rules[${index}] must be an object`);
    for (const key of Object.keys(raw)) {
      if (!RULE_STATE_KEYS.has(key)) reject(`rules[${index}].${key} is not a supported field`);
    }
    const id = raw['id'];
    if (!isValidRuleId(id)) reject(`rules[${index}].id must be a valid rule identifier`);
    if (seen.has(id)) reject(`rules[${index}].id duplicates rule ${id}`);
    seen.add(id);
    const state = raw['state'];
    if (state !== 'pending' && state !== 'firing') {
      reject(`rules[${index}].state must be pending or firing`);
    }
    const since = raw['since'];
    if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0) {
      reject(`rules[${index}].since must be a non-negative integer`);
    }
    const condition = raw['condition'];
    if (typeof condition !== 'string' || !CONDITION_PATTERN.test(condition)) {
      reject(`rules[${index}].condition must be a condition signature`);
    }
    rules.push(Object.freeze({ id, state, since, condition }));
  }
  const rawHistory = value['history'];
  if (!Array.isArray(rawHistory)) reject('snapshot.history must be an array');
  if (rawHistory.length > MAX_WORKBENCH_OVERVIEW_ALERT_HISTORY) {
    reject(
      `snapshot.history must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_HISTORY} transitions`,
    );
  }
  const history = rawHistory.map((entry, index) => parseTransition(entry, index));
  return Object.freeze({ rules: Object.freeze(rules), history: Object.freeze(history) });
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

function conditionSignature(rule: WorkbenchOverviewAlertRule): string {
  return `${rule.metric}|${rule.comparator}|${rule.threshold}|${rule.for}`;
}

/**
 * Evaluate every rule once without history or persistence. A true condition
 * fires immediately when `for` is zero and reports `pending` otherwise.
 */
export function evaluateWorkbenchOverviewAlerts(
  rules: readonly WorkbenchOverviewAlertRule[],
  overview: WorkbenchOverview,
  evaluatedAt: number,
): WorkbenchOverviewAlertReport {
  let pendingCount = 0;
  const alerts: WorkbenchOverviewAlertEvaluation[] = rules.map((rule) => {
    const value = metricValue(overview, rule.metric);
    const observed = compare(value, rule.comparator, rule.threshold);
    const state: WorkbenchOverviewAlertState = !observed
      ? 'inactive'
      : rule.for === 0
        ? 'firing'
        : 'pending';
    if (state === 'pending') pendingCount += 1;
    return Object.freeze({
      id: rule.id,
      metric: rule.metric,
      comparator: rule.comparator,
      threshold: rule.threshold,
      severity: rule.severity,
      for: rule.for,
      value,
      firing: state === 'firing',
      state,
      since: state === 'inactive' ? null : evaluatedAt,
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
    pending: pendingCount,
    alerts: Object.freeze(alerts),
    history: Object.freeze([]),
    transitions: Object.freeze([]),
  });
}

interface ActiveRuleState {
  readonly state: 'pending' | 'firing';
  readonly since: number;
  readonly condition: string;
}

/**
 * Stateful alert evaluator with a bounded transition log.
 *
 * Rules that sustain a true condition for `for` ms move from `pending` to
 * `firing`; a false condition returns them to `inactive` and records the
 * resolution when they were firing or pending. State survives restarts
 * through {@link exportState} and {@link restore}; state whose condition
 * signature no longer matches is discarded without a transition.
 */
export class WorkbenchOverviewAlertTracker {
  #states: Map<string, ActiveRuleState> = new Map();
  #history: WorkbenchOverviewAlertTransition[] = [];

  constructor(snapshot?: WorkbenchOverviewAlertTrackerSnapshot) {
    if (snapshot !== undefined) this.restore(snapshot);
  }

  /** Replace tracker state from a validated snapshot. */
  restore(snapshot: WorkbenchOverviewAlertTrackerSnapshot): void {
    this.#states = new Map();
    for (const entry of snapshot.rules) {
      this.#states.set(entry.id, {
        state: entry.state,
        since: entry.since,
        condition: entry.condition,
      });
    }
    this.#history = [...snapshot.history];
  }

  /** Frozen snapshot containing active states and retained transitions. */
  exportState(): WorkbenchOverviewAlertTrackerSnapshot {
    const rules: WorkbenchOverviewAlertRuleState[] = [];
    for (const [id, entry] of this.#states) {
      rules.push(
        Object.freeze({
          id,
          state: entry.state,
          since: entry.since,
          condition: entry.condition,
        }),
      );
    }
    return Object.freeze({
      rules: Object.freeze(rules),
      history: Object.freeze([...this.#history]),
    });
  }

  /** Drop active state for removed rules or changed conditions. */
  reconcile(rules: readonly WorkbenchOverviewAlertRule[]): void {
    const current = new Map<string, string>();
    for (const rule of rules) current.set(rule.id, conditionSignature(rule));
    for (const [id, entry] of this.#states) {
      if (current.get(id) !== entry.condition) this.#states.delete(id);
    }
  }

  /** Advance every rule to `now` and return the frozen evaluation report. */
  evaluate(
    rules: readonly WorkbenchOverviewAlertRule[],
    overview: WorkbenchOverview,
    now: number,
  ): WorkbenchOverviewAlertReport {
    let firing = 0;
    let pending = 0;
    const alerts: WorkbenchOverviewAlertEvaluation[] = [];
    const transitions: WorkbenchOverviewAlertTransition[] = [];
    for (const rule of rules) {
      const value = metricValue(overview, rule.metric);
      const observed = compare(value, rule.comparator, rule.threshold);
      const condition = conditionSignature(rule);
      const existing =
        this.#states.get(rule.id) !== undefined &&
        this.#states.get(rule.id)?.condition === condition
          ? this.#states.get(rule.id)
          : undefined;
      if (existing === undefined) this.#states.delete(rule.id);
      let state: WorkbenchOverviewAlertState;
      let since: number | null;
      if (!observed) {
        if (existing !== undefined) {
          this.#record(rule, existing.state, 'inactive', value, now, transitions);
          this.#states.delete(rule.id);
        }
        state = 'inactive';
        since = null;
      } else if (existing !== undefined && existing.state === 'firing') {
        state = 'firing';
        since = existing.since;
      } else if (existing !== undefined) {
        if (now - existing.since >= rule.for) {
          this.#record(rule, 'pending', 'firing', value, now, transitions);
          this.#states.set(rule.id, { state: 'firing', since: now, condition });
          state = 'firing';
          since = now;
        } else {
          state = 'pending';
          since = existing.since;
        }
      } else if (rule.for === 0) {
        this.#record(rule, 'inactive', 'firing', value, now, transitions);
        this.#states.set(rule.id, { state: 'firing', since: now, condition });
        state = 'firing';
        since = now;
      } else {
        this.#record(rule, 'inactive', 'pending', value, now, transitions);
        this.#states.set(rule.id, { state: 'pending', since: now, condition });
        state = 'pending';
        since = now;
      }
      if (state === 'firing') firing += 1;
      if (state === 'pending') pending += 1;
      alerts.push(
        Object.freeze({
          id: rule.id,
          metric: rule.metric,
          comparator: rule.comparator,
          threshold: rule.threshold,
          severity: rule.severity,
          for: rule.for,
          value,
          firing: state === 'firing',
          state,
          since,
        }),
      );
    }
    return Object.freeze({
      evaluatedAt: now,
      rules: alerts.length,
      firing,
      pending,
      alerts: Object.freeze(alerts),
      history: Object.freeze([...this.#history]),
      transitions: Object.freeze(transitions),
    });
  }

  #record(
    rule: WorkbenchOverviewAlertRule,
    from: WorkbenchOverviewAlertState,
    to: WorkbenchOverviewAlertState,
    value: number,
    at: number,
    transitions: WorkbenchOverviewAlertTransition[],
  ): void {
    const transition = Object.freeze({
      at,
      ruleId: rule.id,
      from,
      to,
      value,
      severity: rule.severity,
    });
    this.#history.push(transition);
    transitions.push(transition);
    if (this.#history.length > MAX_WORKBENCH_OVERVIEW_ALERT_HISTORY) {
      this.#history.shift();
    }
  }
}
