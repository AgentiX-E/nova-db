/**
 * Saved Workbench overview history views.
 *
 * A view is a named, relative preset for `GET /workbench/overview/history`:
 * an optional relative time range in milliseconds (`null` keeps every
 * retained sample), an optional bucket width (`null` keeps raw samples), a
 * bucket statistic, a point limit, an owner, a visibility and
 * creation/update timestamps. Views are pure values parsed strictly so the
 * persisted store and the HTTP routes never apply a malformed preset. Ranges
 * are relative so a saved view keeps working as time advances.
 *
 * Visibility is either `shared` (every caller may read and list the view) or
 * `private` (only its owner may see it). The owner is the authenticated
 * principal that created a shared view or the principal that owns a private
 * view; it is `''` for attribution-free shared views.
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

/** Largest accepted owner and actor identifier length. */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH = 128;

/** Smallest accepted relative view range in milliseconds. */
export const MIN_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS = 1_000;

/** Largest accepted relative view range in milliseconds (seven days). */
export const MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_RANGE_MS = 604_800_000;

/** Accepted saved view visibilities. */
export const WORKBENCH_OVERVIEW_HISTORY_VIEW_VISIBILITIES = Object.freeze([
  'shared',
  'private',
] as const);

/** One saved view visibility. */
export type WorkbenchOverviewHistoryViewVisibility =
  (typeof WORKBENCH_OVERVIEW_HISTORY_VIEW_VISIBILITIES)[number];

/** Accepted saved view listing scopes. */
export const WORKBENCH_OVERVIEW_HISTORY_VIEW_SCOPES = Object.freeze([
  'all',
  'shared',
  'mine',
] as const);

/** One saved view listing scope. */
export type WorkbenchOverviewHistoryViewScope =
  (typeof WORKBENCH_OVERVIEW_HISTORY_VIEW_SCOPES)[number];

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
  /** Principal that created the view, or `''` for attribution-free shared views. */
  readonly owner: string;
  readonly visibility: WorkbenchOverviewHistoryViewVisibility;
  /** Epoch milliseconds when the view was first saved. */
  readonly createdAt: number;
  /** Epoch milliseconds of the most recent save. */
  readonly updatedAt: number;
}

/** Parsed save body: the query preset plus the requested visibility. */
export interface WorkbenchOverviewHistoryViewSave {
  readonly preset: WorkbenchOverviewHistoryViewPreset;
  /**
   * Requested visibility, or `null` when the body omits it. A missing
   * visibility keeps the existing view's visibility on overwrite and defaults
   * to `shared` on creation.
   */
  readonly visibility: WorkbenchOverviewHistoryViewVisibility | null;
}

const PRESET_KEYS: ReadonlySet<string> = new Set(['rangeMs', 'step', 'aggregate', 'limit']);
const VIEW_KEYS: ReadonlySet<string> = new Set([
  'name',
  'rangeMs',
  'step',
  'aggregate',
  'limit',
  'owner',
  'visibility',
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

/**
 * Whether `value` is a valid owner or actor identifier: `''` or a printable
 * string of at most {@link MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH}
 * characters without surrounding whitespace.
 */
export function isWorkbenchOverviewHistoryViewOwner(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH &&
    value === value.trim() &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  );
}

/** Whether `value` is one of the recorded saved view visibilities. */
export function isWorkbenchOverviewHistoryViewVisibility(
  value: unknown,
): value is WorkbenchOverviewHistoryViewVisibility {
  return (
    typeof value === 'string' &&
    (WORKBENCH_OVERVIEW_HISTORY_VIEW_VISIBILITIES as readonly string[]).includes(value)
  );
}

/**
 * Resolve the optional `scope` listing filter. Absent (`null` or `undefined`)
 * means `all`; anything outside {@link WORKBENCH_OVERVIEW_HISTORY_VIEW_SCOPES}
 * is rejected with 422 `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewHistoryViewScope(
  value: unknown,
): WorkbenchOverviewHistoryViewScope {
  if (value === null || value === undefined) return 'all';
  if (
    typeof value !== 'string' ||
    !(WORKBENCH_OVERVIEW_HISTORY_VIEW_SCOPES as readonly string[]).includes(value)
  ) {
    reject(`scope must be one of ${WORKBENCH_OVERVIEW_HISTORY_VIEW_SCOPES.join(', ')}`);
  }
  return value as WorkbenchOverviewHistoryViewScope;
}

/** Whether `principal` may read `view`. */
export function isWorkbenchOverviewHistoryViewVisibleTo(
  view: Pick<WorkbenchOverviewHistoryView, 'owner' | 'visibility'>,
  principal: string,
): boolean {
  if (view.visibility === 'shared') return true;
  return view.owner !== '' && view.owner === principal;
}

/**
 * Filter saved views to the ones `principal` may read, keeping the creation
 * order. `all` keeps every visible view, `shared` keeps only views visible to
 * every caller, and `mine` keeps only views attributed to `principal` (empty
 * when the caller is anonymous).
 */
export function filterWorkbenchOverviewHistoryViews(
  views: readonly WorkbenchOverviewHistoryView[],
  principal: string,
  scope: WorkbenchOverviewHistoryViewScope,
): readonly WorkbenchOverviewHistoryView[] {
  if (scope === 'shared') {
    return Object.freeze(views.filter((view) => view.visibility === 'shared'));
  }
  if (scope === 'mine') {
    if (principal === '') return Object.freeze([]);
    return Object.freeze(views.filter((view) => view.owner !== '' && view.owner === principal));
  }
  return Object.freeze(views.filter((view) => isWorkbenchOverviewHistoryViewVisibleTo(view, principal)));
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
 * Parse a save body into a frozen preset plus the requested visibility.
 * Every field is optional: missing `rangeMs`/`step` mean "all samples"/"raw",
 * missing `aggregate` defaults to `last`, missing `limit` defaults to the
 * history route default and missing `visibility` resolves to `null` so an
 * overwrite keeps the existing visibility (creation defaults to `shared`).
 * The owner is never accepted from the body: it is derived from the
 * authenticated principal. Unknown fields are rejected with 422
 * `E_VIEW_BAD_INPUT`.
 */
export function parseWorkbenchOverviewHistoryViewSave(
  value: unknown,
  path = 'body',
): WorkbenchOverviewHistoryViewSave {
  if (!isRecord(value)) reject(`${path} must be a JSON object`);
  for (const key of Object.keys(value)) {
    if (key === 'visibility') continue;
    if (!PRESET_KEYS.has(key)) reject(`${path}.${key} is not a recognised view field`);
  }
  let visibility: WorkbenchOverviewHistoryViewVisibility | null = null;
  if (Object.hasOwn(value, 'visibility')) {
    const rawVisibility = value['visibility'];
    if (!isWorkbenchOverviewHistoryViewVisibility(rawVisibility)) {
      reject(
        `${path}.visibility must be one of ${WORKBENCH_OVERVIEW_HISTORY_VIEW_VISIBILITIES.join(', ')}`,
      );
    }
    visibility = rawVisibility;
  }
  const preset = parsePresetFields(value, path);
  return Object.freeze({ preset, visibility });
}

/**
 * Parse one persisted view, rejecting unknown keys, malformed names, owners
 * with control characters, non-integer timestamps and timestamps that move
 * backwards. Missing `owner`/`visibility` default to `''`/`shared` so
 * documents written before views became attributable still load; a private
 * view without an owner is rejected.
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
  let owner = '';
  if (Object.hasOwn(value, 'owner')) {
    const rawOwner = value['owner'];
    if (!isWorkbenchOverviewHistoryViewOwner(rawOwner)) {
      reject(
        `${path}.owner must be a string of at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH} printable characters without surrounding whitespace`,
      );
    }
    owner = rawOwner;
  }
  let visibility: WorkbenchOverviewHistoryViewVisibility = 'shared';
  if (Object.hasOwn(value, 'visibility')) {
    const rawVisibility = value['visibility'];
    if (!isWorkbenchOverviewHistoryViewVisibility(rawVisibility)) {
      reject(
        `${path}.visibility must be one of ${WORKBENCH_OVERVIEW_HISTORY_VIEW_VISIBILITIES.join(', ')}`,
      );
    }
    visibility = rawVisibility;
  }
  if (visibility === 'private' && owner === '') {
    reject(`${path}.owner is required for private views`);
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
    owner,
    visibility,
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
