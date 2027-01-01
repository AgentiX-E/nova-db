/**
 * Overview history retention range parsing, range removal and portable export.
 *
 * Operators bound the local overview history ring by deleting samples inside an
 * inclusive epoch-millisecond window and download the retained samples as a
 * deterministic schema 1 JSON document. Everything in this module is pure: the
 * gateway parses and validates query parameters, the node store removes samples
 * and appends its counters to the exported document, and no evaluation or
 * transport logic lives here.
 */
import { NovaError } from './errors.ts';
import { parseWorkbenchOverview, type WorkbenchOverviewSample } from './overview.ts';

/** Schema version written to exported overview history documents. */
export const WORKBENCH_OVERVIEW_HISTORY_EXPORT_SCHEMA = 1;

/** Prefix of the attachment filename offered for an exported history. */
export const WORKBENCH_OVERVIEW_HISTORY_EXPORT_PREFIX = 'overview-history-';

/** Content type of an exported overview history document. */
export const WORKBENCH_OVERVIEW_HISTORY_EXPORT_CONTENT_TYPE = 'application/json; charset=utf-8';

/** Inclusive epoch-millisecond retention window; `null` leaves that side open. */
export interface WorkbenchOverviewHistoryRange {
  /** Inclusive lower bound, or `null` when no lower bound was supplied. */
  readonly since: number | null;
  /** Inclusive upper bound, or `null` when no upper bound was supplied. */
  readonly until: number | null;
}

/** Accounted subset of samples plus the number removed from the ring. */
export interface WorkbenchOverviewHistoryRemoval {
  /** Samples kept in original ascending order. */
  readonly kept: WorkbenchOverviewSample[];
  /** Number of samples outside the range that were removed. */
  readonly removed: number;
}

/** Inputs of one exported overview history document. */
export interface WorkbenchOverviewHistoryExportInput {
  /** Samples included in the document, in ascending timestamp order. */
  readonly samples: readonly WorkbenchOverviewSample[];
  /** Samples recorded by the node since it started, including evicted ones. */
  readonly total: number;
  /** Samples evicted by the bounded ring. */
  readonly dropped: number;
  /** Samples previously deleted through a retention range. */
  readonly removed: number;
  /** Inclusive window applied when selecting `samples`. */
  readonly range: WorkbenchOverviewHistoryRange;
  /** Export timestamp in epoch milliseconds. */
  readonly exportedAt: number;
}

const MAX_EXPORT_TIMESTAMP_MS = 8_640_000_000_000_000;

function parseBound(raw: string | null, name: string): number | null {
  if (raw === null) return null;
  if (!/^[0-9]+$/.test(raw)) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be an epoch millisecond timestamp`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be an epoch millisecond timestamp`);
  }
  return value;
}

function buildRange(
  since: number | null,
  until: number | null,
  requireBound: boolean,
): WorkbenchOverviewHistoryRange {
  if (requireBound && since === null && until === null) {
    throw new NovaError(
      'E_VIEW_BAD_INPUT',
      'overview history deletion requires since and/or until',
    );
  }
  if (since !== null && until !== null && since > until) {
    throw new NovaError('E_VIEW_BAD_INPUT', 'since must not be greater than until');
  }
  return Object.freeze({ since, until });
}

/**
 * Parse a `DELETE /workbench/overview/history` query. `since` and `until` are
 * optional non-negative safe-integer epoch milliseconds; at least one bound is
 * required so a bare delete can never wipe the whole ring by accident, and an
 * inverted window is rejected.
 */
export function parseWorkbenchOverviewHistoryDeleteRange(url: URL): WorkbenchOverviewHistoryRange {
  return buildRange(
    parseBound(url.searchParams.get('since'), 'since'),
    parseBound(url.searchParams.get('until'), 'until'),
    true,
  );
}

/**
 * Parse the optional `dryRun` flag of a `DELETE /workbench/overview/history`
 * query. Absent resolves to `false`; only the exact strings `true` and `false`
 * are accepted and anything else is rejected with 422 `E_VIEW_BAD_INPUT` so a
 * typo can never silently turn a preview into a destructive deletion.
 */
export function parseWorkbenchOverviewHistoryDryRun(url: URL): boolean {
  const raw = url.searchParams.get('dryRun');
  if (raw === null) return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new NovaError('E_VIEW_BAD_INPUT', "dryRun must be 'true' or 'false'");
}

/**
 * Parse a `GET /workbench/overview/history/export` query. Both bounds are
 * optional, so an export without bounds covers every retained sample; invalid
 * or inverted bounds are rejected.
 */
export function parseWorkbenchOverviewHistoryExportRange(url: URL): WorkbenchOverviewHistoryRange {
  return buildRange(
    parseBound(url.searchParams.get('since'), 'since'),
    parseBound(url.searchParams.get('until'), 'until'),
    false,
  );
}

function assertBound(value: number | null, name: string): void {
  if (value === null) return;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer epoch millisecond bound`);
  }
}

/** Re-validate a constructed range; throws `RangeError` on invalid bounds. */
export function validateWorkbenchOverviewHistoryRange(
  range: WorkbenchOverviewHistoryRange,
): WorkbenchOverviewHistoryRange {
  assertBound(range.since, 'since');
  assertBound(range.until, 'until');
  if (range.since !== null && range.until !== null && range.since > range.until) {
    throw new RangeError('since must not be greater than until');
  }
  return range;
}

function inRange(at: number, range: WorkbenchOverviewHistoryRange): boolean {
  return (
    (range.since === null || at >= range.since) && (range.until === null || at <= range.until)
  );
}

/**
 * Select the samples inside the inclusive range, preserving their order. The
 * range is validated first so a direct caller never silently exports an
 * inverted or non-integer window.
 */
export function selectWorkbenchOverviewHistorySamples(
  samples: readonly WorkbenchOverviewSample[],
  range: WorkbenchOverviewHistoryRange,
): WorkbenchOverviewSample[] {
  const validated = validateWorkbenchOverviewHistoryRange(range);
  return samples.filter((sample) => inRange(sample.at, validated));
}

/**
 * Split samples into the ones kept and the number removed for one retention
 * range. Kept samples keep their ascending order and identity.
 */
export function removeWorkbenchOverviewHistorySamples(
  samples: readonly WorkbenchOverviewSample[],
  range: WorkbenchOverviewHistoryRange,
): WorkbenchOverviewHistoryRemoval {
  const kept = samples.filter(
    (sample) => !inRange(sample.at, validateWorkbenchOverviewHistoryRange(range)),
  );
  return Object.freeze({ kept, removed: samples.length - kept.length });
}

function assertCount(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/**
 * Render a deterministic schema 1 export document:
 * `{schema, exportedAt, range, total, dropped, removed, count, samples}`.
 * Samples must be valid overview samples in non-decreasing timestamp order and
 * the accounted counters must not exceed `total`; any violation throws
 * `RangeError` so a malformed document can never leave the node.
 */
export function formatWorkbenchOverviewHistoryExport(
  input: WorkbenchOverviewHistoryExportInput,
): string {
  const range = validateWorkbenchOverviewHistoryRange(input.range);
  if (
    !Number.isSafeInteger(input.exportedAt) ||
    input.exportedAt < 0 ||
    input.exportedAt > MAX_EXPORT_TIMESTAMP_MS
  ) {
    throw new RangeError('exportedAt must be a valid epoch millisecond timestamp');
  }
  assertCount(input.total, 'total');
  assertCount(input.dropped, 'dropped');
  assertCount(input.removed, 'removed');
  if (input.samples.length > input.total) {
    throw new RangeError('samples cannot exceed total');
  }
  if (input.dropped + input.removed + input.samples.length > input.total) {
    throw new RangeError('dropped and removed samples must fit within total');
  }
  const samples: WorkbenchOverviewSample[] = [];
  let previousAt = -1;
  for (const entry of input.samples) {
    if (
      typeof entry.at !== 'number' ||
      !Number.isSafeInteger(entry.at) ||
      entry.at < 0 ||
      entry.at < previousAt
    ) {
      throw new RangeError('samples must have non-decreasing non-negative timestamps');
    }
    const overview = parseWorkbenchOverview(entry.overview);
    if (overview === null) {
      throw new RangeError('samples must carry valid overview snapshots');
    }
    samples.push(Object.freeze({ at: entry.at, overview }));
    previousAt = entry.at;
  }
  return JSON.stringify({
    schema: WORKBENCH_OVERVIEW_HISTORY_EXPORT_SCHEMA,
    exportedAt: new Date(input.exportedAt).toISOString(),
    range: { since: range.since, until: range.until },
    total: input.total,
    dropped: input.dropped,
    removed: input.removed,
    count: samples.length,
    samples,
  });
}

/**
 * Derive the attachment filename for one export timestamp:
 * `overview-history-<compact ISO timestamp>.json`. Colon and dot characters
 * are replaced with dashes so the name is portable across file systems.
 */
export function workbenchOverviewHistoryExportFilename(exportedAt: number): string {
  if (
    !Number.isSafeInteger(exportedAt) ||
    exportedAt < 0 ||
    exportedAt > MAX_EXPORT_TIMESTAMP_MS
  ) {
    throw new RangeError('exportedAt must be a valid epoch millisecond timestamp');
  }
  const compact = new Date(exportedAt).toISOString().replace(/[:.]/g, '-');
  return `${WORKBENCH_OVERVIEW_HISTORY_EXPORT_PREFIX}${compact}.json`;
}
