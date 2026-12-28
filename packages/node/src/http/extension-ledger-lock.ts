/**
 * Cross-process lock shared by the durable extension ledgers.
 *
 * A ledger mutation takes a sibling `<file>.lock` around reload, change and
 * atomic write-back, so two processes pointing at the same document serialize
 * instead of overwriting each other. A lock older than the stale window, or a
 * dangling symlink left in its place, is reclaimed, so a crashed holder cannot
 * block mutations forever; a lock that cannot be removed or waited out fails
 * with the ledger's own retryable store error code instead of silently
 * dropping the mutation. When a refused lock disappears before its state can
 * be inspected, the waiter retries without removing a lock another process may
 * have just created.
 */
import { closeSync, lstatSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError, NovaError, type NovaErrorCode } from '../errors.ts';

/** Default longest wait for a held ledger lock. */
export const DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS = 2_000;

/** Largest lock wait a deployment may configure. */
export const MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS = 60_000;

/** Default age after which a leftover ledger lock is reclaimed. */
export const DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS = 10_000;

/** Oldest lock age a deployment may configure before reclaiming it. */
export const MAX_EXTENSION_LEDGER_LOCK_STALE_MS = 600_000;

const LOCK_RETRY_MS = 5;
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** Everything a ledger supplies to the shared lock. */
export interface ExtensionLedgerLockOptions {
  readonly file: string;
  readonly lockTimeoutMs: number;
  readonly lockStaleMs: number;
  readonly errorCode: NovaErrorCode;
  readonly label: string;
}

/** Validate one lock timing option, materialising its default. */
export function parseExtensionLedgerLockBudget(
  value: unknown,
  path: string,
  fallback: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ConfigError(path, `must be an integer in [1, ${max}]`);
  }
  return value;
}

function sleepSync(ms: number): void {
  Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, ms);
}

/**
 * Create the lock file exclusively. Answers `false` when another holder owns
 * it; any other failure means the ledger cannot be written at all.
 */
function tryCreateLock(lock: string, options: ExtensionLedgerLockOptions): boolean {
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw new NovaError(
      options.errorCode,
      `${options.label} lock ${lock} could not be created`,
      { file: options.file, lock },
    );
  }
  try {
    writeFileSync(fd, `${process.pid}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Run `action` while holding the ledger lock, releasing it unconditionally.
 *
 * Waiting honours `lockTimeoutMs`; a lock entry older than `lockStaleMs` or a
 * symlink occupying the lock path is reclaimed before retrying, while a lock
 * that vanished after a refused create is simply retried.
 */
export function withExtensionLedgerLock<T>(
  options: ExtensionLedgerLockOptions,
  action: () => T,
): T {
  try {
    mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
  } catch {
    throw new NovaError(
      options.errorCode,
      `${options.label} directory for ${options.file} could not be created`,
      { file: options.file },
    );
  }
  const lock = `${options.file}.lock`;
  const deadline = Date.now() + options.lockTimeoutMs;
  const staleBefore = Date.now() - options.lockStaleMs;
  for (;;) {
    if (tryCreateLock(lock, options)) {
      try {
        return action();
      } finally {
        rmSync(lock, { force: true });
      }
    }
    // `lstat` inspects the lock itself: a symlink (including a dangling one)
    // or an entry older than the stale window is reclaimable, while a lock
    // that vanished after `open` refused it was already released and must not
    // be removed blindly because another process may hold a fresh one.
    let stale = false;
    const lockState = lstatSync(lock, { throwIfNoEntry: false });
    if (lockState !== undefined) {
      stale = lockState.isSymbolicLink() || lockState.mtimeMs <= staleBefore;
    }
    if (stale) {
      try {
        rmSync(lock, { force: true });
      } catch {
        throw new NovaError(
          options.errorCode,
          `${options.label} lock ${lock} could not be removed`,
          { file: options.file, lock },
        );
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new NovaError(
        options.errorCode,
        `${options.label} lock ${lock} was not released in time`,
        { file: options.file, lock },
      );
    }
    sleepSync(LOCK_RETRY_MS);
  }
}
