/**
 * Durable, cross-process rollout confirmation ledger for extension rollouts.
 *
 * The upstream `ExtensionRolloutCoordinator` keeps confirmations in process
 * memory, so a restart forgets which nodes already confirmed a target and a
 * second node cannot see the first node's report. This ledger implements the
 * same coordinator port over an atomically replaced JSON document: every
 * mutation takes a sibling lock, reloads the document, applies the mutation
 * and writes it back before answering, and every read reloads it. A rollout
 * therefore survives a restart and advances on whichever node observes the
 * confirmation that satisfies the policy, while each process keeps the
 * upstream coordinator semantics and error codes.
 *
 * A missing document is an empty ledger. A document that cannot be read,
 * parsed or replayed fails with `E_EXTENSION_ROLLOUT_STORE_FAILED` or
 * `E_EXTENSION_ROLLOUT_STORE_CORRUPT` instead of silently forgetting which
 * nodes confirmed a version. Writes go through a per-process temporary file
 * renamed into place with mode `0600`; a failed write leaves the previous
 * document intact. A lock held longer than the stale window is reclaimed, so
 * a crashed process cannot block rollouts forever.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  ExtensionRolloutCoordinator,
  type ExtensionRolloutFailure,
  type ExtensionRolloutPhase,
  type ExtensionRolloutPolicy,
  type ExtensionRolloutTarget,
  type ExtensionRolloutVerdict,
  type IExtensionRolloutCoordinator,
} from '@agentix-e/db-node/extension';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';

/** File inside `dataDir` holding the durable rollout confirmation ledger. */
export const EXTENSION_ROLLOUT_FILE = 'extension-rollouts.json';

/** Schema version written to a rollout ledger document. */
export const EXTENSION_ROLLOUT_STORE_SCHEMA = 1;

/** Longest a mutation waits for a held ledger lock when none is configured. */
export const DEFAULT_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS = 2_000;

/** Longest lock wait a deployment may configure. */
export const MAX_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS = 60_000;

/** Age after which a leftover lock is reclaimed when none is configured. */
export const DEFAULT_EXTENSION_ROLLOUT_LOCK_STALE_MS = 10_000;

/** Oldest lock age a deployment may configure before reclaiming it. */
export const MAX_EXTENSION_ROLLOUT_LOCK_STALE_MS = 600_000;

const LOCK_RETRY_MS = 5;
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const VERDICT_KEYS: ReadonlySet<string> = new Set([
  'slotId',
  'version',
  'policy',
  'phase',
  'nodes',
  'confirmed',
  'failed',
  'missing',
  'ready',
  'reason',
]);
const FAILURE_KEYS: ReadonlySet<string> = new Set(['nodeId', 'reason']);

/** Options for {@link ExtensionRolloutLedger}. */
export interface ExtensionRolloutLedgerOptions {
  /** File holding the durable rollout confirmations. */
  readonly file: string;
  /** Longest a mutation waits for a held lock, in milliseconds. */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover lock is reclaimed, in milliseconds. */
  readonly lockStaleMs?: number;
}

function parseLockBudget(value: unknown, path: string, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ConfigError(`extensionRollouts.${path}`, `must be an integer in [1, ${max}]`);
  }
  return value;
}

function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) return false;
  }
  return true;
}

function stringList(value: unknown, allowEmpty: boolean): string[] | null {
  if (!Array.isArray(value)) return null;
  if (!allowEmpty && value.length === 0) return null;
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) return null;
    entries.push(entry);
  }
  return entries;
}

/** Validate the structural shape of one stored verdict, or answer `null`. */
function parseStoredVerdict(value: unknown): ExtensionRolloutVerdict | null {
  if (!isPlainObject(value) || !hasOnlyKeys(value, VERDICT_KEYS)) return null;
  const slotId = value['slotId'];
  const version = value['version'];
  const policy = value['policy'];
  const phase = value['phase'];
  const nodes = stringList(value['nodes'], false);
  const confirmed = stringList(value['confirmed'], true);
  const failedRaw = value['failed'];
  const missing = stringList(value['missing'], true);
  const ready = value['ready'];
  const reason = value['reason'];
  if (typeof slotId !== 'string' || slotId.length === 0) return null;
  if (typeof version !== 'string' || version.length === 0) return null;
  if (policy !== 'all' && policy !== 'quorum') return null;
  if (phase !== 'collecting' && phase !== 'ready' && phase !== 'promoted' && phase !== 'failed') {
    return null;
  }
  if (nodes === null || confirmed === null || missing === null) return null;
  if (!Array.isArray(failedRaw)) return null;
  const failed: ExtensionRolloutFailure[] = [];
  for (const entry of failedRaw) {
    if (!isPlainObject(entry) || !hasOnlyKeys(entry, FAILURE_KEYS)) return null;
    const nodeId = entry['nodeId'];
    if (typeof nodeId !== 'string' || nodeId.length === 0) return null;
    const failureReason = entry['reason'];
    if (failureReason !== undefined && typeof failureReason !== 'string') return null;
    failed.push({ nodeId, ...(failureReason === undefined ? {} : { reason: failureReason }) });
  }
  if (typeof ready !== 'boolean') return null;
  if (reason !== undefined && typeof reason !== 'string') return null;
  return Object.freeze({
    slotId,
    version,
    policy: policy as ExtensionRolloutPolicy,
    phase: phase as ExtensionRolloutPhase,
    nodes,
    confirmed,
    failed,
    missing,
    ready,
    ...(reason === undefined ? {} : { reason }),
  });
}

/** Canonically ordered copy of a verdict so stored and replayed shapes compare. */
function canonicalVerdict(verdict: ExtensionRolloutVerdict): ExtensionRolloutVerdict {
  return {
    slotId: verdict.slotId,
    version: verdict.version,
    policy: verdict.policy,
    phase: verdict.phase,
    nodes: [...verdict.nodes],
    confirmed: [...verdict.confirmed],
    failed: verdict.failed.map((failure) => ({
      nodeId: failure.nodeId,
      ...(failure.reason === undefined ? {} : { reason: failure.reason }),
    })),
    missing: [...verdict.missing],
    ready: verdict.ready,
    ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
  };
}

function sleepSync(ms: number): void {
  Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, ms);
}

/**
 * Rebuild one rollout in the upstream coordinator from its stored verdict.
 * Throws an upstream rollout refusal when the stored verdict is not legal.
 */
function replayRollout(
  coordinator: ExtensionRolloutCoordinator,
  verdict: ExtensionRolloutVerdict,
): ExtensionRolloutVerdict {
  coordinator.open({
    slotId: verdict.slotId,
    version: verdict.version,
    nodes: verdict.nodes,
    policy: verdict.policy,
  });
  for (const node of verdict.confirmed) {
    coordinator.report(verdict.slotId, verdict.version, node, true);
  }
  for (const failure of verdict.failed) {
    coordinator.report(verdict.slotId, verdict.version, failure.nodeId, false, failure.reason);
  }
  if (verdict.phase === 'promoted') {
    coordinator.promote(verdict.slotId, verdict.version);
  } else if (verdict.phase === 'failed' && verdict.reason !== undefined) {
    coordinator.fail(verdict.slotId, verdict.version, verdict.reason);
  }
  return coordinator.verdict(verdict.slotId, verdict.version)!;
}

/**
 * Create the lock file exclusively. Answers `false` when another holder owns
 * it; any other failure means the ledger cannot be written at all.
 */
function tryCreateLock(lock: string, file: string): boolean {
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw new NovaError(
      'E_EXTENSION_ROLLOUT_STORE_FAILED',
      `extension rollout ledger lock ${lock} could not be created`,
      { file, lock },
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
 * Rollout confirmations persisted in a JSON document and shared by every
 * process pointing at the same file.
 *
 * Reads always reload the document, and mutations hold the sibling lock from
 * reload through write-back, so two nodes reporting different confirmations
 * never overwrite each other. Semantics and refusals match the upstream
 * coordinator exactly; only the storage and the lock failure codes are new.
 */
export class ExtensionRolloutLedger implements IExtensionRolloutCoordinator {
  readonly #file: string;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;
  #tempSeq = 0;

  constructor(options: ExtensionRolloutLedgerOptions) {
    const parsed: unknown = options;
    if (!isPlainObject(parsed)) {
      throw new ConfigError('extensionRollouts', 'must be an object');
    }
    const file = parsed['file'];
    if (typeof file !== 'string' || file.length === 0 || file.includes('\0')) {
      throw new ConfigError(
        'extensionRollouts.file',
        'must be a non-empty path without NUL bytes',
      );
    }
    this.#file = file;
    this.#lockTimeoutMs = parseLockBudget(
      parsed['lockTimeoutMs'],
      'lockTimeoutMs',
      DEFAULT_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS,
    );
    this.#lockStaleMs = parseLockBudget(
      parsed['lockStaleMs'],
      'lockStaleMs',
      DEFAULT_EXTENSION_ROLLOUT_LOCK_STALE_MS,
      MAX_EXTENSION_ROLLOUT_LOCK_STALE_MS,
    );
    this.#load();
  }

  /** Path of the rollout document this ledger owns. */
  get file(): string {
    return this.#file;
  }

  open(target: ExtensionRolloutTarget): ExtensionRolloutVerdict {
    return this.#mutate((coordinator) => coordinator.open(target));
  }

  report(
    slotId: string,
    version: string,
    nodeId: string,
    ok: boolean,
    reason?: string,
  ): ExtensionRolloutVerdict {
    return this.#mutate((coordinator) =>
      coordinator.report(slotId, version, nodeId, ok, reason),
    );
  }

  verdict(slotId: string, version: string): ExtensionRolloutVerdict | null {
    return this.#load().verdict(slotId, version);
  }

  promote(slotId: string, version: string): ExtensionRolloutVerdict {
    return this.#mutate((coordinator) => coordinator.promote(slotId, version));
  }

  fail(slotId: string, version: string, reason: string): ExtensionRolloutVerdict {
    return this.#mutate((coordinator) => coordinator.fail(slotId, version, reason));
  }

  close(slotId: string, version: string): void {
    this.#mutate((coordinator) => {
      coordinator.close(slotId, version);
    });
  }

  list(): readonly ExtensionRolloutVerdict[] {
    return this.#load().list();
  }

  #corrupt(detail: string): NovaError {
    return new NovaError(
      'E_EXTENSION_ROLLOUT_STORE_CORRUPT',
      `extension rollout ledger ${this.#file} ${detail}`,
      { file: this.#file },
    );
  }

  #readDocument(): readonly ExtensionRolloutVerdict[] {
    let raw: string;
    try {
      raw = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new NovaError(
        'E_EXTENSION_ROLLOUT_STORE_FAILED',
        `extension rollout ledger ${this.#file} could not be read`,
        { file: this.#file },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw this.#corrupt('is not valid JSON');
    }
    if (
      !isPlainObject(parsed) ||
      parsed['schema'] !== EXTENSION_ROLLOUT_STORE_SCHEMA ||
      !Array.isArray(parsed['rollouts'])
    ) {
      throw this.#corrupt(`does not match schema ${EXTENSION_ROLLOUT_STORE_SCHEMA}`);
    }
    const verdicts: ExtensionRolloutVerdict[] = [];
    const seen = new Set<string>();
    for (const entry of parsed['rollouts']) {
      const verdict = parseStoredVerdict(entry);
      if (verdict === null) throw this.#corrupt('holds an invalid rollout');
      const key = `${verdict.slotId}\u0000${verdict.version}`;
      if (seen.has(key)) throw this.#corrupt('holds a duplicate rollout');
      seen.add(key);
      verdicts.push(verdict);
    }
    return verdicts;
  }

  /** Rebuild the upstream coordinator from the document, validating replay. */
  #load(): ExtensionRolloutCoordinator {
    const coordinator = new ExtensionRolloutCoordinator();
    for (const verdict of this.#readDocument()) {
      const stored = JSON.stringify(canonicalVerdict(verdict));
      let replayed: ExtensionRolloutVerdict;
      try {
        replayed = replayRollout(coordinator, verdict);
      } catch {
        throw this.#corrupt('holds an invalid rollout');
      }
      if (JSON.stringify(canonicalVerdict(replayed)) !== stored) {
        throw this.#corrupt('holds an invalid rollout');
      }
    }
    return coordinator;
  }

  #mutate<T>(action: (coordinator: ExtensionRolloutCoordinator) => T): T {
    const release = this.#acquireLock();
    try {
      const coordinator = this.#load();
      const result = action(coordinator);
      this.#write(coordinator.list());
      return result;
    } finally {
      release();
    }
  }

  #write(verdicts: readonly ExtensionRolloutVerdict[]): void {
    const temp = `${this.#file}.${process.pid}.${this.#tempSeq++}.tmp`;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      writeFileSync(
        temp,
        `${JSON.stringify({
          schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
          rollouts: verdicts.map(canonicalVerdict),
        })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(temp, this.#file);
    } catch {
      try {
        rmSync(temp, { force: true });
      } catch {
        // The temporary path may be a pre-existing directory; the write failed either way.
      }
      throw new NovaError(
        'E_EXTENSION_ROLLOUT_STORE_FAILED',
        `extension rollout ledger ${this.#file} could not be written`,
        { file: this.#file },
      );
    }
  }

  #acquireLock(): () => void {
    const lock = `${this.#file}.lock`;
    const deadline = Date.now() + this.#lockTimeoutMs;
    const staleBefore = Date.now() - this.#lockStaleMs;
    for (;;) {
      if (tryCreateLock(lock, this.#file)) {
        return () => {
          rmSync(lock, { force: true });
        };
      }
      let stale: boolean;
      try {
        stale = statSync(lock).mtimeMs <= staleBefore;
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          rmSync(lock, { force: true });
        } catch {
          throw new NovaError(
            'E_EXTENSION_ROLLOUT_STORE_FAILED',
            `extension rollout ledger lock ${lock} could not be removed`,
            { file: this.#file, lock },
          );
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new NovaError(
          'E_EXTENSION_ROLLOUT_STORE_FAILED',
          `extension rollout ledger lock ${lock} was not released in time`,
          { file: this.#file, lock },
        );
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
}
