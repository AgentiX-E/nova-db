/**
 * Cross-host time-bounded lease over one durable ledger file.
 *
 * The cross-process ledger lock serializes one read-modify-write cycle, but it
 * cannot tell which node owns the ledger, and a crashed holder leaves nothing
 * behind that a peer can check before taking over. A lease document beside the
 * ledger answers both questions: it names the current holder, records the
 * instant the holder's claim expires and carries a monotonically increasing
 * fencing token. Peers only take a lease over once it expired (or was
 * released), and every successful acquisition advances the token so a holder
 * whose claim lapsed can no longer renew or release the lease and callers can
 * reject writes carrying a stale fence.
 *
 * All lease mutations run under the shared ledger lock, so two hosts racing
 * for the same lease serialize and exactly one holds it. Reads tolerate a
 * missing, truncated or malformed document (an unheld lease) so a damaged file
 * can never hand out two leases at once.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError, type NovaErrorCode } from '../errors.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';

/** Schema version written into every lease document. */
export const EXTENSION_LEDGER_LEASE_SCHEMA = 1;

/** Suffix appended to a ledger path to derive its default lease document. */
export const EXTENSION_LEDGER_LEASE_SUFFIX = '.lease';

/** Default lifetime of one acquired lease in ms. */
export const DEFAULT_EXTENSION_LEDGER_LEASE_MS = 15_000;

/** Largest lease lifetime a deployment may configure in ms. */
export const MAX_EXTENSION_LEDGER_LEASE_MS = 600_000;

/** Longest holder id accepted in a lease document. */
export const MAX_EXTENSION_LEDGER_LEASE_HOLDER_ID_LENGTH = 128;

/** Shape a holder id must match so it survives JSON, logs and summaries. */
export const EXTENSION_LEDGER_LEASE_HOLDER_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

const DEFAULT_LEDGER_LEASE_ERROR_CODE: NovaErrorCode = 'E_EXTENSION_RELEASE_STORE_FAILED';

const DEFAULT_LEDGER_LEASE_LABEL = 'extension ledger';

let leaseWriteSequence = 0;

/** One host holding (or having held) a lease, with the period it claimed. */
export interface ExtensionLedgerLeaseHolder {
  /** Stable id of the holding host. */
  readonly id: string;
  /** Epoch ms when the holder acquired the lease. */
  readonly acquiredAt: number;
  /** Epoch ms of the most recent acquisition or renewal. */
  readonly renewedAt: number;
  /** Epoch ms after which the claim lapses unless renewed. */
  readonly expiresAt: number;
}

/** On-disk lease document beside a ledger file. */
export interface ExtensionLedgerLeaseDocument {
  readonly schema: number;
  /** Highest fencing token issued so far; `0` before the first acquisition. */
  readonly token: number;
  /** Current holder, or `null` when the lease was released. */
  readonly holder: ExtensionLedgerLeaseHolder | null;
}

/** Observed lease state at one instant. */
export interface ExtensionLedgerLeaseState {
  /** Highest fencing token issued so far. */
  readonly token: number;
  /** Stored holder even when its claim already lapsed, or `null` when released. */
  readonly holder: ExtensionLedgerLeaseHolder | null;
  /** `true` when a stored holder's claim is no longer live at the instant. */
  readonly expired: boolean;
  /** Remaining ms of the live claim, or `0` when unheld or expired. */
  readonly remainingMs: number;
}

/** Live claim returned to the holder after an acquisition or renewal. */
export interface ExtensionLedgerLeaseGrant {
  /** Lease document path the claim covers. */
  readonly file: string;
  readonly holderId: string;
  /** Fencing token of this claim. */
  readonly token: number;
  readonly acquiredAt: number;
  readonly renewedAt: number;
  readonly expiresAt: number;
}

/** Outcome of one acquisition attempt. */
export type ExtensionLedgerLeaseAcquireResult =
  | { readonly acquired: true; readonly grant: ExtensionLedgerLeaseGrant }
  | {
      readonly acquired: false;
      /** Holder blocking this attempt. */
      readonly holderId: string;
      /** Fencing token of the blocking holder. */
      readonly token: number;
      readonly expiresAt: number;
      readonly remainingMs: number;
    };

/** Shared lock timing overrides for lease operations. */
export interface ExtensionLedgerLeaseLockOptions {
  /** Longest wait for the lease lock in ms (default 2000). */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover lease lock is reclaimed in ms (default 10000). */
  readonly lockStaleMs?: number;
  /** Error code reported when the lease document cannot be locked or written. */
  readonly errorCode?: NovaErrorCode;
  /** Human-readable label used in lease error messages. */
  readonly label?: string;
}

/** Options for acquiring a lease. */
export interface ExtensionLedgerLeaseAcquireOptions extends ExtensionLedgerLeaseLockOptions {
  /** Path of the lease document. */
  readonly file: string;
  /** Stable id of the acquiring host. */
  readonly holderId: string;
  /** Lease lifetime in ms, an integer in `[1, 600000]`; defaults to 15000. */
  readonly leaseMs?: number;
  /** Clock used for lease timestamps; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Options for renewing a held lease. */
export interface ExtensionLedgerLeaseRenewOptions extends ExtensionLedgerLeaseLockOptions {
  readonly file: string;
  readonly holderId: string;
  /** Fencing token returned by the acquisition. */
  readonly token: number;
  readonly leaseMs?: number;
  readonly now?: () => number;
}

/** Options for releasing a held lease. */
export interface ExtensionLedgerLeaseReleaseOptions extends ExtensionLedgerLeaseLockOptions {
  readonly file: string;
  readonly holderId: string;
  readonly token: number;
}

/**
 * Validate a holder id: a non-empty string of at most 128 characters starting
 * with an alphanumeric and continuing with letters, digits or `._:@-`.
 */
export function parseExtensionLedgerLeaseHolderId(value: unknown, path: string): string {
  if (typeof value !== 'string' || !EXTENSION_LEDGER_LEASE_HOLDER_ID_PATTERN.test(value)) {
    throw new ConfigError(
      path,
      `must match ${EXTENSION_LEDGER_LEASE_HOLDER_ID_PATTERN.source}`,
    );
  }
  return value;
}

/** Validate a lease lifetime, materialising the default when omitted. */
export function parseExtensionLedgerLeaseMs(value: unknown, path: string): number {
  return parseExtensionLedgerLockBudget(
    value,
    path,
    DEFAULT_EXTENSION_LEDGER_LEASE_MS,
    MAX_EXTENSION_LEDGER_LEASE_MS,
  );
}

function parseLeaseToken(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ConfigError(path, 'must be a positive integer');
  }
  return value;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Normalize a parsed lease document. A non-object, a foreign schema, a
 * malformed token or a malformed holder degrade to an unheld lease while the
 * highest valid token survives so fencing never moves backwards.
 */
export function parseExtensionLedgerLeaseDocument(value: unknown): ExtensionLedgerLeaseDocument {
  if (!isPlainObject(value) || value['schema'] !== EXTENSION_LEDGER_LEASE_SCHEMA) {
    return { schema: EXTENSION_LEDGER_LEASE_SCHEMA, token: 0, holder: null };
  }
  const rawToken = value['token'];
  const token = isTimestamp(rawToken) ? rawToken : 0;
  const rawHolder = value['holder'];
  if (!isPlainObject(rawHolder)) {
    return { schema: EXTENSION_LEDGER_LEASE_SCHEMA, token, holder: null };
  }
  const id = rawHolder['id'];
  const acquiredAt = rawHolder['acquiredAt'];
  const renewedAt = rawHolder['renewedAt'];
  const expiresAt = rawHolder['expiresAt'];
  if (
    typeof id !== 'string' ||
    !EXTENSION_LEDGER_LEASE_HOLDER_ID_PATTERN.test(id) ||
    !isTimestamp(acquiredAt) ||
    !isTimestamp(renewedAt) ||
    !isTimestamp(expiresAt) ||
    acquiredAt > renewedAt ||
    renewedAt > expiresAt
  ) {
    return { schema: EXTENSION_LEDGER_LEASE_SCHEMA, token, holder: null };
  }
  return {
    schema: EXTENSION_LEDGER_LEASE_SCHEMA,
    token,
    holder: { id, acquiredAt, renewedAt, expiresAt },
  };
}

function readLeaseDocument(file: string): ExtensionLedgerLeaseDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return { schema: EXTENSION_LEDGER_LEASE_SCHEMA, token: 0, holder: null };
  }
  return parseExtensionLedgerLeaseDocument(parsed);
}

function writeLeaseDocument(
  file: string,
  document: ExtensionLedgerLeaseDocument,
  errorCode: NovaErrorCode,
): void {
  const directory = dirname(file);
  leaseWriteSequence += 1;
  const temporary = `${file}.${process.pid}.${leaseWriteSequence}.tmp`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify(document)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file was never created or already moved.
    }
    throw new NovaError(errorCode, `extension ledger lease ${file} could not be written`, {
      file,
    });
  }
}

function lockOptions(
  file: string,
  options: ExtensionLedgerLeaseLockOptions,
): {
  readonly file: string;
  readonly lockTimeoutMs: number;
  readonly lockStaleMs: number;
  readonly errorCode: NovaErrorCode;
  readonly label: string;
} {
  return {
    file,
    lockTimeoutMs: parseExtensionLedgerLockBudget(
      options.lockTimeoutMs,
      'lease.lockTimeoutMs',
      DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
    ),
    lockStaleMs: parseExtensionLedgerLockBudget(
      options.lockStaleMs,
      'lease.lockStaleMs',
      DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
      MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
    ),
    errorCode: options.errorCode ?? DEFAULT_LEDGER_LEASE_ERROR_CODE,
    label: options.label ?? DEFAULT_LEDGER_LEASE_LABEL,
  };
}

function grantOf(file: string, document: ExtensionLedgerLeaseDocument): ExtensionLedgerLeaseGrant {
  const holder = document.holder!;
  return {
    file,
    holderId: holder.id,
    token: document.token,
    acquiredAt: holder.acquiredAt,
    renewedAt: holder.renewedAt,
    expiresAt: holder.expiresAt,
  };
}

/**
 * Attempt to acquire the lease at `file`. An unheld, released or expired lease
 * is taken over with the next fencing token; a live lease held by a different
 * holder answers the blocking holder and its remaining time instead of
 * stealing the claim. Re-acquiring as the current holder advances the token.
 */
export function acquireExtensionLedgerLease(
  options: ExtensionLedgerLeaseAcquireOptions,
): ExtensionLedgerLeaseAcquireResult {
  const holderId = parseExtensionLedgerLeaseHolderId(options.holderId, 'lease.holderId');
  const leaseMs = parseExtensionLedgerLeaseMs(options.leaseMs, 'lease.leaseMs');
  const now = options.now ?? Date.now;
  const lock = lockOptions(options.file, options);
  return withExtensionLedgerLock(lock, () => {
    const document = readLeaseDocument(options.file);
    const at = now();
    const holder = document.holder;
    if (holder !== null && holder.id !== holderId && at < holder.expiresAt) {
      return {
        acquired: false,
        holderId: holder.id,
        token: document.token,
        expiresAt: holder.expiresAt,
        remainingMs: holder.expiresAt - at,
      };
    }
    if (document.token >= Number.MAX_SAFE_INTEGER) {
      throw new NovaError(lock.errorCode, `extension ledger lease ${options.file} token exhausted`, {
        file: options.file,
      });
    }
    const next: ExtensionLedgerLeaseDocument = {
      schema: EXTENSION_LEDGER_LEASE_SCHEMA,
      token: document.token + 1,
      holder: { id: holderId, acquiredAt: at, renewedAt: at, expiresAt: at + leaseMs },
    };
    writeLeaseDocument(options.file, next, lock.errorCode);
    return { acquired: true, grant: grantOf(options.file, next) };
  });
}

/**
 * Renew a live lease. Answers a fresh grant when the stored holder and token
 * still match and the claim has not lapsed; a released, expired or taken-over
 * lease answers `null` so the caller stops acting as the holder. Renewal never
 * shortens a claim when the clock steps backwards.
 */
export function renewExtensionLedgerLease(
  options: ExtensionLedgerLeaseRenewOptions,
): ExtensionLedgerLeaseGrant | null {
  const holderId = parseExtensionLedgerLeaseHolderId(options.holderId, 'lease.holderId');
  const token = parseLeaseToken(options.token, 'lease.token');
  const leaseMs = parseExtensionLedgerLeaseMs(options.leaseMs, 'lease.leaseMs');
  const now = options.now ?? Date.now;
  const lock = lockOptions(options.file, options);
  return withExtensionLedgerLock(lock, () => {
    const document = readLeaseDocument(options.file);
    const holder = document.holder;
    const at = now();
    if (
      holder === null ||
      holder.id !== holderId ||
      document.token !== token ||
      at >= holder.expiresAt
    ) {
      return null;
    }
    const renewedAt = Math.max(at, holder.renewedAt);
    const next: ExtensionLedgerLeaseDocument = {
      schema: EXTENSION_LEDGER_LEASE_SCHEMA,
      token: document.token,
      holder: {
        id: holder.id,
        acquiredAt: holder.acquiredAt,
        renewedAt,
        expiresAt: renewedAt + leaseMs,
      },
    };
    writeLeaseDocument(options.file, next, lock.errorCode);
    return grantOf(options.file, next);
  });
}

/**
 * Release a lease held with the given token. Matching holder and token clear
 * the holder while keeping the highest token, so the next acquisition issues
 * the next fence; a stale or foreign token answers `false` and changes nothing.
 */
export function releaseExtensionLedgerLease(
  options: ExtensionLedgerLeaseReleaseOptions,
): boolean {
  const holderId = parseExtensionLedgerLeaseHolderId(options.holderId, 'lease.holderId');
  const token = parseLeaseToken(options.token, 'lease.token');
  const lock = lockOptions(options.file, options);
  return withExtensionLedgerLock(lock, () => {
    const document = readLeaseDocument(options.file);
    const holder = document.holder;
    if (holder === null || holder.id !== holderId || document.token !== token) return false;
    writeLeaseDocument(
      options.file,
      { schema: EXTENSION_LEDGER_LEASE_SCHEMA, token: document.token, holder: null },
      lock.errorCode,
    );
    return true;
  });
}

/** Read the raw normalized lease document without taking the lock. */
export function readExtensionLedgerLease(file: string): ExtensionLedgerLeaseDocument {
  return readLeaseDocument(file);
}

/** Describe the lease at `now`, including expiry and remaining claim time. */
export function describeExtensionLedgerLease(
  file: string,
  now: number,
): ExtensionLedgerLeaseState {
  const document = readLeaseDocument(file);
  const holder = document.holder;
  if (holder === null) {
    return { token: document.token, holder: null, expired: false, remainingMs: 0 };
  }
  const expired = now >= holder.expiresAt;
  return {
    token: document.token,
    holder,
    expired,
    remainingMs: expired ? 0 : holder.expiresAt - now,
  };
}

/**
 * Run `action` while holding the lease, releasing it unconditionally. When
 * another host holds a live claim a retryable `E_NOT_LEADER` error naming the
 * holder is thrown instead of running the action without ownership.
 */
export function withExtensionLedgerLease<T>(
  options: ExtensionLedgerLeaseAcquireOptions,
  action: (grant: ExtensionLedgerLeaseGrant) => T,
): T {
  const outcome = acquireExtensionLedgerLease(options);
  if (!outcome.acquired) {
    throw new NovaError(
      'E_NOT_LEADER',
      `${options.label ?? DEFAULT_LEDGER_LEASE_LABEL} lease ${options.file} is held by ${outcome.holderId}`,
      {
        file: options.file,
        holderId: outcome.holderId,
        token: outcome.token,
        expiresAt: outcome.expiresAt,
        remainingMs: outcome.remainingMs,
      },
    );
  }
  const grant = outcome.grant;
  try {
    return action(grant);
  } finally {
    releaseExtensionLedgerLease({
      file: options.file,
      holderId: grant.holderId,
      token: grant.token,
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
      ...(options.lockStaleMs === undefined ? {} : { lockStaleMs: options.lockStaleMs }),
      ...(options.errorCode === undefined ? {} : { errorCode: options.errorCode }),
      ...(options.label === undefined ? {} : { label: options.label }),
    });
  }
}
