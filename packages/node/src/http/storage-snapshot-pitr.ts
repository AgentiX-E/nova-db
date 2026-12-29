/**
 * Point-in-time recovery planning for archive snapshots.
 *
 * A restore request may carry an optional `targetLsn`. Without it the
 * snapshot document is restored verbatim. With it, the snapshot rows are
 * replayed forward through the committed write-ahead log up to the target
 * LSN: every `PUT_ITEM` and `DELETE_ITEM` mutation for the snapshot's tenant
 * and table whose record LSN falls in `(snapshotLsn, targetLsn]` is applied
 * in log order. The target must lie between the snapshot LSN and the
 * currently applied LSN; a target outside that window is refused without
 * touching live state.
 */
import type { StoredItem } from '@agentix-e/novadb-specs';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import type { WalRecord } from '../store/wal.ts';

/** Closed key set of a `POST /snapshots/{id}/restore` request body. */
export const SNAPSHOT_RESTORE_BODY_KEYS = Object.freeze(['targetLsn'] as const);

/** Validated restore request; `null` restores the snapshot verbatim. */
export interface SnapshotRestoreRequest {
  readonly targetLsn: number | null;
}

/** Deterministic table rows reconstructed at a target LSN. */
export interface SnapshotPointInTimePlan {
  readonly entries: readonly StoredItem[];
  /** WAL records in range that mutated the snapshot's tenant and table. */
  readonly replayedRecords: number;
  /** Matching PUT and DELETE mutations applied from those records. */
  readonly appliedMutations: number;
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Validate the optional `POST /snapshots/{id}/restore` request body. */
export function parseSnapshotRestoreBody(body: unknown): SnapshotRestoreRequest {
  if (body === undefined) return Object.freeze({ targetLsn: null });
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!(SNAPSHOT_RESTORE_BODY_KEYS as readonly string[]).includes(key)) {
      invalid(`body.${key} is not a supported field`);
    }
  }
  const raw = body['targetLsn'];
  if (raw === undefined || raw === null) return Object.freeze({ targetLsn: null });
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    invalid('body.targetLsn must be a non-negative safe integer');
  }
  return Object.freeze({ targetLsn: raw });
}

/**
 * Assert that a point-in-time target is reachable from `snapshotLsn` given
 * the currently applied `currentLsn`.
 */
export function assertSnapshotPitrTarget(
  targetLsn: number,
  snapshotLsn: number,
  currentLsn: number,
): void {
  if (
    !Number.isSafeInteger(targetLsn) ||
    targetLsn < snapshotLsn ||
    targetLsn > currentLsn
  ) {
    throw new NovaError(
      'E_SNAPSHOT_PITR_TARGET_INVALID',
      `target lsn ${String(targetLsn)} must be within [${snapshotLsn}, ${currentLsn}]`,
      { targetLsn, snapshotLsn, currentLsn },
    );
  }
}

/**
 * Replay committed WAL records after `snapshotLsn` up to `targetLsn` onto the
 * snapshot rows of one tenant table. Records and mutations for other tenants
 * or tables are ignored so a recovery never leaks unrelated state.
 */
export function planSnapshotPointInTime(
  entries: readonly StoredItem[],
  records: readonly WalRecord[],
  tenant: string,
  table: string,
  snapshotLsn: number,
  targetLsn: number,
): SnapshotPointInTimePlan {
  if (
    typeof snapshotLsn !== 'number' ||
    !Number.isSafeInteger(snapshotLsn) ||
    snapshotLsn < 0
  ) {
    invalid('snapshot lsn must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(targetLsn) || targetLsn < snapshotLsn) {
    throw new NovaError(
      'E_SNAPSHOT_PITR_TARGET_INVALID',
      `target lsn ${String(targetLsn)} must not precede snapshot lsn ${snapshotLsn}`,
      { targetLsn, snapshotLsn },
    );
  }
  const rows = new Map<string, StoredItem>();
  for (const entry of entries) rows.set(canonicalJson(entry.key), entry);
  let replayedRecords = 0;
  let appliedMutations = 0;
  for (const record of records) {
    if (record.lsn <= snapshotLsn || record.lsn > targetLsn) continue;
    const before = appliedMutations;
    for (const mutation of record.mutations) {
      if (mutation.type === 'PUT_ITEM') {
        if (mutation.tenant !== tenant || mutation.table !== table) continue;
        rows.set(
          canonicalJson(mutation.key),
          Object.freeze({
            key: mutation.key,
            value: mutation.value,
            version: mutation.version,
            lsn: record.lsn,
          }),
        );
        appliedMutations += 1;
      } else if (mutation.type === 'DELETE_ITEM') {
        if (mutation.tenant !== tenant || mutation.table !== table) continue;
        rows.delete(canonicalJson(mutation.key));
        appliedMutations += 1;
      }
    }
    if (appliedMutations > before) replayedRecords += 1;
  }
  return Object.freeze({
    entries: Object.freeze([...rows.values()]),
    replayedRecords,
    appliedMutations,
  });
}

/** Render a WAL decode or read failure as a NovaError. */
export function describeSnapshotPitrFailure(error: unknown): NovaError {
  return new NovaError(
    'E_SNAPSHOT_READ_FAILED',
    `point-in-time WAL could not be read: ${describeError(error)}`,
  );
}
