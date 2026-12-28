/**
 * Cross-writer sequence ledger for extension approval alarm events.
 *
 * When several NovaDB nodes publish alarm events into one shared alarm
 * stream (a shared journal or a replicated fleet), a per-process counter
 * would hand out colliding sequence numbers. This ledger is a small JSON
 * document beside the shared alarm journal: every `allocate` call takes the
 * cross-process ledger lock, reads the next sequence, records which origin
 * received it and atomically rewrites the document, so concurrent writers
 * allocate one gap-free, strictly increasing sequence each.
 *
 * Reads are tolerant: a missing, malformed or foreign document starts again
 * from one, invalid allocation counters and origins are ignored and unknown
 * keys are dropped. A lock or write failure refuses with
 * `E_EXTENSION_ALARM_SEQUENCE_FAILED` and leaves the ledger untouched
 * instead of duplicating a sequence.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';

/** Schema version written into every alarm sequence ledger document. */
export const EXTENSION_APPROVAL_ALARM_SEQUENCE_SCHEMA = 1;

/** Shape a writer origin must match so it survives JSON, logs and exports. */
export const EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/** Allocator that hands each alarm event its globally ordered sequence. */
export interface ExtensionApprovalAlarmSequenceAllocator {
  /** Reserve the next sequence for one origin; sequences never repeat. */
  allocate(origin: string): number;
}

/** Immutable view of the sequence ledger: the next sequence and per-origin totals. */
export interface ExtensionApprovalAlarmSequenceSnapshot {
  readonly next: number;
  readonly allocations: Readonly<Record<string, number>>;
}

/** Options for one alarm sequence ledger. */
export interface ExtensionApprovalAlarmSequenceLedgerOptions {
  /** JSON document holding the next sequence and per-origin allocation totals. */
  readonly file: string;
  /** Longest wait for the shared ledger lock, in milliseconds. */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover ledger lock is reclaimed, in milliseconds. */
  readonly lockStaleMs?: number;
}

const SEQUENCE_OPTION_KEYS: ReadonlySet<string> = new Set([
  'file',
  'lockTimeoutMs',
  'lockStaleMs',
]);

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Durable, lock-protected alarm sequence ledger shared by every writer.
 *
 * Use one ledger file per shared alarm journal or replicated fleet. Each
 * `allocate` is serialized across processes by the ledger lock, persists the
 * incremented counter before answering and updates the per-origin totals used
 * by status projections. `snapshot` reads without locking or writing.
 */
export class ExtensionApprovalAlarmSequenceLedger
  implements ExtensionApprovalAlarmSequenceAllocator
{
  readonly #file: string;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  #writeSequence = 0;

  constructor(options: ExtensionApprovalAlarmSequenceLedgerOptions) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarmSequenceLedger', 'must be an object');
    }
    for (const key of Object.keys(options)) {
      if (!SEQUENCE_OPTION_KEYS.has(key)) {
        throw new ConfigError(
          `extensionApprovalAlarmSequenceLedger.${key}`,
          'is not a supported field',
        );
      }
    }
    const file = options.file;
    if (typeof file !== 'string' || file.length === 0) {
      throw new ConfigError(
        'extensionApprovalAlarmSequenceLedger.file',
        'must be a non-empty string',
      );
    }
    this.#file = file;
    this.#lockTimeoutMs = parseExtensionLedgerLockBudget(
      options.lockTimeoutMs,
      'extensionApprovalAlarmSequenceLedger.lockTimeoutMs',
      DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
    );
    this.#lockStaleMs = parseExtensionLedgerLockBudget(
      options.lockStaleMs,
      'extensionApprovalAlarmSequenceLedger.lockStaleMs',
      DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
      MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
    );
  }

  /** Path of the JSON sequence document. */
  get file(): string {
    return this.#file;
  }

  /**
   * Read the ledger without locking or writing: the next sequence and the
   * per-origin allocation totals. Missing, malformed or foreign documents
   * answer `{ next: 1, allocations: {} }`.
   */
  snapshot(): ExtensionApprovalAlarmSequenceSnapshot {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      parsed = null;
    }
    if (
      !isPlainObject(parsed) ||
      parsed['schema'] !== EXTENSION_APPROVAL_ALARM_SEQUENCE_SCHEMA ||
      !isPositiveSafeInteger(parsed['next'])
    ) {
      return Object.freeze({ next: 1, allocations: Object.freeze({}) });
    }
    const allocations: Record<string, number> = {};
    const raw = parsed['allocations'];
    if (isPlainObject(raw)) {
      for (const [origin, count] of Object.entries(raw)) {
        if (EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN.test(origin) && isPositiveSafeInteger(count)) {
          allocations[origin] = count;
        }
      }
    }
    return Object.freeze({
      next: parsed['next'],
      allocations: Object.freeze(allocations),
    });
  }

  /**
   * Reserve the next sequence for `origin` under the cross-process ledger
   * lock and persist the incremented ledger before answering. Refuses an
   * invalid origin with `E_VALIDATION_FAILED` and an exhausted counter, lock
   * timeout or write failure with `E_EXTENSION_ALARM_SEQUENCE_FAILED`.
   */
  allocate(origin: string): number {
    if (typeof origin !== 'string' || !EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN.test(origin)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'alarm origin must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
        { origin },
      );
    }
    return withExtensionLedgerLock(
      {
        file: this.#file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: 'E_EXTENSION_ALARM_SEQUENCE_FAILED',
        label: 'extension alarm sequence ledger',
      },
      () => {
        const current = this.snapshot();
        if (current.next >= Number.MAX_SAFE_INTEGER) {
          throw new NovaError(
            'E_EXTENSION_ALARM_SEQUENCE_FAILED',
            `extension alarm sequence ledger ${this.#file} is exhausted`,
            { file: this.#file },
          );
        }
        const next = current.next + 1;
        const previous = Object.hasOwn(current.allocations, origin)
          ? (current.allocations[origin] as number)
          : 0;
        const allocations: Record<string, number> = {
          ...current.allocations,
          [origin]: previous + 1,
        };
        this.#write(next, allocations);
        return current.next;
      },
    );
  }

  #write(next: number, allocations: Readonly<Record<string, number>>): void {
    const temporary = `${this.#file}.${process.pid}.${this.#writeSequence}.tmp`;
    this.#writeSequence += 1;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      writeFileSync(
        temporary,
        `${JSON.stringify({
          schema: EXTENSION_APPROVAL_ALARM_SEQUENCE_SCHEMA,
          next,
          allocations,
        })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(temporary, this.#file);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created, was already moved or is not removable.
      }
      throw new NovaError(
        'E_EXTENSION_ALARM_SEQUENCE_FAILED',
        `extension alarm sequence ledger ${this.#file} could not be written`,
        { file: this.#file },
      );
    }
  }
}
