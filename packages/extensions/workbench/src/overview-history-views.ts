/**
 * Saved Workbench overview history views.
 *
 * A view is a named, relative preset for `GET /workbench/overview/history`:
 * an optional relative time range in milliseconds (`null` keeps every
 * retained sample), an optional bucket width (`null` keeps raw samples), a
 * bucket statistic, a point limit and creation/update timestamps. Views are
 * pure values parsed strictly so the persisted store and the HTTP routes never
 * apply a malformed preset. Ranges are relative so a saved view keeps working
 * as time advances.
 */
import { NovaError } from './errors.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
  MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
  WORKBENCH_OVERVIEW_HISTORY_AGGREGATES,
  type WorkbenchOverviewHistoryAggregate,
} from './overview.ts';

/** Largest number of saved views kept on one node. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS = 20;

/** Largest accepted view name length. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH = 64;

/** Smallest accepted relative view range in milliseconds. */
export const MIN_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS = 1_000;

/** Largest accepted relative view range in milliseconds (seven days). */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS = 604_800_000;

/** Query preset stored by a saved view. */
export interface WorkbenchOverviewHistoryViewPreset {
  /** Relative time range from the newest sample, or `null` for all retained samples. */
  readonly rangeMs: number | null;
  /** Bucket width in milliseconds, or `null` for raw samples. */
  readonly step: number | null;
  readonly aggregate: WorkbenchOverviewHistoryAggregate;
  readonly limit: number;
}

/** One named overview history view. */
export interface WorkbenchOverviewHistoryView extends WorkbenchOverviewHistoryViewPreset {
  readonly name: string;
  /** Epoch milliseconds when the view was first saved. */
  readonly createdAt: number;
  /** Epoch milliseconds of the most recent save. */
  readonly updatedAt: number;
}

const PRESET_KEYS: ReadonlySet<string> = new Set(['rangeMs', 'step', 'aggregate', 'limit']);
const VIEW_KEYS: ReadonlySet<string> = new Set([
  'name',
  'rangeMs',
  'step',
  'aggregate',
  'limit',
  'createdAt',
  'updatedAt',
]);
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is a valid saved view name. */
export function isWorkbenchOverviewHistoryViewName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH &&
    value === value.trim() &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

function parsePresetFields(
  value: Record<string, unknown>,
  path: string,
): WorkbenchOverviewHistoryViewPreset {
  const rawRange = value['rangeMs'];
  let rangeMs: number | null = null;
  if (rawRange !== undefined && rawRange !== null) {
    if (
      typeof rawRange !== 'number' ||
      !Number.isSafeInteger(rawRange) ||
      rawRange < MIN_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS ||
      rawRange > MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS
    ) {
      reject(
        `${path}.rangeMs must be an integer between ${MIN_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS} and ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS}`,
      );
    }
    rangeMs = rawRange;
  }
  const rawStep = value['step'];
  let step: number | null = null;
  if (rawStep !== undefined && rawStep !== null) {
    if (
      typeof rawStep !== 'number' ||
      !Number.isSafeInteger(rawStep) ||
      rawStep < MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS ||
      rawStep > MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS
    ) {
      reject(
        `${path}.step must be an integer between ${MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS} and ${MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS}`,
      );
    }
    step = rawStep;
  }
  const rawAggregate = value['aggregate'];
  let aggregate: WorkbenchOverviewHistoryAggregate = 'last';
  if (rawAggregate !== undefined) {
    if (
      typeof rawAggregate !== 'string' ||
      !(WORKBENCH_OVERVIEW_HISTORY_AGGREGATES as readonly string[]).includes(rawAggregate)
    ) {
      reject(`${path}.aggregate must be one of ${WORKBENCH_OVERVIEW_HISTORY_AGGREGATES.join(', ')}`);
    }
    aggregate = rawAggregate as WorkbenchOverviewHistoryAggregate;
  }
  const rawLimit = value['limit'];
  let limit = DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT;
  if (rawLimit !== undefined) {
    if (
      typeof rawLimit !== 'number' ||
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 1 ||
      rawLimit > MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT
    ) {
      reject(`${path}.limit must be an integer between 1 and ${MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT}`);
    }
    limit = rawLimit;
  }
  return Object.freeze({ rangeMs, step, aggregate, limit });
}

/**
 * Parse a save body into a frozen preset. Every field is optional: missing
 * `rangeMs`/`step` mean "all samples"/"raw", missing `aggregate` defaults to
 * `last` and missing `limit` defaults to the history route default. Unknown
 * fields are rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewHistoryViewBody(
  value: unknown,
  path = 'body',
): WorkbenchOverviewHistoryViewPreset {
  if (!isRecord(value)) reject(`${path} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (!PRESET_KEYS.has(key)) reject(`${path}.${key} is not a recognised view field`);
  }
  return parsePresetFields(value, path);
}

/**
 * Parse one persisted view, rejecting unknown keys, malformed names,
 * non-integer timestamps and timestamps that move backwards.
 */
export function parseWorkbenchOverviewHistoryView(
  value: unknown,
  path = 'view',
): WorkbenchOverviewHistoryView {
  if (!isRecord(value)) reject(`${path} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (!VIEW_KEYS.has(key)) reject(`${path}.${key} is not a recognised view field`);
  }
  const name = value['name'];
  if (!isWorkbenchOverviewHistoryViewName(name)) {
    reject(
      `${path}.name must be a non-empty string of at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH} printable characters without surrounding whitespace`,
    );
  }
  const createdAt = value['createdAt'];
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    reject(`${path}.createdAt must be a non-negative integer`);
  }
  const updatedAt = value['updatedAt'];
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < createdAt) {
    reject(`${path}.updatedAt must be an integer not before createdAt`);
  }
  const preset = parsePresetFields(value, path);
  return Object.freeze({
    name,
    rangeMs: preset.rangeMs,
    step: preset.step,
    aggregate: preset.aggregate,
    limit: preset.limit,
    createdAt,
    updatedAt,
  });
}

/**
 * Parse a persisted view list. Duplicate names and lists above the configured
 * cap raise 422 `E_VIEW_BAD_INPUT` with an indexed path.
 */
export function parseWorkbenchOverviewHistoryViews(
  value: unknown,
): readonly WorkbenchOverviewHistoryView[] {
  if (!Array.isArray(value)) reject('views must be an array');
  if (value.length > MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS) {
    reject(`at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS} overview history views are supported`);
  }
  const seen = new Set<string>();
  const views: WorkbenchOverviewHistoryView[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const view = parseWorkbenchOverviewHistoryView(value[index], `views[${index}]`);
    if (seen.has(view.name)) reject(`views[${index}].name must be unique`);
    seen.add(view.name);
    views.push(view);
  }
  return Object.freeze(views);
}
