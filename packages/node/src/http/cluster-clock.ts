/**
 * Cluster-wide hybrid logical clock (HLC) and causal watermark.
 *
 * Every node that takes part in cross-node observation owns one monotonic
 * hybrid logical clock: a physical millisecond reading paired with a bounded
 * logical counter and the node identifier. Timestamps are comparable across
 * nodes (`wallMs`, then `counter`, then `nodeId`) regardless of wall-clock
 * skew, they survive restarts through one small JSON document, and merging a
 * peer timestamp (`observe`) never moves the clock backwards: a remote wall
 * ahead of the local wall is adopted and the local counter advances past it,
 * while an equal wall adopts the larger counter.
 *
 * On top of the clock a causal watermark records, for every observed peer,
 * the highest peer stamp this node has seen (`cluster-watermark.json`).
 * `snapshot()` reports the local clock, the sorted peer entries and the
 * unified watermark, the maximum of the local clock and every peer entry, so
 * any reader can ask which causal progress a view already covers. `waitFor`
 * is the read barrier: it resolves immediately when the unified watermark
 * already covers a target stamp, otherwise it polls (without ticking the
 * clock) until a peer observation raises the watermark or the bounded timeout
 * expires with `reached: false`.
 *
 * Observation is driven by fleet replication (pull and push ingestion) or
 * directly through `POST /cluster/clock/observe`. The module carries no
 * transport: the HTTP routes live in the server and call these primitives.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';

/** Default cluster clock state file name under `dataDir`. */
export const CLUSTER_CLOCK_FILE = 'cluster-clock.json';

/** Schema version written into the cluster clock state document. */
export const CLUSTER_CLOCK_SCHEMA = 1;

/** Default causal watermark state file name under `dataDir`. */
export const CLUSTER_WATERMARK_FILE = 'cluster-watermark.json';

/** Schema version written into the causal watermark state document. */
export const CLUSTER_WATERMARK_SCHEMA = 1;

/** Pattern of a node identifier used in clock stamps and peer entries. */
export const CLUSTER_CLOCK_NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Canonical pattern of a formatted hybrid logical clock stamp. */
export const CLUSTER_CLOCK_STAMP_PATTERN =
  /^(0|[1-9][0-9]{0,15})-(0|[1-9][0-9]{0,5})-([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

/** Largest logical counter a stamp may carry before the wall advances. */
export const MAX_CLUSTER_CLOCK_COUNTER = 999_999;

/** Closed set of supported `clusterClock` option names. */
export const CLUSTER_CLOCK_OPTION_KEYS: ReadonlySet<string> = new Set([
  'nodeId',
  'stateFile',
  'watermarkStateFile',
  'now',
]);

/** Closed set of fields accepted by `POST /cluster/clock/observe`. */
export const CLUSTER_CLOCK_OBSERVE_BODY_KEYS: ReadonlySet<string> = new Set(['clock']);

/** Closed set of fields accepted by `POST /cluster/watermark/wait`. */
export const CLUSTER_WATERMARK_WAIT_BODY_KEYS: ReadonlySet<string> = new Set([
  'minStamp',
  'timeoutMs',
]);

/** Default bound of a causal watermark wait in milliseconds. */
export const DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS = 5_000;

/** Smallest accepted causal watermark wait bound in milliseconds. */
export const MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS = 0;

/** Largest accepted causal watermark wait bound in milliseconds. */
export const MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS = 60_000;

/** Poll interval of a causal watermark wait in milliseconds. */
export const CLUSTER_WATERMARK_WAIT_POLL_MS = 20;

/** Largest number of peers one causal watermark tracks. */
export const CLUSTER_WATERMARK_MAX_PEERS = 64;

/** One comparable hybrid logical clock stamp. */
export interface ClusterClockStamp {
  readonly wallMs: number;
  readonly counter: number;
  readonly nodeId: string;
}

/** `clusterClock` server option accepted by the composition root. */
export interface ClusterClockOptions {
  /** Stable node identifier embedded in every local stamp. */
  readonly nodeId: string;
  /** JSON file persisting the clock; `null` keeps it in memory. */
  readonly stateFile?: string | null;
  /** JSON file persisting observed peer watermarks; `null` keeps them in memory. */
  readonly watermarkStateFile?: string | null;
  /** Clock returning epoch milliseconds for deterministic tests. */
  readonly now?: () => number;
}

/** Validated `clusterClock` settings with every default resolved. */
export interface ResolvedClusterClockOptions {
  readonly nodeId: string;
  readonly stateFile: string | null;
  readonly watermarkStateFile: string | null;
  readonly now: (() => number) | null;
}

/** Constructor input of `ClusterClock`. */
export interface ClusterClockStoreOptions {
  readonly nodeId: string;
  readonly stateFile: string | null;
  readonly now?: () => number;
}

/** Constructor input of `CausalWatermark`. */
export interface CausalWatermarkStoreOptions {
  readonly clock: ClusterClock;
  readonly stateFile: string | null;
}

/** Highest stamp observed for one peer node. */
export interface CausalPeerWatermark {
  readonly peerId: string;
  readonly clock: string;
}

/** Unified causal watermark of one node. */
export interface CausalWatermarkSnapshot {
  readonly nodeId: string;
  readonly clock: string;
  readonly watermark: string;
  readonly peers: readonly CausalPeerWatermark[];
}

/** Verdict of one causal watermark wait. */
export interface CausalWatermarkWaitResult {
  readonly reached: boolean;
  readonly watermark: string;
  readonly waitedMs: number;
}

/** Parsed request of `POST /cluster/watermark/wait`. */
export interface ClusterWatermarkWaitRequest {
  readonly minStamp: ClusterClockStamp;
  readonly timeoutMs: number;
}

function isStamp(value: unknown): value is ClusterClockStamp {
  if (!isPlainObject(value)) return false;
  const wallMs = value['wallMs'];
  const counter = value['counter'];
  const nodeId = value['nodeId'];
  return (
    typeof wallMs === 'number' &&
    Number.isSafeInteger(wallMs) &&
    wallMs >= 0 &&
    typeof counter === 'number' &&
    Number.isInteger(counter) &&
    counter >= 0 &&
    counter <= MAX_CLUSTER_CLOCK_COUNTER &&
    typeof nodeId === 'string' &&
    CLUSTER_CLOCK_NODE_ID_PATTERN.test(nodeId)
  );
}

function invalidStamp(what: string): NovaError {
  return new NovaError(
    'E_VALIDATION_FAILED',
    `${what} must be a cluster clock stamp "<wallMs>-<counter>-<nodeId>"`,
  );
}

/** Format one stamp into its canonical `<wallMs>-<counter>-<nodeId>` text. */
export function formatClusterClockStamp(stamp: ClusterClockStamp): string {
  return `${stamp.wallMs}-${stamp.counter}-${stamp.nodeId}`;
}

/** Parse canonical stamp text, or return `null` when the text is malformed. */
export function parseClusterClockStamp(value: string): ClusterClockStamp | null {
  if (typeof value !== 'string') return null;
  const match = CLUSTER_CLOCK_STAMP_PATTERN.exec(value);
  if (match === null) return null;
  const wallMs = Number(match[1]);
  const counter = Number(match[2]);
  const nodeId = match[3]!;
  if (!Number.isSafeInteger(wallMs) || counter > MAX_CLUSTER_CLOCK_COUNTER) return null;
  return Object.freeze({ wallMs, counter, nodeId });
}

/**
 * Total order of two stamps: wall milliseconds, then logical counter, then
 * the node identifier. Returns a negative number, zero or a positive number.
 */
export function compareClusterClockStamps(left: ClusterClockStamp, right: ClusterClockStamp): number {
  if (left.wallMs !== right.wallMs) return left.wallMs < right.wallMs ? -1 : 1;
  if (left.counter !== right.counter) return left.counter < right.counter ? -1 : 1;
  if (left.nodeId === right.nodeId) return 0;
  return left.nodeId < right.nodeId ? -1 : 1;
}

/**
 * Parse and validate the `clusterClock` server option. `undefined` and `null`
 * disable the feature (the `/cluster/clock` and `/cluster/watermark` routes
 * answer 404), a node identifier is required otherwise.
 */
export function parseClusterClockOptions(value: unknown): ResolvedClusterClockOptions | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError('clusterClock', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!CLUSTER_CLOCK_OPTION_KEYS.has(key)) {
      throw new ConfigError(`clusterClock.${key}`, 'is not a supported option');
    }
  }
  const nodeId = value['nodeId'];
  if (typeof nodeId !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(nodeId)) {
    throw new ConfigError(
      'clusterClock.nodeId',
      'must be a node identifier matching [A-Za-z0-9][A-Za-z0-9._-]{0,63}',
    );
  }
  const rawStateFile = value['stateFile'];
  let stateFile: string | null = null;
  if (rawStateFile !== undefined && rawStateFile !== null) {
    if (typeof rawStateFile !== 'string' || rawStateFile.length === 0) {
      throw new ConfigError(
        'clusterClock.stateFile',
        'must be a non-empty string or null',
      );
    }
    stateFile = rawStateFile;
  }
  const rawWatermarkStateFile = value['watermarkStateFile'];
  let watermarkStateFile: string | null = null;
  if (rawWatermarkStateFile !== undefined && rawWatermarkStateFile !== null) {
    if (typeof rawWatermarkStateFile !== 'string' || rawWatermarkStateFile.length === 0) {
      throw new ConfigError(
        'clusterClock.watermarkStateFile',
        'must be a non-empty string or null',
      );
    }
    watermarkStateFile = rawWatermarkStateFile;
  }
  const rawNow = value['now'];
  if (rawNow !== undefined && typeof rawNow !== 'function') {
    throw new ConfigError('clusterClock.now', 'must be a function');
  }
  return Object.freeze({
    nodeId,
    stateFile,
    watermarkStateFile,
    now: (rawNow as (() => number) | undefined) ?? null,
  });
}

/** Parse and validate the body of `POST /cluster/clock/observe`. */
export function parseClusterClockObserveBody(body: unknown): ClusterClockStamp {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (!CLUSTER_CLOCK_OBSERVE_BODY_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
  const clock = body['clock'];
  if (typeof clock !== 'string') throw invalidStamp('body.clock');
  const parsed = parseClusterClockStamp(clock);
  if (parsed === null) throw invalidStamp('body.clock');
  return parsed;
}

/** Parse and validate the body of `POST /cluster/watermark/wait`. */
export function parseClusterWatermarkWaitBody(body: unknown): ClusterWatermarkWaitRequest {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (!CLUSTER_WATERMARK_WAIT_BODY_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
    }
  }
  const rawMinStamp = body['minStamp'];
  if (typeof rawMinStamp !== 'string') throw invalidStamp('body.minStamp');
  const minStamp = parseClusterClockStamp(rawMinStamp);
  if (minStamp === null) throw invalidStamp('body.minStamp');
  const rawTimeout = body['timeoutMs'];
  let timeoutMs = DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS;
  if (rawTimeout !== undefined) {
    if (
      typeof rawTimeout !== 'number' ||
      !Number.isInteger(rawTimeout) ||
      rawTimeout < MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS ||
      rawTimeout > MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `body.timeoutMs must be an integer in [${MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS}, ${MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS}]`,
      );
    }
    timeoutMs = rawTimeout;
  }
  return Object.freeze({ minStamp, timeoutMs });
}

/**
 * Node-local hybrid logical clock persisted to one JSON document.
 *
 * The physical reading is floored to milliseconds; a reading at or behind
 * the last stamp increments the logical counter (carrying into the wall after
 * `MAX_CLUSTER_CLOCK_COUNTER`), a reading ahead of it resets the counter.
 * `observe` folds a remote stamp into the local clock without ever moving it
 * backwards. Each mutation persists the clock before taking effect, so a
 * restart resumes at or above the last issued stamp and a failed write leaves
 * the in-memory stamp untouched.
 */
export class ClusterClock {
  readonly #nodeId: string;
  readonly #stateFile: string | null;
  readonly #rawNow: () => number;
  #stamp: ClusterClockStamp;
  #writeSequence = 0;

  constructor(options: ClusterClockStoreOptions) {
    if (
      typeof options.nodeId !== 'string' ||
      !CLUSTER_CLOCK_NODE_ID_PATTERN.test(options.nodeId)
    ) {
      throw new ConfigError(
        'clusterClock.nodeId',
        'must be a node identifier matching [A-Za-z0-9][A-Za-z0-9._-]{0,63}',
      );
    }
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new ConfigError('clusterClock.now', 'must be a function');
    }
    this.#nodeId = options.nodeId;
    this.#stateFile = options.stateFile;
    this.#rawNow = options.now ?? (() => Date.now());
    const loaded = this.#load();
    if (loaded !== null) {
      this.#stamp = loaded;
    } else {
      this.#stamp = Object.freeze({
        wallMs: this.#physicalNow(),
        counter: 0,
        nodeId: this.#nodeId,
      });
    }
  }

  /** Current local stamp without ticking the clock. */
  read(): ClusterClockStamp {
    return this.#stamp;
  }

  /** Tick the clock for a local event and persist the new stamp. */
  now(): ClusterClockStamp {
    const physical = this.#physicalNow();
    const current = this.#stamp;
    let next: ClusterClockStamp;
    if (physical > current.wallMs) {
      next = Object.freeze({ wallMs: physical, counter: 0, nodeId: this.#nodeId });
    } else if (current.counter < MAX_CLUSTER_CLOCK_COUNTER) {
      next = Object.freeze({
        wallMs: current.wallMs,
        counter: current.counter + 1,
        nodeId: this.#nodeId,
      });
    } else {
      next = Object.freeze({ wallMs: current.wallMs + 1, counter: 0, nodeId: this.#nodeId });
    }
    this.#commit(next);
    return next;
  }

  /**
   * Fold a remote stamp into the local clock and persist the merged stamp.
   * The merged wall is the larger of both walls; equal walls adopt the larger
   * counter plus one, and each side's own reading advances its counter by one.
   */
  observe(remote: ClusterClockStamp): ClusterClockStamp {
    if (!isStamp(remote)) throw invalidStamp('remote clock');
    const local = this.#stamp;
    const wallMs = Math.max(local.wallMs, remote.wallMs);
    let counter: number;
    if (local.wallMs === wallMs && remote.wallMs === wallMs) {
      counter = Math.max(local.counter, remote.counter) + 1;
    } else if (local.wallMs === wallMs) {
      counter = local.counter + 1;
    } else {
      counter = remote.counter + 1;
    }
    let next: ClusterClockStamp;
    if (counter > MAX_CLUSTER_CLOCK_COUNTER) {
      next = Object.freeze({ wallMs: wallMs + 1, counter: 0, nodeId: this.#nodeId });
    } else {
      next = Object.freeze({ wallMs, counter, nodeId: this.#nodeId });
    }
    this.#commit(next);
    return next;
  }

  #physicalNow(): number {
    const reading = this.#rawNow();
    if (typeof reading !== 'number' || !Number.isFinite(reading) || reading < 0) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'cluster clock must return a finite non-negative millisecond value',
      );
    }
    return Math.floor(reading);
  }

  #commit(next: ClusterClockStamp): void {
    this.#persist(next);
    this.#stamp = next;
  }

  #load(): ClusterClockStamp | null {
    const file = this.#stateFile;
    if (file === null || !existsSync(file)) return null;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!isPlainObject(raw)) return null;
      if (raw['schema'] !== CLUSTER_CLOCK_SCHEMA) return null;
      if (raw['nodeId'] !== this.#nodeId) return null;
      const wallMs = raw['wallMs'];
      const counter = raw['counter'];
      if (
        typeof wallMs !== 'number' ||
        !Number.isSafeInteger(wallMs) ||
        wallMs < 0 ||
        typeof counter !== 'number' ||
        !Number.isInteger(counter) ||
        counter < 0 ||
        counter > MAX_CLUSTER_CLOCK_COUNTER
      ) {
        return null;
      }
      return Object.freeze({ wallMs, counter, nodeId: this.#nodeId });
    } catch {
      return null;
    }
  }

  #persist(stamp: ClusterClockStamp): void {
    const file = this.#stateFile;
    if (file === null) return;
    this.#writeSequence += 1;
    const temporary = `${file}.${process.pid}.${this.#writeSequence}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const document = {
        schema: CLUSTER_CLOCK_SCHEMA,
        nodeId: this.#nodeId,
        wallMs: stamp.wallMs,
        counter: stamp.counter,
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
        // The temporary file was never created or is already gone.
      }
      throw new NovaError(
        'E_CLUSTER_CLOCK_STATE_FAILED',
        'cluster clock state could not be persisted',
      );
    }
  }
}

/**
 * Highest observed stamp of every peer node plus the unified causal
 * watermark (the maximum of the local clock and all peer entries).
 *
 * Peer entries only move forward: a smaller or equal observation is ignored
 * and the local node is never listed as a peer. The table persists to one
 * JSON document so watermarks survive restarts, and waits poll the snapshot
 * without ticking the clock until the watermark covers the target stamp.
 */
export class CausalWatermark {
  readonly #clock: ClusterClock;
  readonly #nodeId: string;
  readonly #stateFile: string | null;
  readonly #peers = new Map<string, ClusterClockStamp>();
  #writeSequence = 0;

  constructor(options: CausalWatermarkStoreOptions) {
    this.#clock = options.clock;
    this.#nodeId = options.clock.read().nodeId;
    this.#stateFile = options.stateFile;
    this.#load();
  }

  /** Unified watermark, local clock and sorted peer entries. */
  snapshot(): CausalWatermarkSnapshot {
    const local = this.#clock.read();
    let highest = local;
    const peers: CausalPeerWatermark[] = [];
    for (const [peerId, peerStamp] of [...this.#peers].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    )) {
      peers.push(Object.freeze({ peerId, clock: formatClusterClockStamp(peerStamp) }));
      if (compareClusterClockStamps(peerStamp, highest) > 0) highest = peerStamp;
    }
    return Object.freeze({
      nodeId: this.#nodeId,
      clock: formatClusterClockStamp(local),
      watermark: formatClusterClockStamp(highest),
      peers: Object.freeze(peers),
    });
  }

  /**
   * Record the highest stamp observed for one peer. Observations at or below
   * the stored stamp are ignored, the local node is never recorded as a peer
   * and the tracked peer count is bounded by `CLUSTER_WATERMARK_MAX_PEERS`.
   */
  observePeer(peerId: string, stamp: ClusterClockStamp): CausalWatermarkSnapshot {
    if (typeof peerId !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(peerId)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'peer id must be a node identifier matching [A-Za-z0-9][A-Za-z0-9._-]{0,63}',
      );
    }
    if (!isStamp(stamp)) throw invalidStamp('peer clock');
    if (peerId === this.#nodeId) return this.snapshot();
    const existing = this.#peers.get(peerId);
    if (existing !== undefined && compareClusterClockStamps(stamp, existing) <= 0) {
      return this.snapshot();
    }
    if (existing === undefined && this.#peers.size >= CLUSTER_WATERMARK_MAX_PEERS) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `cluster watermark tracks at most ${CLUSTER_WATERMARK_MAX_PEERS} peers`,
      );
    }
    const next = new Map(this.#peers);
    next.set(peerId, stamp);
    this.#persist(next);
    this.#peers.set(peerId, stamp);
    return this.snapshot();
  }

  /**
   * Wait until the unified watermark covers `minStamp` or the bounded timeout
   * expires. The clock is not ticked while waiting, so the verdict reflects
   * observed causal progress rather than elapsed wall time.
   */
  async waitFor(minStamp: ClusterClockStamp, timeoutMs: number): Promise<CausalWatermarkWaitResult> {
    if (!isStamp(minStamp)) throw invalidStamp('watermark target');
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS ||
      timeoutMs > MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `watermark wait timeoutMs must be an integer in [${MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS}, ${MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS}]`,
      );
    }
    const started = Date.now();
    for (;;) {
      const snapshot = this.snapshot();
      const current = parseClusterClockStamp(snapshot.watermark);
      if (current !== null && compareClusterClockStamps(current, minStamp) >= 0) {
        return Object.freeze({
          reached: true,
          watermark: snapshot.watermark,
          waitedMs: Math.max(0, Date.now() - started),
        });
      }
      const elapsed = Date.now() - started;
      if (elapsed >= timeoutMs) {
        return Object.freeze({
          reached: false,
          watermark: snapshot.watermark,
          waitedMs: Math.max(0, elapsed),
        });
      }
      await delay(Math.min(CLUSTER_WATERMARK_WAIT_POLL_MS, timeoutMs - elapsed));
    }
  }

  #load(): void {
    const file = this.#stateFile;
    if (file === null || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!isPlainObject(raw)) return;
      if (raw['schema'] !== CLUSTER_WATERMARK_SCHEMA) return;
      if (raw['nodeId'] !== this.#nodeId) return;
      const peers = raw['peers'];
      if (!isPlainObject(peers)) return;
      const entries = Object.entries(peers);
      if (entries.length > CLUSTER_WATERMARK_MAX_PEERS) return;
      const loaded = new Map<string, ClusterClockStamp>();
      for (const [peerId, value] of entries) {
        if (!CLUSTER_CLOCK_NODE_ID_PATTERN.test(peerId) || typeof value !== 'string') return;
        const stamp = parseClusterClockStamp(value);
        if (stamp === null) return;
        loaded.set(peerId, stamp);
      }
      this.#peers.clear();
      for (const [peerId, stamp] of loaded) this.#peers.set(peerId, stamp);
    } catch {
      // A damaged or unreadable document starts an empty peer table.
    }
  }

  #persist(peers: Map<string, ClusterClockStamp>): void {
    const file = this.#stateFile;
    if (file === null) return;
    this.#writeSequence += 1;
    const temporary = `${file}.${process.pid}.${this.#writeSequence}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const entries: Record<string, string> = {};
      for (const [peerId, stamp] of peers) {
        entries[peerId] = formatClusterClockStamp(stamp);
      }
      const document = {
        schema: CLUSTER_WATERMARK_SCHEMA,
        nodeId: this.#nodeId,
        peers: entries,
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
        // The temporary file was never created or is already gone.
      }
      throw new NovaError(
        'E_CLUSTER_WATERMARK_STATE_FAILED',
        'cluster watermark state could not be persisted',
      );
    }
  }
}
