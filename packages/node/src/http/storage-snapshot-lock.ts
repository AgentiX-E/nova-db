/**
 * Snapshot immutability locks (WORM) and their pure evaluation helpers.
 *
 * A lock extends a snapshot's immutable window. While a snapshot is locked,
 * `DELETE /snapshots/{id}` is refused so the descriptor and its content
 * addressed objects stay restorable until the window elapses. Locks only ever
 * extend: requesting a shorter window keeps the existing deadline and reports
 * `extended: false`, which makes concurrent lock requests idempotent and
 * prevents an operator from shortening a retention commitment.
 *
 * The lock deadline is stored on the descriptor as an ISO timestamp
 * (`lockedUntil`, `null` when unlocked). Every helper validates its inputs
 * instead of trusting callers, so a malformed request is refused with
 * `E_VALIDATION_FAILED` before any state changes.
 */
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';

/** Longest single lock extension accepted, in seconds (10 years). */
export const SNAPSHOT_LOCK_MAX_SECONDS = 315_360_000;

/** Closed key set of a `POST /snapshots/{id}/lock` request body. */
export const SNAPSHOT_LOCK_BODY_KEYS = Object.freeze(['seconds'] as const);

/** Validated lock request. */
export interface SnapshotLockRequest {
  readonly seconds: number;
}

/** Result of extending a snapshot lock. */
export interface SnapshotLockOutcome {
  /** Effective deadline after the request, as an ISO timestamp. */
  readonly lockedUntil: string;
  /** Whether the request pushed the deadline later than it was before. */
  readonly extended: boolean;
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

/** Validate the closed `POST /snapshots/{id}/lock` request body. */
export function parseSnapshotLockBody(body: unknown): SnapshotLockRequest {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!(SNAPSHOT_LOCK_BODY_KEYS as readonly string[]).includes(key)) {
      invalid(`body.${key} is not a supported field`);
    }
  }
  const seconds = body['seconds'];
  if (
    typeof seconds !== 'number' ||
    !Number.isSafeInteger(seconds) ||
    seconds < 1 ||
    seconds > SNAPSHOT_LOCK_MAX_SECONDS
  ) {
    invalid(`body.seconds must be an integer in [1, ${SNAPSHOT_LOCK_MAX_SECONDS}]`);
  }
  return Object.freeze({ seconds });
}

/**
 * Compute the effective deadline of a lock request starting at `nowMs`. The
 * deadline is the later of the existing lock and `nowMs + seconds`, so a lock
 * never shortens and an already-longer window reports `extended: false`.
 */
export function nextSnapshotLockUntil(
  current: string | null,
  nowMs: number,
  seconds: number,
): SnapshotLockOutcome {
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1) {
    invalid('lock seconds must be a positive safe integer');
  }
  if (!Number.isFinite(nowMs)) invalid('lock clock must be a finite millisecond value');
  let existingMs = 0;
  if (current !== null) {
    existingMs = Date.parse(current);
    if (!Number.isFinite(existingMs)) {
      invalid('current lockedUntil must be an ISO timestamp');
    }
  }
  const requestedMs = nowMs + seconds * 1000;
  const effectiveMs = Math.max(existingMs, requestedMs);
  return Object.freeze({
    lockedUntil: new Date(effectiveMs).toISOString(),
    extended: effectiveMs > existingMs,
  });
}

/** Whether a lock deadline is still in the future at `nowMs`. */
export function isSnapshotLocked(lockedUntil: string | null, nowMs: number): boolean {
  if (lockedUntil === null) return false;
  const untilMs = Date.parse(lockedUntil);
  if (!Number.isFinite(untilMs)) invalid('lockedUntil must be an ISO timestamp');
  return untilMs > nowMs;
}
