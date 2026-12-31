/**
 * Bidirectional replication of a keyed object-manifest register with
 * deterministic conflict detection and resolution.
 *
 * Every node keeps one register entry per `(target, key)`: the winning
 * version of an object manifest, stamped by the hybrid logical cluster clock
 * together with the causal floor the writer had observed when it wrote. Two
 * registers exchange their winning entries over HTTP in either direction.
 *
 * Merging is a join-semilattice keyed by the total version order
 * `(stamp, floor, payload)`: identical versions are ignored, a version whose
 * floor covers the other version's stamp is a causal overwrite and resolves
 * silently, and two concurrent versions with the same payload converge on the
 * newer metadata without a conflict. Concurrent versions whose payloads
 * differ are a real conflict: the winner is chosen deterministically by stamp
 * (or, for a corrupted pair that reuses one stamp, by payload digest), the
 * resolution is appended to a bounded conflict log and the loser never
 * replaces the winner. Because the winner only ever moves forward in that
 * total order, both nodes converge to the same register after exchanging
 * entries in any order or multiplicity, and the merge is idempotent.
 *
 * Every accepted batch is folded into the local cluster clock so a later
 * local write causally dominates what the node has already merged. The
 * register and its conflict log persist to one JSON document
 * (`cluster-replication.json`, schema 1) written atomically before the
 * in-memory state changes; a failed write answers
 * `E_CLUSTER_REPLICATION_STATE_FAILED` and leaves memory untouched. A
 * missing, damaged or foreign document is ignored and the register starts
 * empty. The ledger is single-writer within one node process.
 *
 * The register retains at most `capacity` entries; evicting an entry drops its
 * revision from the change feed forever. The highest evicted revision is kept
 * as the retained floor: a change cursor below it reports
 * `E_CLUSTER_REPLICATION_CURSOR_EXPIRED` (`410 Gone`) with the current cursor
 * and epoch so a lagging peer knows to reconcile from a full export instead of
 * silently missing entries. Fresh registers and documents written before the
 * bound existed keep a floor of zero.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  CLUSTER_CLOCK_NODE_ID_PATTERN,
  ClusterClock,
  compareClusterClockStamps,
  formatClusterClockStamp,
  parseClusterClockStamp,
  type ClusterClockStamp,
} from './cluster-clock.ts';

/** Default replication register state file name under `dataDir`. */
export const CLUSTER_REPLICATION_FILE = 'cluster-replication.json';

/** Schema version written into the replication state document. */
export const CLUSTER_REPLICATION_SCHEMA = 1;

/** Closed set of supported `clusterReplication` option names. */
export const CLUSTER_REPLICATION_OPTION_KEYS: ReadonlySet<string> = new Set([
  'stateFile',
  'capacity',
  'conflictCapacity',
  'now',
]);

/** Pattern of an object namespace identifier held in the register. */
export const CLUSTER_REPLICATION_TARGET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Largest accepted object key length in characters. */
export const CLUSTER_REPLICATION_KEY_MAX_LENGTH = 1024;

/** Pattern of a lowercase SHA-256 digest of a stored payload. */
export const CLUSTER_REPLICATION_SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Pattern of a conflict identifier issued by the conflict log. */
export const CLUSTER_REPLICATION_CONFLICT_ID_PATTERN = /^c[1-9][0-9]{0,15}$/;

/** Default retained register entries. */
export const DEFAULT_CLUSTER_REPLICATION_CAPACITY = 256;

/** Smallest retained register entries. */
export const MIN_CLUSTER_REPLICATION_CAPACITY = 1;

/** Largest retained register entries. */
export const MAX_CLUSTER_REPLICATION_CAPACITY = 4_096;

/** Default retained conflict records. */
export const DEFAULT_CLUSTER_REPLICATION_CONFLICT_CAPACITY = 128;

/** Smallest retained conflict records. */
export const MIN_CLUSTER_REPLICATION_CONFLICT_CAPACITY = 1;

/** Largest retained conflict records. */
export const MAX_CLUSTER_REPLICATION_CONFLICT_CAPACITY = 1_024;

/** Largest number of remote entries one merge request may carry. */
export const MAX_CLUSTER_REPLICATION_MERGE_RECORDS = 512;

/** Closed set of fields accepted by `POST /cluster/replication/records`. */
export const CLUSTER_REPLICATION_WRITE_BODY_KEYS: ReadonlySet<string> = new Set([
  'target',
  'key',
  'sha256',
  'size',
  'deleted',
]);

/** Closed set of fields accepted by `POST /cluster/replication/merge`. */
export const CLUSTER_REPLICATION_MERGE_BODY_KEYS: ReadonlySet<string> = new Set([
  'peerId',
  'records',
]);

/** Closed set of fields of one replicated register entry. */
export const CLUSTER_REPLICATION_RECORD_KEYS: ReadonlySet<string> = new Set([
  'target',
  'key',
  'sha256',
  'size',
  'deleted',
  'origin',
  'stamp',
  'floor',
]);

/** Closed set of query parameters of `GET /cluster/replication/records`. */
export const CLUSTER_REPLICATION_LIST_QUERY_KEYS: ReadonlySet<string> = new Set([
  'target',
  'prefix',
  'limit',
]);

/** Closed set of query parameters of `GET /cluster/replication/conflicts`. */
export const CLUSTER_REPLICATION_CONFLICT_QUERY_KEYS: ReadonlySet<string> = new Set([
  'target',
  'key',
  'limit',
]);

/** Closed set of query parameters of `GET /cluster/replication/changes`. */
export const CLUSTER_REPLICATION_CHANGES_QUERY_KEYS: ReadonlySet<string> = new Set([
  'since',
  'target',
  'prefix',
  'limit',
]);

/** Pattern of the opaque ledger epoch attached to every change cursor. */
export const CLUSTER_REPLICATION_EPOCH_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Closed set of fields accepted by `POST /cluster/replication/conflicts/:id/resolve`. */
export const CLUSTER_REPLICATION_RESOLVE_BODY_KEYS: ReadonlySet<string> = new Set(['decision']);

/** Closed set of reviewer decisions accepted when resolving a conflict. */
export const CLUSTER_REPLICATION_RESOLVE_DECISIONS = ['winner', 'loser'] as const;

/** Default page size of register and conflict listings. */
export const DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT = 100;

/** Largest accepted page size of register and conflict listings. */
export const MAX_CLUSTER_REPLICATION_LIST_LIMIT = 500;

/** Default page size of conflict listings. */
export const DEFAULT_CLUSTER_REPLICATION_CONFLICT_LIMIT = 100;

/** How a concurrent conflict was resolved. */
export type ClusterReplicationConflictRule = 'stamp' | 'digest';

/** Reviewer decision recorded for one conflict. */
export type ClusterReplicationResolveDecision = (typeof CLUSTER_REPLICATION_RESOLVE_DECISIONS)[number];

const UNSAFE_KEY_CHARACTERS = /[\u0000-\u001f\u007f\\]/;
const RECORD_KEY_SEPARATOR = '\u0000';

/** One replicated register entry as exchanged over HTTP and persisted. */
export interface ClusterReplicationRecord {
  /** Object namespace the key belongs to. */
  readonly target: string;
  /** Object key inside the namespace. */
  readonly key: string;
  /** Lowercase SHA-256 digest of the payload, or `null` for a tombstone. */
  readonly sha256: string | null;
  /** Byte length of the payload; `0` for a tombstone. */
  readonly size: number;
  /** Whether the entry is a deletion tombstone. */
  readonly deleted: boolean;
  /** Node that wrote this version. */
  readonly origin: string;
  /** Cluster clock stamp of the write. */
  readonly stamp: string;
  /** Causal floor observed by the writer just before the write. */
  readonly floor: string;
}

/** The version metadata of one replica inside a conflict record. */
export interface ClusterReplicationVersion {
  readonly origin: string;
  readonly stamp: string;
  readonly sha256: string | null;
  readonly size: number;
  readonly deleted: boolean;
}

/** One recorded concurrent conflict and its deterministic resolution. */
export interface ClusterReplicationConflict {
  readonly id: string;
  readonly target: string;
  readonly key: string;
  readonly winner: ClusterReplicationVersion;
  readonly loser: ClusterReplicationVersion;
  readonly rule: ClusterReplicationConflictRule;
  /** Resolution instant as an ISO-8601 UTC timestamp. */
  readonly at: string;
}

/** One audited human decision that settled a recorded conflict. */
export interface ClusterReplicationResolution {
  readonly id: string;
  readonly target: string;
  readonly key: string;
  readonly winner: ClusterReplicationVersion;
  readonly loser: ClusterReplicationVersion;
  readonly rule: ClusterReplicationConflictRule;
  /** Instant the conflict was recorded as an ISO-8601 UTC timestamp. */
  readonly at: string;
  /** Reviewer decision: keep the deterministic winner or adopt the loser payload. */
  readonly decision: ClusterReplicationResolveDecision;
  /** Principal that recorded the decision, or `null` when unattributed. */
  readonly resolvedBy: string | null;
  /** Instant the decision was recorded as an ISO-8601 UTC timestamp. */
  readonly resolvedAt: string;
}

/** Configuration accepted under the `clusterReplication` server option. */
export interface ClusterReplicationOptions {
  /** JSON file persisting the register; `null` keeps it in memory only. */
  readonly stateFile?: string | null;
  /** Retained register entries; defaults to 256 and at most 4096. */
  readonly capacity?: number;
  /** Retained conflict records; defaults to 128 and at most 1024. */
  readonly conflictCapacity?: number;
  /** Physical clock used for conflict timestamps; defaults to `Date.now`. */
  readonly now?: (() => number) | null;
}

/** Validated `clusterReplication` settings with every default resolved. */
export interface ResolvedClusterReplicationOptions {
  readonly stateFile: string | null;
  readonly capacity: number;
  readonly conflictCapacity: number;
  readonly now: (() => number) | null;
}

/** Options building one `ClusterReplicationLedger`. */
export interface ClusterReplicationLedgerOptions {
  /** Cluster clock stamping local writes and resolving node identity. */
  readonly clock: ClusterClock;
  /** JSON file persisting the register; omitted or `null` keeps memory only. */
  readonly stateFile?: string | null;
  /** Retained register entries; defaults to `DEFAULT_CLUSTER_REPLICATION_CAPACITY`. */
  readonly capacity?: number;
  /** Retained conflict records; defaults to `DEFAULT_CLUSTER_REPLICATION_CONFLICT_CAPACITY`. */
  readonly conflictCapacity?: number;
  /** Physical clock used for conflict timestamps; defaults to `Date.now`. */
  readonly now?: (() => number) | null;
}

/** Request resolved by `parseClusterReplicationWriteBody`. */
export interface ClusterReplicationWriteRequest {
  readonly target: string;
  readonly key: string;
  readonly sha256: string | null;
  readonly size: number;
  readonly deleted: boolean;
}

/** Request resolved by `parseClusterReplicationMergeBody`. */
export interface ClusterReplicationMergeRequest {
  readonly peerId: string;
  readonly records: readonly ClusterReplicationRecord[];
}

/** Result of a local write into the register. */
export interface ClusterReplicationWriteResult {
  /** Winning register entry of the written key. */
  readonly record: ClusterReplicationRecord;
  /** Conflict recorded by this write, or `null` when it resolved causally. */
  readonly conflict: ClusterReplicationConflict | null;
  /** Total register entries retained after the write. */
  readonly records: number;
  /** Total conflict records retained after the write. */
  readonly conflicts: number;
}

/** Result of merging one remote register export. */
export interface ClusterReplicationMergeResult {
  /** Peer identifier echoed from the request. */
  readonly peerId: string;
  /** Number of remote entries accepted by validation. */
  readonly accepted: number;
  /** Remote entries that advanced the stored winner of their key. */
  readonly applied: number;
  /** Remote entries that left the stored winner unchanged. */
  readonly unchanged: number;
  /** Identifiers of conflicts newly recorded by this merge. */
  readonly conflicts: readonly string[];
  /** Total register entries retained after the merge. */
  readonly records: number;
  /** Total conflict records retained after the merge. */
  readonly totalConflicts: number;
}

/** Query of `GET /cluster/replication/records`. */
export interface ClusterReplicationListOptions {
  readonly target: string | null;
  readonly prefix: string | null;
  readonly limit: number;
}

/** One page of register entries sorted by `target` then `key`. */
export interface ClusterReplicationListResult {
  readonly records: readonly ClusterReplicationRecord[];
  readonly total: number;
}

/** One changed register entry stamped with its ledger revision. */
export interface ClusterReplicationChangeRecord extends ClusterReplicationRecord {
  /** Monotonically increasing revision allocated when the entry last changed. */
  readonly revision: number;
}

/** Query of `GET /cluster/replication/changes`. */
export interface ClusterReplicationChangesOptions {
  readonly since: number;
  readonly target: string | null;
  readonly prefix: string | null;
  readonly limit: number;
}

/** One page of the incremental register change feed. */
export interface ClusterReplicationChangesResult {
  /** Node that owns the register. */
  readonly nodeId: string;
  /** Opaque epoch regenerated whenever the register restarts from empty state. */
  readonly epoch: string;
  /** Requested cursor echoed back. */
  readonly since: number;
  /** Highest revision currently allocated in the register. */
  readonly cursor: number;
  /**
   * Oldest cursor from which a complete incremental read is still possible.
   * Any `since` below this bound has lost evicted revisions and is rejected
   * with `E_CLUSTER_REPLICATION_CURSOR_EXPIRED`.
   */
  readonly retainedFrom: number;
  /** Cursor to pass as `since` to continue reading without losing entries. */
  readonly nextSince: number;
  /** Whether more matching entries remain after this page. */
  readonly hasMore: boolean;
  /** Total retained entries whose revision is above `since`. */
  readonly total: number;
  readonly records: readonly ClusterReplicationChangeRecord[];
}

/** Full register export consumed by a peer's merge. */
export interface ClusterReplicationExportResult {
  readonly nodeId: string;
  readonly records: readonly ClusterReplicationRecord[];
}

/** Point-in-time counters of one replication register used by metrics export. */
export interface ClusterReplicationLedgerStats {
  /** Node that owns the register. */
  readonly nodeId: string;
  /** Retained register entries. */
  readonly records: number;
  /** Sum of `size` across retained register entries. */
  readonly bytes: number;
  /** Configured retention bound of the register. */
  readonly capacity: number;
  /** Retained active conflict records. */
  readonly conflicts: number;
  /** Retained audited resolution records. */
  readonly resolutions: number;
  /** Highest revision allocated so far, or `0` for an empty register. */
  readonly revision: number;
  /**
   * Highest evicted revision, or `0` while every revision is still derivable.
   * A change cursor below this bound is expired and must resynchronize from a
   * full export instead of an incremental page.
   */
  readonly retainedFrom: number;
  /** Opaque epoch regenerated whenever the register restarts from empty state. */
  readonly epoch: string;
}

/** Per-target retained counters of one replication register. */
export interface ClusterReplicationTargetStats {
  /** Replication target name. */
  readonly target: string;
  /** Retained register entries stored under the target. */
  readonly records: number;
  /** Sum of `size` across retained entries stored under the target. */
  readonly bytes: number;
}

/** Query of `GET /cluster/replication/conflicts`. */
export interface ClusterReplicationConflictQuery {
  readonly target: string | null;
  readonly key: string | null;
  readonly limit: number;
}

/** One page of conflicts, newest first. */
export interface ClusterReplicationConflictResult {
  readonly conflicts: readonly ClusterReplicationConflict[];
  readonly total: number;
}

/** Request resolved by `parseClusterReplicationResolveBody`. */
export interface ClusterReplicationResolveRequest {
  readonly decision: ClusterReplicationResolveDecision;
}

/** Result of recording a human decision for one conflict. */
export interface ClusterReplicationResolveResult {
  /** Audited resolution appended to the resolution log. */
  readonly resolution: ClusterReplicationResolution;
  /** Register entry stored for the conflict key after the decision, or `null` when absent. */
  readonly record: ClusterReplicationRecord | null;
  /** Total register entries retained after the decision. */
  readonly records: number;
  /** Total active conflicts retained after the decision. */
  readonly conflicts: number;
  /** Total resolutions retained after the decision. */
  readonly resolutions: number;
}

/** One page of resolutions, newest first. */
export interface ClusterReplicationResolutionResult {
  readonly resolutions: readonly ClusterReplicationResolution[];
  readonly total: number;
}

interface RecordResolution {
  readonly winner: ClusterReplicationRecord;
  readonly applied: boolean;
  readonly conflict: {
    readonly winner: ClusterReplicationRecord;
    readonly loser: ClusterReplicationRecord;
    readonly rule: ClusterReplicationConflictRule;
  } | null;
}

interface IngestOutcome {
  readonly applied: number;
  readonly created: readonly ClusterReplicationConflict[];
  readonly records: number;
  readonly conflicts: number;
}

function isValidKey(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= CLUSTER_REPLICATION_KEY_MAX_LENGTH &&
    !UNSAFE_KEY_CHARACTERS.test(value)
  );
}

function recordKey(target: string, key: string): string {
  return `${target}${RECORD_KEY_SEPARATOR}${key}`;
}

function stampOf(text: string): ClusterClockStamp {
  return parseClusterClockStamp(text) as ClusterClockStamp;
}

function compareStamps(left: string, right: string): number {
  return compareClusterClockStamps(stampOf(left), stampOf(right));
}

function versionOf(record: ClusterReplicationRecord): ClusterReplicationVersion {
  return Object.freeze({
    origin: record.origin,
    stamp: record.stamp,
    sha256: record.sha256,
    size: record.size,
    deleted: record.deleted,
  });
}

function comparePayload(
  left: { readonly sha256: string | null; readonly size: number },
  right: { readonly sha256: string | null; readonly size: number },
): number {
  const leftHash = left.sha256 ?? '';
  const rightHash = right.sha256 ?? '';
  if (leftHash !== rightHash) return leftHash < rightHash ? -1 : 1;
  return left.size < right.size ? -1 : 1;
}

function samePayload(left: ClusterReplicationRecord, right: ClusterReplicationRecord): boolean {
  return (
    left.deleted === right.deleted && left.sha256 === right.sha256 && left.size === right.size
  );
}

function sameVersion(left: ClusterReplicationRecord, right: ClusterReplicationRecord): boolean {
  return (
    left.deleted === right.deleted &&
    left.sha256 === right.sha256 &&
    left.size === right.size &&
    compareStamps(left.stamp, right.stamp) === 0 &&
    compareStamps(left.floor, right.floor) === 0
  );
}

function compareVersionOrder(
  left: ClusterReplicationRecord,
  right: ClusterReplicationRecord,
): number {
  const stampOrder = compareStamps(left.stamp, right.stamp);
  if (stampOrder !== 0) return stampOrder;
  return compareStamps(left.floor, right.floor);
}

function resolveRecord(
  existing: ClusterReplicationRecord | null,
  incoming: ClusterReplicationRecord,
): RecordResolution {
  if (existing === null) return { winner: incoming, applied: true, conflict: null };
  if (sameVersion(existing, incoming)) {
    return { winner: existing, applied: false, conflict: null };
  }
  const existingAfter = compareStamps(existing.floor, incoming.stamp) >= 0;
  if (existingAfter) return { winner: existing, applied: false, conflict: null };
  const incomingAfter = compareStamps(incoming.floor, existing.stamp) >= 0;
  if (incomingAfter) return { winner: incoming, applied: true, conflict: null };
  if (samePayload(existing, incoming)) {
    const order = compareVersionOrder(incoming, existing);
    if (order > 0) return { winner: incoming, applied: true, conflict: null };
    return { winner: existing, applied: false, conflict: null };
  }
  const stampOrder = compareStamps(incoming.stamp, existing.stamp);
  if (stampOrder > 0) {
    return {
      winner: incoming,
      applied: true,
      conflict: { winner: incoming, loser: existing, rule: 'stamp' },
    };
  }
  if (stampOrder < 0) {
    return {
      winner: existing,
      applied: false,
      conflict: { winner: existing, loser: incoming, rule: 'stamp' },
    };
  }
  if (comparePayload(incoming, existing) > 0) {
    return {
      winner: incoming,
      applied: true,
      conflict: { winner: incoming, loser: existing, rule: 'digest' },
    };
  }
  return {
    winner: existing,
    applied: false,
    conflict: { winner: existing, loser: incoming, rule: 'digest' },
  };
}

function conflictSignature(
  target: string,
  key: string,
  conflict: { readonly winner: ClusterReplicationVersion; readonly loser: ClusterReplicationVersion },
): string {
  return [
    target,
    key,
    conflict.winner.origin,
    conflict.winner.stamp,
    conflict.winner.sha256 ?? '',
    conflict.loser.origin,
    conflict.loser.stamp,
    conflict.loser.sha256 ?? '',
  ].join(RECORD_KEY_SEPARATOR);
}

function storedConflictSignature(conflict: ClusterReplicationConflict): string {
  return conflictSignature(conflict.target, conflict.key, conflict);
}

function compareRecordIdentity(
  left: ClusterReplicationRecord,
  right: ClusterReplicationRecord,
): number {
  if (left.target !== right.target) return left.target < right.target ? -1 : 1;
  return left.key < right.key ? -1 : 1;
}

function compareEvictionOrder(
  left: ClusterReplicationRecord,
  right: ClusterReplicationRecord,
): number {
  const stampOrder = compareStamps(left.stamp, right.stamp);
  if (stampOrder !== 0) return stampOrder;
  if (left.target !== right.target) return left.target < right.target ? -1 : 1;
  return left.key < right.key ? -1 : 1;
}

/**
 * Highest revision among the entries removed when `after` is bounded from
 * `before`, or `0` when nothing was evicted. Entries absent from `after` can
 * no longer be served by the change feed, so a cursor below their revision is
 * expired.
 */
function maxEvictedRevision(
  before: ReadonlyMap<string, ClusterReplicationRecord>,
  after: ReadonlyMap<string, ClusterReplicationRecord>,
  revisions: ReadonlyMap<string, number>,
): number {
  let highest = 0;
  for (const id of before.keys()) {
    if (after.has(id)) continue;
    const revision = revisions.get(id) as number;
    if (revision > highest) highest = revision;
  }
  return highest;
}

function highestStamp(records: readonly ClusterReplicationRecord[]): ClusterClockStamp {
  let highest = stampOf(records[0]!.stamp);
  for (const record of records) {
    const stamp = stampOf(record.stamp);
    if (compareClusterClockStamps(stamp, highest) > 0) highest = stamp;
  }
  return highest;
}

function assertBodyObject(body: unknown, keys: ReadonlySet<string>): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (!keys.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
  return body;
}

function parseRecordValueWithKeys(
  raw: unknown,
  where: string,
  keys: ReadonlySet<string>,
): ClusterReplicationRecord {
  const invalid: (detail: string) => never = (detail) => {
    throw new NovaError('E_VALIDATION_FAILED', `${where}${detail}`);
  };
  if (!isPlainObject(raw)) invalid(' must be a JSON object');
  const record = raw as Record<string, unknown>;
  for (const entry of Object.keys(record)) {
    if (!keys.has(entry)) invalid(`.${entry} is not a supported field`);
  }
  const target = record['target'];
  if (typeof target !== 'string' || !CLUSTER_REPLICATION_TARGET_PATTERN.test(target)) {
    invalid('.target must be an object namespace identifier');
  }
  const key = record['key'];
  if (typeof key !== 'string' || !isValidKey(key)) {
    invalid(
      `.key must be 1 to ${CLUSTER_REPLICATION_KEY_MAX_LENGTH} characters without forbidden characters`,
    );
  }
  const origin = record['origin'];
  if (typeof origin !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(origin)) {
    invalid('.origin must be a node identifier');
  }
  const rawStamp = record['stamp'];
  const stamp = typeof rawStamp === 'string' ? parseClusterClockStamp(rawStamp) : null;
  if (stamp === null) invalid('.stamp must be a cluster clock stamp');
  if (stamp.nodeId !== origin) invalid('.stamp node id must match origin');
  const rawFloor = record['floor'];
  const floor = typeof rawFloor === 'string' ? parseClusterClockStamp(rawFloor) : null;
  if (floor === null) invalid('.floor must be a cluster clock stamp');
  if (floor.nodeId !== origin) invalid('.floor node id must match origin');
  if (compareClusterClockStamps(floor, stamp) >= 0) {
    invalid('.floor must be strictly below stamp');
  }
  const deleted = record['deleted'];
  if (typeof deleted !== 'boolean') invalid('.deleted must be a boolean');
  const rawSha = record['sha256'];
  if (deleted) {
    if (rawSha !== null) invalid('.sha256 must be null for a tombstone');
    const rawSize = record['size'];
    if (rawSize !== 0) invalid('.size must be 0 for a tombstone');
    return Object.freeze({
      target,
      key,
      sha256: null,
      size: 0,
      deleted: true,
      origin,
      stamp: formatClusterClockStamp(stamp),
      floor: formatClusterClockStamp(floor),
    });
  }
  if (typeof rawSha !== 'string' || !CLUSTER_REPLICATION_SHA256_PATTERN.test(rawSha)) {
    invalid('.sha256 must be a lowercase SHA-256 hex digest');
  }
  const rawSize = record['size'];
  if (typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize < 0) {
    invalid('.size must be a non-negative safe integer');
  }
  return Object.freeze({
    target,
    key,
    sha256: rawSha,
    size: rawSize,
    deleted: false,
    origin,
    stamp: formatClusterClockStamp(stamp),
    floor: formatClusterClockStamp(floor),
  });
}

const CLUSTER_REPLICATION_CHANGE_RECORD_KEYS: ReadonlySet<string> = new Set([
  ...CLUSTER_REPLICATION_RECORD_KEYS,
  'revision',
]);

function parseRecordValue(raw: unknown, where: string): ClusterReplicationRecord {
  return parseRecordValueWithKeys(raw, where, CLUSTER_REPLICATION_RECORD_KEYS);
}

/** Parse one register entry carried by the incremental change feed. */
export function parseClusterReplicationChangeRecord(raw: unknown): ClusterReplicationChangeRecord {
  const base = parseRecordValueWithKeys(raw, 'change record', CLUSTER_REPLICATION_CHANGE_RECORD_KEYS);
  const revision = (raw as Record<string, unknown>)['revision'];
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'change record.revision must be a positive safe integer',
    );
  }
  return Object.freeze({ ...base, revision });
}

function parseVersionValue(raw: unknown): ClusterReplicationVersion | null {
  if (!isPlainObject(raw)) return null;
  const origin = raw['origin'];
  if (typeof origin !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(origin)) return null;
  const rawStamp = raw['stamp'];
  const stamp = typeof rawStamp === 'string' ? parseClusterClockStamp(rawStamp) : null;
  if (stamp === null || stamp.nodeId !== origin) return null;
  const deleted = raw['deleted'];
  if (typeof deleted !== 'boolean') return null;
  const rawSha = raw['sha256'];
  const rawSize = raw['size'];
  if (deleted) {
    if (rawSha !== null || rawSize !== 0) return null;
    return Object.freeze({
      origin,
      stamp: formatClusterClockStamp(stamp),
      sha256: null,
      size: 0,
      deleted: true,
    });
  }
  if (typeof rawSha !== 'string' || !CLUSTER_REPLICATION_SHA256_PATTERN.test(rawSha)) {
    return null;
  }
  if (typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize < 0) return null;
  return Object.freeze({
    origin,
    stamp: formatClusterClockStamp(stamp),
    sha256: rawSha,
    size: rawSize,
    deleted: false,
  });
}

function parseConflictValue(raw: unknown, nextConflictSeq: number): ClusterReplicationConflict | null {
  if (!isPlainObject(raw)) return null;
  const id = raw['id'];
  if (typeof id !== 'string' || !CLUSTER_REPLICATION_CONFLICT_ID_PATTERN.test(id)) return null;
  if (Number(id.slice(1)) >= nextConflictSeq) return null;
  const target = raw['target'];
  if (typeof target !== 'string' || !CLUSTER_REPLICATION_TARGET_PATTERN.test(target)) return null;
  const key = raw['key'];
  if (typeof key !== 'string' || !isValidKey(key)) return null;
  const winner = parseVersionValue(raw['winner']);
  if (winner === null) return null;
  const loser = parseVersionValue(raw['loser']);
  if (loser === null) return null;
  const rule = raw['rule'];
  if (rule !== 'stamp' && rule !== 'digest') return null;
  const at = raw['at'];
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null;
  return Object.freeze({
    id,
    target,
    key,
    winner,
    loser,
    rule,
    at: new Date(Date.parse(at)).toISOString(),
  });
}

function parseResolutionValue(
  raw: unknown,
  nextConflictSeq: number,
): ClusterReplicationResolution | null {
  if (!isPlainObject(raw)) return null;
  const id = raw['id'];
  if (typeof id !== 'string' || !CLUSTER_REPLICATION_CONFLICT_ID_PATTERN.test(id)) return null;
  if (Number(id.slice(1)) >= nextConflictSeq) return null;
  const target = raw['target'];
  if (typeof target !== 'string' || !CLUSTER_REPLICATION_TARGET_PATTERN.test(target)) return null;
  const key = raw['key'];
  if (typeof key !== 'string' || !isValidKey(key)) return null;
  const winner = parseVersionValue(raw['winner']);
  if (winner === null) return null;
  const loser = parseVersionValue(raw['loser']);
  if (loser === null) return null;
  const rule = raw['rule'];
  if (rule !== 'stamp' && rule !== 'digest') return null;
  const at = raw['at'];
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null;
  const decision = raw['decision'];
  if (decision !== 'winner' && decision !== 'loser') return null;
  const resolvedBy = raw['resolvedBy'];
  if (resolvedBy !== null && typeof resolvedBy !== 'string') return null;
  const resolvedAt = raw['resolvedAt'];
  if (typeof resolvedAt !== 'string' || Number.isNaN(Date.parse(resolvedAt))) return null;
  return Object.freeze({
    id,
    target,
    key,
    winner,
    loser,
    rule,
    at: new Date(Date.parse(at)).toISOString(),
    decision,
    resolvedBy,
    resolvedAt: new Date(Date.parse(resolvedAt)).toISOString(),
  });
}

/** Parse and validate the body of `POST /cluster/replication/conflicts/:id/resolve`. */
export function parseClusterReplicationResolveBody(body: unknown): ClusterReplicationResolveRequest {
  const request = assertBodyObject(body, CLUSTER_REPLICATION_RESOLVE_BODY_KEYS);
  const decision = request['decision'];
  if (decision !== 'winner' && decision !== 'loser') {
    throw new NovaError('E_VALIDATION_FAILED', 'body.decision must be winner or loser');
  }
  return Object.freeze({ decision });
}

/** Validate one conflict identifier taken from a route path. */
export function parseClusterReplicationConflictId(value: unknown): string {
  if (typeof value !== 'string' || !CLUSTER_REPLICATION_CONFLICT_ID_PATTERN.test(value)) {
    throw new NovaError('E_VALIDATION_FAILED', 'conflict id must match c<number>');
  }
  return value;
}

/** Parse one replicated register entry or throw `E_VALIDATION_FAILED`. */
export function parseClusterReplicationRecord(raw: unknown): ClusterReplicationRecord {
  return parseRecordValue(raw, 'record');
}

/** Validate and normalise one `clusterReplication` option object. */
export function parseClusterReplicationOptions(
  value: unknown,
): ResolvedClusterReplicationOptions | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError('clusterReplication', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!CLUSTER_REPLICATION_OPTION_KEYS.has(key)) {
      throw new ConfigError(`clusterReplication.${key}`, 'is not a supported option');
    }
  }
  const rawStateFile = value['stateFile'];
  let stateFile: string | null = null;
  if (rawStateFile !== undefined && rawStateFile !== null) {
    if (typeof rawStateFile !== 'string' || rawStateFile.length === 0) {
      throw new ConfigError(
        'clusterReplication.stateFile',
        'must be a non-empty string or null',
      );
    }
    stateFile = rawStateFile;
  }
  let capacity = DEFAULT_CLUSTER_REPLICATION_CAPACITY;
  const rawCapacity = value['capacity'];
  if (rawCapacity !== undefined) {
    if (
      typeof rawCapacity !== 'number' ||
      !Number.isInteger(rawCapacity) ||
      rawCapacity < MIN_CLUSTER_REPLICATION_CAPACITY ||
      rawCapacity > MAX_CLUSTER_REPLICATION_CAPACITY
    ) {
      throw new ConfigError(
        'clusterReplication.capacity',
        `must be an integer in [${MIN_CLUSTER_REPLICATION_CAPACITY}, ${MAX_CLUSTER_REPLICATION_CAPACITY}]`,
      );
    }
    capacity = rawCapacity;
  }
  let conflictCapacity = DEFAULT_CLUSTER_REPLICATION_CONFLICT_CAPACITY;
  const rawConflictCapacity = value['conflictCapacity'];
  if (rawConflictCapacity !== undefined) {
    if (
      typeof rawConflictCapacity !== 'number' ||
      !Number.isInteger(rawConflictCapacity) ||
      rawConflictCapacity < MIN_CLUSTER_REPLICATION_CONFLICT_CAPACITY ||
      rawConflictCapacity > MAX_CLUSTER_REPLICATION_CONFLICT_CAPACITY
    ) {
      throw new ConfigError(
        'clusterReplication.conflictCapacity',
        `must be an integer in [${MIN_CLUSTER_REPLICATION_CONFLICT_CAPACITY}, ${MAX_CLUSTER_REPLICATION_CONFLICT_CAPACITY}]`,
      );
    }
    conflictCapacity = rawConflictCapacity;
  }
  let now: (() => number) | null = null;
  const rawNow = value['now'];
  if (rawNow !== undefined && rawNow !== null) {
    if (typeof rawNow !== 'function') {
      throw new ConfigError('clusterReplication.now', 'must be a function or null');
    }
    now = rawNow as () => number;
  }
  return Object.freeze({ stateFile, capacity, conflictCapacity, now });
}

/** Parse and validate the body of `POST /cluster/replication/records`. */
export function parseClusterReplicationWriteBody(body: unknown): ClusterReplicationWriteRequest {
  const record = assertBodyObject(body, CLUSTER_REPLICATION_WRITE_BODY_KEYS);
  const target = record['target'];
  if (typeof target !== 'string' || !CLUSTER_REPLICATION_TARGET_PATTERN.test(target)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.target must be an object namespace identifier');
  }
  const key = record['key'];
  if (typeof key !== 'string' || !isValidKey(key)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `body.key must be 1 to ${CLUSTER_REPLICATION_KEY_MAX_LENGTH} characters without forbidden characters`,
    );
  }
  const rawDeleted = record['deleted'];
  let deleted = false;
  if (rawDeleted !== undefined) {
    if (typeof rawDeleted !== 'boolean') {
      throw new NovaError('E_VALIDATION_FAILED', 'body.deleted must be a boolean');
    }
    deleted = rawDeleted;
  }
  if (deleted) {
    const rawSha = record['sha256'];
    if (rawSha !== undefined && rawSha !== null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'body.sha256 must be omitted or null for a tombstone',
      );
    }
    const rawSize = record['size'];
    if (rawSize !== undefined && rawSize !== 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'body.size must be omitted or 0 for a tombstone');
    }
    return Object.freeze({ target, key, sha256: null, size: 0, deleted: true });
  }
  const rawSha = record['sha256'];
  if (typeof rawSha !== 'string' || !CLUSTER_REPLICATION_SHA256_PATTERN.test(rawSha)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'body.sha256 must be a lowercase SHA-256 hex digest',
    );
  }
  const rawSize = record['size'];
  if (typeof rawSize !== 'number' || !Number.isSafeInteger(rawSize) || rawSize < 0) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.size must be a non-negative safe integer');
  }
  return Object.freeze({ target, key, sha256: rawSha, size: rawSize, deleted: false });
}

/** Parse and validate the body of `POST /cluster/replication/merge`. */
export function parseClusterReplicationMergeBody(body: unknown): ClusterReplicationMergeRequest {
  const record = assertBodyObject(body, CLUSTER_REPLICATION_MERGE_BODY_KEYS);
  const peerId = record['peerId'];
  if (typeof peerId !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(peerId)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.peerId must be a node identifier');
  }
  const rawRecords = record['records'];
  if (!Array.isArray(rawRecords)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.records must be an array');
  }
  if (rawRecords.length > MAX_CLUSTER_REPLICATION_MERGE_RECORDS) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `body.records must contain at most ${MAX_CLUSTER_REPLICATION_MERGE_RECORDS} entries`,
    );
  }
  const records = rawRecords.map((item, index) =>
    parseRecordValue(item, `body.records[${index}]`),
  );
  return Object.freeze({ peerId, records: Object.freeze(records) });
}

/** Parse the query of `GET /cluster/replication/records`. */
export function parseClusterReplicationListQuery(url: URL): ClusterReplicationListOptions {
  for (const key of url.searchParams.keys()) {
    if (!CLUSTER_REPLICATION_LIST_QUERY_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawTarget = url.searchParams.get('target');
  let target: string | null = null;
  if (rawTarget !== null) {
    if (!CLUSTER_REPLICATION_TARGET_PATTERN.test(rawTarget)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'query target must be an object namespace identifier',
      );
    }
    target = rawTarget;
  }
  const rawPrefix = url.searchParams.get('prefix');
  let prefix: string | null = null;
  if (rawPrefix !== null) {
    if (rawPrefix.length === 0 || rawPrefix.length > CLUSTER_REPLICATION_KEY_MAX_LENGTH) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query prefix must be 1 to ${CLUSTER_REPLICATION_KEY_MAX_LENGTH} characters`,
      );
    }
    if (UNSAFE_KEY_CHARACTERS.test(rawPrefix)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query prefix contains a forbidden character');
    }
    prefix = rawPrefix;
  }
  const limit = parseLimit(
    url.searchParams.get('limit'),
    DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT,
  );
  return Object.freeze({ target, prefix, limit });
}

/** Parse the query of `GET /cluster/replication/changes`. */
export function parseClusterReplicationChangesQuery(url: URL): ClusterReplicationChangesOptions {
  for (const key of url.searchParams.keys()) {
    if (!CLUSTER_REPLICATION_CHANGES_QUERY_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawSince = url.searchParams.get('since');
  let since = 0;
  if (rawSince !== null) {
    const numeric = Number(rawSince);
    if (!/^[0-9]+$/.test(rawSince) || !Number.isSafeInteger(numeric)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query since must be a non-negative safe integer');
    }
    since = numeric;
  }
  const rawTarget = url.searchParams.get('target');
  let target: string | null = null;
  if (rawTarget !== null) {
    if (!CLUSTER_REPLICATION_TARGET_PATTERN.test(rawTarget)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'query target must be an object namespace identifier',
      );
    }
    target = rawTarget;
  }
  const rawPrefix = url.searchParams.get('prefix');
  let prefix: string | null = null;
  if (rawPrefix !== null) {
    if (rawPrefix.length === 0 || rawPrefix.length > CLUSTER_REPLICATION_KEY_MAX_LENGTH) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query prefix must be 1 to ${CLUSTER_REPLICATION_KEY_MAX_LENGTH} characters`,
      );
    }
    if (UNSAFE_KEY_CHARACTERS.test(rawPrefix)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query prefix contains a forbidden character');
    }
    prefix = rawPrefix;
  }
  const limit = parseLimit(
    url.searchParams.get('limit'),
    DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT,
  );
  return Object.freeze({ since, target, prefix, limit });
}

/** Parse the query of `GET /cluster/replication/conflicts`. */
export function parseClusterReplicationConflictQuery(url: URL): ClusterReplicationConflictQuery {
  for (const key of url.searchParams.keys()) {
    if (!CLUSTER_REPLICATION_CONFLICT_QUERY_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawTarget = url.searchParams.get('target');
  let target: string | null = null;
  if (rawTarget !== null) {
    if (!CLUSTER_REPLICATION_TARGET_PATTERN.test(rawTarget)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'query target must be an object namespace identifier',
      );
    }
    target = rawTarget;
  }
  const rawKey = url.searchParams.get('key');
  let key: string | null = null;
  if (rawKey !== null) {
    if (!isValidKey(rawKey)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query key must be 1 to ${CLUSTER_REPLICATION_KEY_MAX_LENGTH} characters without forbidden characters`,
      );
    }
    key = rawKey;
  }
  const limit = parseLimit(
    url.searchParams.get('limit'),
    DEFAULT_CLUSTER_REPLICATION_CONFLICT_LIMIT,
  );
  return Object.freeze({ target, key, limit });
}

function parseLimit(rawLimit: string | null, fallback: number): number {
  if (rawLimit === null) return fallback;
  const numeric = Number(rawLimit);
  if (
    !/^[0-9]+$/.test(rawLimit) ||
    !Number.isSafeInteger(numeric) ||
    numeric < 1 ||
    numeric > MAX_CLUSTER_REPLICATION_LIST_LIMIT
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query limit must be an integer in [1, ${MAX_CLUSTER_REPLICATION_LIST_LIMIT}]`,
    );
  }
  return numeric;
}

/**
 * Durable object-manifest register for one cluster node with deterministic
 * conflict resolution across bidirectional replication.
 */
export class ClusterReplicationLedger {
  readonly #nodeId: string;
  readonly #clock: ClusterClock;
  readonly #stateFile: string | null;
  readonly #capacity: number;
  readonly #conflictCapacity: number;
  readonly #now: () => number;
  #records: Map<string, ClusterReplicationRecord> = new Map();
  #conflicts: ClusterReplicationConflict[] = [];
  #resolutions: ClusterReplicationResolution[] = [];
  #nextConflictSeq = 1;
  #revision = 0;
  #revisions: Map<string, number> = new Map();
  #retainedFrom = 0;
  #epoch: string = randomUUID();
  #writeSequence = 0;

  constructor(options: ClusterReplicationLedgerOptions) {
    this.#clock = options.clock;
    this.#nodeId = options.clock.read().nodeId;
    this.#stateFile = options.stateFile ?? null;
    this.#capacity = options.capacity ?? DEFAULT_CLUSTER_REPLICATION_CAPACITY;
    this.#conflictCapacity =
      options.conflictCapacity ?? DEFAULT_CLUSTER_REPLICATION_CONFLICT_CAPACITY;
    this.#now = options.now ?? Date.now;
    this.#load();
  }

  /** Identifier of the node that owns this register, taken from the cluster clock. */
  get nodeId(): string {
    return this.#nodeId;
  }

  /**
   * Snapshot of the register counters without reading or disclosing entries.
   * The returned object is frozen; counters reflect committed state only.
   */
  stats(): ClusterReplicationLedgerStats {
    let bytes = 0;
    for (const record of this.#records.values()) bytes += record.size;
    return Object.freeze({
      nodeId: this.#nodeId,
      records: this.#records.size,
      bytes,
      capacity: this.#capacity,
      conflicts: this.#conflicts.length,
      resolutions: this.#resolutions.length,
      revision: this.#revision,
      retainedFrom: this.#retainedFrom,
      epoch: this.#epoch,
    });
  }

  /**
   * Per-target breakdown of the retained register: one frozen entry per
   * target sorted by name, reporting its entry count and retained bytes.
   * Empty targets are not reported.
   */
  targetStats(): readonly ClusterReplicationTargetStats[] {
    const totals = new Map<string, { records: number; bytes: number }>();
    for (const record of this.#records.values()) {
      const current = totals.get(record.target);
      if (current === undefined) {
        totals.set(record.target, { records: 1, bytes: record.size });
      } else {
        current.records += 1;
        current.bytes += record.size;
      }
    }
    return Object.freeze(
      [...totals.keys()].sort().map((target) => {
        const counters = totals.get(target) as { records: number; bytes: number };
        return Object.freeze({ target, records: counters.records, bytes: counters.bytes });
      }),
    );
  }

  /**
   * Stamp one local manifest version with a fresh cluster clock tick. The
   * previous clock reading becomes its causal floor, so a write issued after
   * merging a peer version causally overwrites it without a conflict.
   */
  write(request: ClusterReplicationWriteRequest): ClusterReplicationWriteResult {
    const floor = this.#clock.read();
    const stamp = this.#clock.now();
    const record: ClusterReplicationRecord = Object.freeze({
      target: request.target,
      key: request.key,
      sha256: request.sha256,
      size: request.size,
      deleted: request.deleted,
      origin: this.#nodeId,
      stamp: formatClusterClockStamp(stamp),
      floor: formatClusterClockStamp(floor),
    });
    const outcome = this.#ingest([record], null);
    const stored = this.#records.get(recordKey(record.target, record.key));
    return Object.freeze({
      record: stored === undefined ? record : stored,
      conflict: outcome.created.length === 0 ? null : outcome.created[0] as ClusterReplicationConflict,
      records: outcome.records,
      conflicts: outcome.conflicts,
    });
  }

  /**
   * Merge a peer register export into the local register. The whole batch is
   * validated before the parser hands it here; every entry folds into the
   * joined register and the highest accepted stamp feeds the local clock.
   */
  merge(request: ClusterReplicationMergeRequest): ClusterReplicationMergeResult {
    const outcome = this.#ingest(request.records, request.records);
    const applied = outcome.applied;
    return Object.freeze({
      peerId: request.peerId,
      accepted: request.records.length,
      applied,
      unchanged: request.records.length - applied,
      conflicts: Object.freeze(outcome.created.map((conflict) => conflict.id)),
      records: outcome.records,
      totalConflicts: outcome.conflicts,
    });
  }

  /** List retained register entries filtered by namespace and key prefix. */
  list(options: ClusterReplicationListOptions): ClusterReplicationListResult {
    const matched: ClusterReplicationRecord[] = [];
    for (const record of this.#records.values()) {
      if (options.target !== null && record.target !== options.target) continue;
      if (options.prefix !== null && !record.key.startsWith(options.prefix)) continue;
      matched.push(record);
    }
    matched.sort(compareRecordIdentity);
    return Object.freeze({
      records: Object.freeze(matched.slice(0, options.limit)),
      total: matched.length,
    });
  }

  /**
   * Read register entries whose revision is above `since`, sorted by revision
   * so a caller can resume from the returned `nextSince` without gaps.
   */
  changes(options: ClusterReplicationChangesOptions): ClusterReplicationChangesResult {
    if (options.since > this.#revision) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query since must not exceed the current revision ${this.#revision}`,
      );
    }
    if (options.since < this.#retainedFrom) {
      throw new NovaError(
        'E_CLUSTER_REPLICATION_CURSOR_EXPIRED',
        `query since ${options.since} predates the oldest retained revision ${this.#retainedFrom}`,
        Object.freeze({
          retainedFrom: this.#retainedFrom,
          cursor: this.#revision,
          epoch: this.#epoch,
        }),
      );
    }
    const matched: ClusterReplicationChangeRecord[] = [];
    for (const [id, record] of this.#records) {
      const revision = this.#revisions.get(id) as number;
      if (revision <= options.since) continue;
      if (options.target !== null && record.target !== options.target) continue;
      if (options.prefix !== null && !record.key.startsWith(options.prefix)) continue;
      matched.push(Object.freeze({ ...record, revision }));
    }
    matched.sort((left, right) => left.revision - right.revision);
    const page = matched.slice(0, options.limit);
    const hasMore = matched.length > page.length;
    const cursor = this.#revision;
    const nextSince = hasMore ? page[page.length - 1]!.revision : cursor;
    return Object.freeze({
      nodeId: this.#nodeId,
      epoch: this.#epoch,
      since: options.since,
      cursor,
      retainedFrom: this.#retainedFrom,
      nextSince,
      hasMore,
      total: matched.length,
      records: Object.freeze(page),
    });
  }

  /** Export every retained register entry for a peer to merge. */
  export(): ClusterReplicationExportResult {
    const records = [...this.#records.values()].sort(compareRecordIdentity);
    return Object.freeze({
      nodeId: this.#nodeId,
      records: Object.freeze(records),
    });
  }

  /** List retained conflicts newest first, optionally filtered by target and key. */
  conflicts(options: ClusterReplicationConflictQuery): ClusterReplicationConflictResult {
    const matched: ClusterReplicationConflict[] = [];
    for (const conflict of this.#conflicts) {
      if (options.target !== null && conflict.target !== options.target) continue;
      if (options.key !== null && conflict.key !== options.key) continue;
      matched.push(conflict);
    }
    matched.reverse();
    return Object.freeze({
      conflicts: Object.freeze(matched.slice(0, options.limit)),
      total: matched.length,
    });
  }

  /**
   * Record a human decision for one active conflict. `winner` keeps the
   * deterministic winner and audits the acknowledgement; `loser` adopts the
   * loser payload as a fresh local version stamped above the stored winner so
   * it causally overwrites the register entry on this and every later merge.
   * The conflict leaves the active list and is appended to the bounded
   * resolution log in the same atomic state transition.
   */
  resolve(
    id: string,
    decision: ClusterReplicationResolveDecision,
    actor?: string,
  ): ClusterReplicationResolveResult {
    const conflict = this.#conflicts.find((candidate) => candidate.id === id);
    if (conflict === undefined) {
      throw new NovaError('E_NOT_FOUND', `cluster replication conflict ${id} is not registered`);
    }
    let nextRecords = this.#records;
    let nextRevision = this.#revision;
    let nextRevisions = this.#revisions;
    let nextRetainedFrom = this.#retainedFrom;
    let record = nextRecords.get(recordKey(conflict.target, conflict.key)) ?? null;
    if (decision === 'loser') {
      this.#advanceClockPast(record === null ? conflict.winner.stamp : record.stamp);
      const floor = this.#clock.read();
      const stamp = this.#clock.now();
      record = Object.freeze({
        target: conflict.target,
        key: conflict.key,
        sha256: conflict.loser.sha256,
        size: conflict.loser.size,
        deleted: conflict.loser.deleted,
        origin: this.#nodeId,
        stamp: formatClusterClockStamp(stamp),
        floor: formatClusterClockStamp(floor),
      });
      const id = recordKey(conflict.target, conflict.key);
      const unbounded = new Map(nextRecords);
      unbounded.set(id, record);
      nextRecords = this.#boundRecords(unbounded);
      nextRetainedFrom = Math.max(
        nextRetainedFrom,
        maxEvictedRevision(unbounded, nextRecords, this.#revisions),
      );
      nextRevision += 1;
      const revisions = new Map(this.#revisions);
      revisions.set(id, nextRevision);
      nextRevisions = this.#boundRevisions(nextRecords, revisions);
    }
    const resolvedAt = new Date(this.#requireNowMs()).toISOString();
    const resolution: ClusterReplicationResolution = Object.freeze({
      id: conflict.id,
      target: conflict.target,
      key: conflict.key,
      winner: conflict.winner,
      loser: conflict.loser,
      rule: conflict.rule,
      at: conflict.at,
      decision,
      resolvedBy: actor === undefined || actor.length === 0 ? null : actor,
      resolvedAt,
    });
    const nextConflicts = this.#conflicts.filter((candidate) => candidate.id !== id);
    const nextResolutions = [...this.#resolutions, resolution].slice(-this.#conflictCapacity);
    this.#persist(
      nextRecords,
      nextConflicts,
      nextResolutions,
      this.#nextConflictSeq,
      nextRevision,
      nextRetainedFrom,
      nextRevisions,
    );
    this.#records = nextRecords;
    this.#conflicts = nextConflicts;
    this.#resolutions = nextResolutions;
    this.#revision = nextRevision;
    this.#retainedFrom = nextRetainedFrom;
    this.#revisions = nextRevisions;
    return Object.freeze({
      resolution,
      record,
      records: nextRecords.size,
      conflicts: nextConflicts.length,
      resolutions: nextResolutions.length,
    });
  }

  /** List audited resolutions newest first, filtered by target and key. */
  resolutions(options: ClusterReplicationConflictQuery): ClusterReplicationResolutionResult {
    const matched: ClusterReplicationResolution[] = [];
    for (const resolution of this.#resolutions) {
      if (options.target !== null && resolution.target !== options.target) continue;
      if (options.key !== null && resolution.key !== options.key) continue;
      matched.push(resolution);
    }
    matched.reverse();
    return Object.freeze({
      resolutions: Object.freeze(matched.slice(0, options.limit)),
      total: matched.length,
    });
  }

  #advanceClockPast(stamp: string): void {
    const target = stampOf(stamp);
    if (compareClusterClockStamps(target, this.#clock.read()) > 0) {
      this.#clock.observe(target);
    }
  }

  #boundRecords(
    records: Map<string, ClusterReplicationRecord>,
  ): Map<string, ClusterReplicationRecord> {
    if (records.size <= this.#capacity) return records;
    const ranked = [...records.values()].sort(compareEvictionOrder);
    const kept = ranked.slice(ranked.length - this.#capacity);
    return new Map(kept.map((record) => [recordKey(record.target, record.key), record]));
  }

  #boundRevisions(
    records: Map<string, ClusterReplicationRecord>,
    revisions: Map<string, number>,
  ): Map<string, number> {
    if (revisions.size === records.size) return revisions;
    const bounded = new Map<string, number>();
    for (const id of records.keys()) bounded.set(id, revisions.get(id) as number);
    return bounded;
  }

  #boundConflicts(
    conflicts: ClusterReplicationConflict[],
  ): ClusterReplicationConflict[] {
    if (conflicts.length <= this.#conflictCapacity) return conflicts;
    return conflicts.slice(conflicts.length - this.#conflictCapacity);
  }

  #ingest(
    incoming: readonly ClusterReplicationRecord[],
    observe: readonly ClusterReplicationRecord[] | null,
  ): IngestOutcome {
    let applied = 0;
    const nextRecords = new Map(this.#records);
    const nextRevisions = new Map(this.#revisions);
    const nextConflicts = this.#conflicts.slice();
    const signatures = new Set(nextConflicts.map(storedConflictSignature));
    const created: ClusterReplicationConflict[] = [];
    let nextSeq = this.#nextConflictSeq;
    let nextRevision = this.#revision;
    for (const record of incoming) {
      const id = recordKey(record.target, record.key);
      const existing = nextRecords.get(id) ?? null;
      const resolution = resolveRecord(existing, record);
      if (resolution.applied) {
        applied += 1;
        nextRevision += 1;
        nextRevisions.set(id, nextRevision);
      }
      nextRecords.set(id, resolution.winner);
      if (resolution.conflict !== null) {
        const signature = conflictSignature(record.target, record.key, resolution.conflict);
        if (!signatures.has(signature)) {
          const stored: ClusterReplicationConflict = Object.freeze({
            id: `c${nextSeq}`,
            target: record.target,
            key: record.key,
            winner: versionOf(resolution.conflict.winner),
            loser: versionOf(resolution.conflict.loser),
            rule: resolution.conflict.rule,
            at: new Date(this.#requireNowMs()).toISOString(),
          });
          nextSeq += 1;
          nextConflicts.push(stored);
          created.push(stored);
          signatures.add(signature);
        }
      }
    }
    const finalRecords = this.#boundRecords(nextRecords);
    const finalConflicts = this.#boundConflicts(nextConflicts);
    const finalRevisions = this.#boundRevisions(finalRecords, nextRevisions);
    const retainedFrom = Math.max(
      this.#retainedFrom,
      maxEvictedRevision(nextRecords, finalRecords, nextRevisions),
    );
    if (applied > 0 || created.length > 0) {
      if (observe !== null) {
        const top = highestStamp(observe);
        if (compareClusterClockStamps(top, this.#clock.read()) > 0) {
          this.#clock.observe(top);
        }
      }
      this.#persist(
        finalRecords,
        finalConflicts,
        this.#resolutions,
        nextSeq,
        nextRevision,
        retainedFrom,
        finalRevisions,
      );
      this.#records = finalRecords;
      this.#conflicts = finalConflicts;
      this.#nextConflictSeq = nextSeq;
      this.#revision = nextRevision;
      this.#retainedFrom = retainedFrom;
      this.#revisions = finalRevisions;
    }
    return {
      applied,
      created,
      records: this.#records.size,
      conflicts: this.#conflicts.length,
    };
  }

  #requireNowMs(): number {
    const value = this.#now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'replication clock must return a non-negative safe integer millisecond reading',
      );
    }
    return value;
  }

  #load(): void {
    const file = this.#stateFile;
    if (file === null || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!isPlainObject(raw)) return;
      if (raw['schema'] !== CLUSTER_REPLICATION_SCHEMA) return;
      if (raw['nodeId'] !== this.#nodeId) return;
      const nextConflictSeq = raw['nextConflictSeq'];
      if (
        typeof nextConflictSeq !== 'number' ||
        !Number.isSafeInteger(nextConflictSeq) ||
        nextConflictSeq < 1
      ) {
        return;
      }
      const rawEpoch = raw['epoch'];
      let epoch: string = this.#epoch;
      if (rawEpoch !== undefined) {
        if (typeof rawEpoch !== 'string' || !CLUSTER_REPLICATION_EPOCH_PATTERN.test(rawEpoch)) {
          return;
        }
        epoch = rawEpoch;
      }
      const rawRevision = raw['revision'];
      const legacyRevisions = rawRevision === undefined;
      let cursor = 0;
      if (!legacyRevisions) {
        if (
          typeof rawRevision !== 'number' ||
          !Number.isSafeInteger(rawRevision) ||
          rawRevision < 0
        ) {
          return;
        }
        cursor = rawRevision;
      }
      let retainedFrom = 0;
      const rawRetainedFrom = raw['retainedFrom'];
      if (rawRetainedFrom !== undefined) {
        if (legacyRevisions) return;
        if (
          typeof rawRetainedFrom !== 'number' ||
          !Number.isSafeInteger(rawRetainedFrom) ||
          rawRetainedFrom < 0 ||
          rawRetainedFrom > cursor
        ) {
          return;
        }
        retainedFrom = rawRetainedFrom;
      }
      const rawRecords = raw['records'];
      if (!Array.isArray(rawRecords) || rawRecords.length > this.#capacity) return;
      const staged: { record: ClusterReplicationRecord; revision: number | null }[] = [];
      const stagedIds = new Set<string>();
      for (const item of rawRecords) {
        let record: ClusterReplicationRecord;
        let revision: number | null = null;
        try {
          if (legacyRevisions) {
            record = parseRecordValue(item, 'record');
          } else {
            const parsed = parseClusterReplicationChangeRecord(item);
            revision = parsed.revision;
            record = Object.freeze({
              target: parsed.target,
              key: parsed.key,
              sha256: parsed.sha256,
              size: parsed.size,
              deleted: parsed.deleted,
              origin: parsed.origin,
              stamp: parsed.stamp,
              floor: parsed.floor,
            });
          }
        } catch {
          return;
        }
        if (revision !== null && (revision < 1 || revision > cursor)) return;
        const id = recordKey(record.target, record.key);
        if (stagedIds.has(id)) return;
        stagedIds.add(id);
        staged.push({ record, revision });
      }
      staged.sort((left, right) => compareRecordIdentity(left.record, right.record));
      const records = new Map<string, ClusterReplicationRecord>();
      const revisions = new Map<string, number>();
      if (legacyRevisions) {
        for (const [index, entry] of staged.entries()) {
          const id = recordKey(entry.record.target, entry.record.key);
          records.set(id, entry.record);
          revisions.set(id, index + 1);
        }
        cursor = staged.length;
      } else {
        const used = new Set<number>();
        for (const entry of staged) {
          const revision = entry.revision as number;
          if (used.has(revision)) return;
          used.add(revision);
          const id = recordKey(entry.record.target, entry.record.key);
          records.set(id, entry.record);
          revisions.set(id, revision);
        }
      }
      const rawConflicts = raw['conflicts'];
      if (!Array.isArray(rawConflicts) || rawConflicts.length > this.#conflictCapacity) return;
      const conflicts: ClusterReplicationConflict[] = [];
      const conflictIds = new Set<string>();
      for (const item of rawConflicts) {
        const conflict = parseConflictValue(item, nextConflictSeq);
        if (conflict === null || conflictIds.has(conflict.id)) return;
        conflictIds.add(conflict.id);
        conflicts.push(conflict);
      }
      conflicts.sort(
        (left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)),
      );
      const rawResolutions = raw['resolutions'];
      const resolutions: ClusterReplicationResolution[] = [];
      if (rawResolutions !== undefined) {
        if (!Array.isArray(rawResolutions) || rawResolutions.length > this.#conflictCapacity) {
          return;
        }
        const resolutionIds = new Set<string>();
        for (const item of rawResolutions) {
          const resolution = parseResolutionValue(item, nextConflictSeq);
          if (
            resolution === null ||
            resolutionIds.has(resolution.id) ||
            conflictIds.has(resolution.id)
          ) {
            return;
          }
          resolutionIds.add(resolution.id);
          resolutions.push(resolution);
        }
        resolutions.sort((left, right) => {
          const timeOrder = Date.parse(left.resolvedAt) - Date.parse(right.resolvedAt);
          if (timeOrder !== 0) return timeOrder;
          return Number(left.id.slice(1)) - Number(right.id.slice(1));
        });
      }
      this.#records = records;
      this.#revisions = revisions;
      this.#revision = cursor;
      this.#retainedFrom = retainedFrom;
      this.#epoch = epoch;
      this.#conflicts = conflicts;
      this.#resolutions = resolutions;
      this.#nextConflictSeq = nextConflictSeq;
    } catch {
      // A damaged or unreadable document starts an empty register.
    }
  }

  #persist(
    records: Map<string, ClusterReplicationRecord>,
    conflicts: readonly ClusterReplicationConflict[],
    resolutions: readonly ClusterReplicationResolution[],
    nextConflictSeq: number,
    revision: number,
    retainedFrom: number,
    revisions: ReadonlyMap<string, number>,
  ): void {
    const file = this.#stateFile;
    if (file === null) return;
    this.#writeSequence += 1;
    const temporary = `${file}.${process.pid}.${this.#writeSequence}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const document = {
        schema: CLUSTER_REPLICATION_SCHEMA,
        nodeId: this.#nodeId,
        epoch: this.#epoch,
        revision,
        retainedFrom,
        nextConflictSeq,
        records: [...records.values()].sort(compareRecordIdentity).map((record) => ({
          target: record.target,
          key: record.key,
          sha256: record.sha256,
          size: record.size,
          deleted: record.deleted,
          origin: record.origin,
          stamp: record.stamp,
          floor: record.floor,
          revision: revisions.get(recordKey(record.target, record.key)) as number,
        })),
        conflicts: conflicts.map((conflict) => ({
          id: conflict.id,
          target: conflict.target,
          key: conflict.key,
          winner: {
            origin: conflict.winner.origin,
            stamp: conflict.winner.stamp,
            sha256: conflict.winner.sha256,
            size: conflict.winner.size,
            deleted: conflict.winner.deleted,
          },
          loser: {
            origin: conflict.loser.origin,
            stamp: conflict.loser.stamp,
            sha256: conflict.loser.sha256,
            size: conflict.loser.size,
            deleted: conflict.loser.deleted,
          },
          rule: conflict.rule,
          at: conflict.at,
        })),
        resolutions: resolutions.map((resolution) => ({
          id: resolution.id,
          target: resolution.target,
          key: resolution.key,
          winner: {
            origin: resolution.winner.origin,
            stamp: resolution.winner.stamp,
            sha256: resolution.winner.sha256,
            size: resolution.winner.size,
            deleted: resolution.winner.deleted,
          },
          loser: {
            origin: resolution.loser.origin,
            stamp: resolution.loser.stamp,
            sha256: resolution.loser.sha256,
            size: resolution.loser.size,
            deleted: resolution.loser.deleted,
          },
          rule: resolution.rule,
          at: resolution.at,
          decision: resolution.decision,
          resolvedBy: resolution.resolvedBy,
          resolvedAt: resolution.resolvedAt,
        })),
      };
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporary, file);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The temporary path was never created or is already gone.
      }
      throw new NovaError(
        'E_CLUSTER_REPLICATION_STATE_FAILED',
        'cluster replication state could not be persisted',
      );
    }
  }
}
