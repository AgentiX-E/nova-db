/**
 * Cross-process run leases for scheduled snapshot captures.
 *
 * A scheduler tick evaluates due schedules and records misfires, retries and
 * job history in files under the shared data directory. When two server
 * processes share that directory, a tick on both nodes would otherwise race on
 * the same misfire counters and capture the same grid point twice. Each run
 * therefore holds a time-bounded lease over the schedule before touching
 * schedule state, and renews it from a heartbeat while the capture is active.
 *
 * The lease reuses the ledger lease primitives so every acquisition issues a
 * higher fencing token: a node whose claim lapsed can no longer renew or
 * release the lease, and a late completion finds itself without ownership
 * instead of overwriting the new holder. The lease file is per tenant and
 * schedule, so unrelated schedules never serialise behind each other.
 */
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';
import {
  acquireExtensionLedgerLease,
  parseExtensionLedgerLeaseHolderId,
  releaseExtensionLedgerLease,
  renewExtensionLedgerLease,
  type ExtensionLedgerLeaseGrant,
} from './extension-ledger-lease.ts';

/** Sub-directory under `dataDir` holding schedule run lease documents. */
export const SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY = 'snapshot-schedule-runs';

/** Suffix of a schedule run lease document. */
export const SNAPSHOT_SCHEDULE_RUN_LEASE_SUFFIX = '.lease';

/** Shortest run lease lifetime accepted, in ms. */
export const MIN_SNAPSHOT_SCHEDULE_RUN_LEASE_MS = 100;

/** Longest run lease lifetime accepted, in ms. */
export const MAX_SNAPSHOT_SCHEDULE_RUN_LEASE_MS = 600_000;

/** Default run lease lifetime in ms. */
export const DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEASE_MS = 15_000;

/** Closed key set of `snapshotSchedules.runLease`. */
export const SNAPSHOT_SCHEDULE_RUN_LEASE_OPTION_KEYS = Object.freeze([
  'leaseMs',
  'heartbeatMs',
  'holderId',
] as const);

const RUN_LEASE_ERROR_CODE = 'E_SNAPSHOT_SCHEDULE_STATE_FAILED' as const;
const RUN_LEASE_LABEL = 'snapshot schedule run';

/** Raw `snapshotSchedules.runLease` options. */
export interface SnapshotScheduleRunLeaseOptions {
  /** Lease lifetime in ms, an integer in `[100, 600000]`; defaults to 15000. */
  readonly leaseMs?: number;
  /** Heartbeat interval in ms, an integer in `[1, leaseMs)`; defaults to a third of `leaseMs`. */
  readonly heartbeatMs?: number;
  /** Stable identity of this node in lease documents; defaults to `hostname:pid`. */
  readonly holderId?: string;
}

/** Validated run lease options with defaults resolved. */
export interface ResolvedSnapshotScheduleRunLeaseOptions {
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  readonly holderId: string;
}

/** Heartbeat interval that renews a lease well before it lapses. */
function defaultHeartbeatMs(leaseMs: number): number {
  return Math.max(1, Math.floor(leaseMs / 3));
}

/**
 * Default node identity: the sanitized hostname followed by the process id.
 * Both parts survive the lease holder pattern and stay unique per process.
 */
export function defaultSnapshotScheduleRunHolderId(): string {
  const host = hostname().replace(/[^A-Za-z0-9._:@-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  const base = host.length > 0 ? host : 'node';
  const suffix = `:${process.pid}`;
  return `${base.slice(0, 128 - suffix.length)}${suffix}`;
}

/** Validate `snapshotSchedules.runLease` and resolve its defaults. */
export function parseSnapshotScheduleRunLeaseOptions(
  value: unknown,
): ResolvedSnapshotScheduleRunLeaseOptions {
  if (value === undefined) {
    const leaseMs = DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEASE_MS;
    return Object.freeze({
      leaseMs,
      heartbeatMs: defaultHeartbeatMs(leaseMs),
      holderId: defaultSnapshotScheduleRunHolderId(),
    });
  }
  if (!isPlainObject(value)) {
    throw new ConfigError('snapshotSchedules.runLease', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!(SNAPSHOT_SCHEDULE_RUN_LEASE_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError('snapshotSchedules.runLease', `option ${key} is not supported`);
    }
  }
  let leaseMs = DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEASE_MS;
  const rawLeaseMs = value['leaseMs'];
  if (rawLeaseMs !== undefined) {
    if (
      typeof rawLeaseMs !== 'number' ||
      !Number.isInteger(rawLeaseMs) ||
      rawLeaseMs < MIN_SNAPSHOT_SCHEDULE_RUN_LEASE_MS ||
      rawLeaseMs > MAX_SNAPSHOT_SCHEDULE_RUN_LEASE_MS
    ) {
      throw new ConfigError(
        'snapshotSchedules.runLease.leaseMs',
        `must be an integer in [${MIN_SNAPSHOT_SCHEDULE_RUN_LEASE_MS}, ${MAX_SNAPSHOT_SCHEDULE_RUN_LEASE_MS}]`,
      );
    }
    leaseMs = rawLeaseMs;
  }
  let heartbeatMs = defaultHeartbeatMs(leaseMs);
  const rawHeartbeatMs = value['heartbeatMs'];
  if (rawHeartbeatMs !== undefined) {
    if (
      typeof rawHeartbeatMs !== 'number' ||
      !Number.isInteger(rawHeartbeatMs) ||
      rawHeartbeatMs < 1 ||
      rawHeartbeatMs >= leaseMs
    ) {
      throw new ConfigError(
        'snapshotSchedules.runLease.heartbeatMs',
        'must be an integer in [1, leaseMs)',
      );
    }
    heartbeatMs = rawHeartbeatMs;
  }
  const rawHolderId = value['holderId'];
  const holderId =
    rawHolderId === undefined
      ? defaultSnapshotScheduleRunHolderId()
      : parseExtensionLedgerLeaseHolderId(rawHolderId, 'snapshotSchedules.runLease.holderId');
  return Object.freeze({ leaseMs, heartbeatMs, holderId });
}

/** Path of the run lease document for one tenant and schedule. */
export function snapshotScheduleRunLeaseFile(
  directory: string,
  tenant: string,
  scheduleId: string,
): string {
  return join(
    directory,
    `${scheduleId}.${encodeURIComponent(tenant)}${SNAPSHOT_SCHEDULE_RUN_LEASE_SUFFIX}`,
  );
}

/** Live claim over one schedule while a run is in progress. */
export interface SnapshotScheduleRunLease {
  /** Node holding the claim. */
  readonly holderId: string;
  /** Fencing token issued for this claim. */
  readonly token: number;
  /** Epoch ms after which the claim lapses unless renewed. */
  readonly expiresAt: number;
  /**
   * Whether the claim was lost: a renewal found the lease released, expired
   * or taken over, or the renewal itself failed. A lost holder must abandon
   * its run instead of writing results.
   */
  isLost(): boolean;
  /** Stop the heartbeat and release the claim; safe to call more than once. */
  release(): void;
}

/** Outcome of one attempt to claim a schedule run. */
export type SnapshotScheduleRunLeaseOutcome =
  | { readonly acquired: true; readonly lease: SnapshotScheduleRunLease }
  | {
      readonly acquired: false;
      /** Node currently holding the run claim. */
      readonly holderId: string;
      /** Milliseconds until the blocking claim lapses. */
      readonly remainingMs: number;
    };

/** Options accepted by `SnapshotScheduleRunLeaseStore`. */
export interface SnapshotScheduleRunLeaseStoreOptions {
  /** Directory holding lease documents under the shared data directory. */
  readonly directory: string;
  readonly holderId: string;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  /** Clock used for lease timestamps; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Longest wait for the lease document lock in ms; defaults to 2000. */
  readonly lockTimeoutMs?: number;
}

interface HeldRunLease {
  readonly file: string;
  grant: ExtensionLedgerLeaseGrant;
  refs: number;
  lost: boolean;
  timer: ReturnType<typeof setInterval> | null;
}

/**
 * Per-process store of schedule run leases. Claims are shared between
 * concurrent runs of the same schedule inside one process through a reference
 * count, while distinct processes contend through the lease document and its
 * fencing token.
 */
export class SnapshotScheduleRunLeaseStore {
  readonly #directory: string;
  readonly #holderId: string;
  readonly #leaseMs: number;
  readonly #heartbeatMs: number;
  readonly #now: () => number;
  readonly #lockTimeoutMs: number;
  readonly #held = new Map<string, HeldRunLease>();

  constructor(options: SnapshotScheduleRunLeaseStoreOptions) {
    this.#directory = options.directory;
    this.#holderId = options.holderId;
    this.#leaseMs = options.leaseMs;
    this.#heartbeatMs = options.heartbeatMs;
    this.#now = options.now ?? Date.now;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? 2000;
  }

  /** Number of schedules currently claimed by this process. */
  heldCount(): number {
    return this.#held.size;
  }

  /**
   * Claim the run lease for a schedule. A live foreign claim answers without
   * acquiring; an expired or released claim is taken over with the next
   * fencing token. Re-acquiring a schedule already held by this process
   * increments the reference count instead of issuing a new token.
   */
  acquire(tenant: string, scheduleId: string): SnapshotScheduleRunLeaseOutcome {
    const key = `${tenant}\u0000${scheduleId}`;
    let entry = this.#held.get(key);
    if (entry !== undefined && entry.lost) {
      this.#dropEntry(key, entry);
      entry = undefined;
    }
    if (entry !== undefined) {
      entry.refs += 1;
      return { acquired: true, lease: this.#leaseHandle(key, entry) };
    }
    const file = snapshotScheduleRunLeaseFile(this.#directory, tenant, scheduleId);
    const outcome = acquireExtensionLedgerLease({
      file,
      holderId: this.#holderId,
      leaseMs: this.#leaseMs,
      now: this.#now,
      lockTimeoutMs: this.#lockTimeoutMs,
      errorCode: RUN_LEASE_ERROR_CODE,
      label: RUN_LEASE_LABEL,
    });
    if (!outcome.acquired) {
      return Object.freeze({
        acquired: false,
        holderId: outcome.holderId,
        remainingMs: outcome.remainingMs,
      });
    }
    const created: HeldRunLease = {
      file,
      grant: outcome.grant,
      refs: 1,
      lost: false,
      timer: null,
    };
    const timer = setInterval(() => {
      this.#renew(created);
    }, this.#heartbeatMs);
    timer.unref();
    created.timer = timer;
    this.#held.set(key, created);
    return { acquired: true, lease: this.#leaseHandle(key, created) };
  }

  #leaseHandle(key: string, entry: HeldRunLease): SnapshotScheduleRunLease {
    let released = false;
    return {
      holderId: this.#holderId,
      token: entry.grant.token,
      expiresAt: entry.grant.expiresAt,
      isLost: () => entry.lost,
      release: () => {
        if (released) return;
        released = true;
        entry.refs -= 1;
        if (entry.refs > 0) return;
        this.#dropEntry(key, entry);
      },
    };
  }

  #renew(entry: HeldRunLease): void {
    let renewed: ExtensionLedgerLeaseGrant | null;
    try {
      renewed = renewExtensionLedgerLease({
        file: entry.file,
        holderId: this.#holderId,
        token: entry.grant.token,
        leaseMs: this.#leaseMs,
        now: this.#now,
        lockTimeoutMs: this.#lockTimeoutMs,
        errorCode: RUN_LEASE_ERROR_CODE,
        label: RUN_LEASE_LABEL,
      });
    } catch {
      renewed = null;
    }
    if (renewed === null) {
      entry.lost = true;
      this.#stopTimer(entry);
      return;
    }
    entry.grant = renewed;
  }

  #stopTimer(entry: HeldRunLease): void {
    if (entry.timer === null) return;
    clearInterval(entry.timer);
    entry.timer = null;
  }

  #dropEntry(key: string, entry: HeldRunLease): void {
    this.#stopTimer(entry);
    if (this.#held.get(key) === entry) this.#held.delete(key);
    try {
      releaseExtensionLedgerLease({
        file: entry.file,
        holderId: this.#holderId,
        token: entry.grant.token,
        lockTimeoutMs: this.#lockTimeoutMs,
        errorCode: RUN_LEASE_ERROR_CODE,
        label: RUN_LEASE_LABEL,
      });
    } catch {
      // A claim that cannot be released lapses on its own; the next holder
      // takes over after expiry and fences off this token.
    }
  }
}
