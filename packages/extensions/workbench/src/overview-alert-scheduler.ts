/**
 * Workbench overview alert delivery scheduling: deterministic retry jitter and
 * scheduler interval bounds.
 *
 * Everything in this module is pure. A retry of one delivery adds a jitter
 * offset derived from the delivery key and attempt number so replicas that
 * share the same alert history spread their retries instead of synchronising
 * on the same millisecond. Identical inputs always produce identical delays,
 * which keeps persisted retry schedules reproducible across restarts. The
 * timed scheduler itself lives in the node package.
 */
import { NovaError } from './errors.ts';

/** Smallest accepted background delivery scheduler interval in ms. */
export const MIN_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS = 10;

/** Largest accepted background delivery scheduler interval in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS = 3_600_000;

/** Default background delivery scheduler interval in ms. */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_SCHEDULER_INTERVAL_MS = 5_000;

/** Default retry jitter ceiling in ms (jitter is disabled by default). */
export const DEFAULT_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS = 0;

/** Largest accepted retry jitter ceiling in ms. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS = 60_000;

/** Inputs of {@link workbenchOverviewAlertRetryDelayMs}. */
export interface WorkbenchOverviewAlertRetryDelayInput {
  /** Attempt number about to be scheduled; the first failure schedules attempt 2. */
  readonly attempts: number;
  /** First retry delay in ms before exponential growth. */
  readonly baseDelayMs: number;
  /** Upper bound of the retry delay in ms, including jitter. */
  readonly maxDelayMs: number;
  /** Jitter ceiling in ms; `0` disables jitter. */
  readonly jitterMs: number;
  /** Stable key seeding the deterministic jitter (delivery id and attempt). */
  readonly key: string;
}

function reject(detail: string): never {
  throw new NovaError('E_VIEW_BAD_INPUT', detail);
}

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * Deterministic jitter offset in `[0, jitterMs]` derived from `key` with FNV-1a
 * over its UTF-16 code units. Returns `0` when `jitterMs` is `0`. Rejects
 * non-string or empty keys and non-integer or out-of-range jitter ceilings
 * with 422 `E_VIEW_BAD_INPUT`.
 */
export function workbenchOverviewAlertJitterMs(key: string, jitterMs: number): number {
  if (typeof key !== 'string' || key.length === 0) {
    reject('jitter key must be a non-empty string');
  }
  if (!isBoundedInteger(jitterMs, 0, MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS)) {
    reject(
      `jitterMs must be an integer between 0 and ${MAX_WORKBENCH_OVERVIEW_ALERT_RETRY_JITTER_MS}`,
    );
  }
  if (jitterMs === 0) return 0;
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % (jitterMs + 1);
}

/**
 * Delay before the next delivery attempt: the exponential backoff
 * `min(baseDelayMs * 2 ** (attempts - 1), maxDelayMs)` plus a deterministic
 * jitter offset derived from `key`, capped at `maxDelayMs`. Rejects invalid
 * budgets with 422 `E_VIEW_BAD_INPUT`.
 */
export function workbenchOverviewAlertRetryDelayMs(
  input: WorkbenchOverviewAlertRetryDelayInput,
): number {
  const { attempts, baseDelayMs, maxDelayMs, jitterMs, key } = input;
  if (!isBoundedInteger(attempts, 1, Number.MAX_SAFE_INTEGER)) {
    reject('attempts must be a positive safe integer');
  }
  if (!isBoundedInteger(baseDelayMs, 1, Number.MAX_SAFE_INTEGER)) {
    reject('baseDelayMs must be a positive safe integer');
  }
  if (!isBoundedInteger(maxDelayMs, baseDelayMs, Number.MAX_SAFE_INTEGER)) {
    reject('maxDelayMs must be a safe integer no smaller than baseDelayMs');
  }
  const exponential = Math.min(baseDelayMs * 2 ** (attempts - 1), maxDelayMs);
  const jitter = workbenchOverviewAlertJitterMs(key, jitterMs);
  return Math.min(exponential + jitter, maxDelayMs);
}
