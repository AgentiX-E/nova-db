/**
 * Pure helpers behind the Workbench overview history chart.
 *
 * The browser maps pointer positions to ratios in `[0, 1]`, asks this module
 * which point a hover, brush or drill-down selection addresses and uses the
 * returned timestamps as server-side `since`/`until` bounds.
 */
import type { WorkbenchOverviewHistoryPoint } from './overview.ts';

/** Inclusive timestamp bounds of one brush selection. */
export interface WorkbenchOverviewHistoryBrush {
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly since: number;
  readonly until: number;
}

/** Clamp a chart pointer ratio to `[0, 1]`; `NaN` maps to zero. */
export function clampWorkbenchOverviewChartRatio(value: number): number {
  if (Number.isNaN(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Nearest point index for a pointer ratio. Returns `-1` for an empty series
 * and `0` when a single point is shown.
 */
export function workbenchOverviewHistoryChartIndex(count: number, ratio: number): number {
  if (!Number.isSafeInteger(count) || count <= 0) return -1;
  if (count === 1) return 0;
  return Math.round(clampWorkbenchOverviewChartRatio(ratio) * (count - 1));
}

/**
 * Turn a brush from `fromRatio` to `toRatio` into inclusive point indices and
 * timestamp bounds. Selections must span at least two distinct points with
 * different timestamps; reversed drags are normalized.
 */
export function brushWorkbenchOverviewHistory(
  points: readonly WorkbenchOverviewHistoryPoint[],
  fromRatio: number,
  toRatio: number,
): WorkbenchOverviewHistoryBrush | null {
  if (points.length < 2) return null;
  const first = workbenchOverviewHistoryChartIndex(points.length, fromRatio);
  const second = workbenchOverviewHistoryChartIndex(points.length, toRatio);
  if (first < 0 || second < 0 || first === second) return null;
  const fromIndex = Math.min(first, second);
  const toIndex = Math.max(first, second);
  const since = points[fromIndex]!.at;
  const until = points[toIndex]!.at;
  if (since === until) return null;
  return Object.freeze({ fromIndex, toIndex, since, until });
}

/**
 * Inclusive server-side time window covering the bucket that produced an
 * aggregated point for `step`, or `null` for an invalid step.
 */
export function workbenchOverviewHistoryBucketWindow(
  point: Pick<WorkbenchOverviewHistoryPoint, 'at'>,
  step: number,
): { readonly since: number; readonly until: number } | null {
  if (!Number.isSafeInteger(step) || step <= 0) return null;
  const since = Math.floor(point.at / step) * step;
  return Object.freeze({ since, until: since + step - 1 });
}
