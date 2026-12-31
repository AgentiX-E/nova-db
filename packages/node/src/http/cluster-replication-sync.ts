/**
 * Background synchronization for the bidirectional cluster replication
 * register.
 *
 * A node may follow up to sixteen peer nodes over HTTP. Every round pushes the
 * local register export to each peer (chunked to the merge endpoint's batch
 * limit) and then pulls the peer's export into the local ledger. Push runs
 * before pull so that a peer observes a concurrent loser before the local
 * register is overwritten by the winner, which lets both nodes record the same
 * conflict deterministically. Each peer can be limited to `push`, `pull` or
 * both directions.
 *
 * Every peer keeps its own health: a failed round increments its failure
 * streak and pushes the next attempt out with exponential backoff, while a
 * successful round resets the streak. Peers still inside their backoff window
 * are skipped by scheduled rounds until `force` is requested. One slow or
 * broken peer never blocks synchronization with the remaining peers.
 *
 * A pull cursor that predates the peer's retained change window answers
 * `410 Gone` with the peer's current cursor and epoch. The synchronizer then
 * reconciles once from the full export and resumes incremental pulls from the
 * supplied cursor, counting the reset per peer; an unhealthy or malformed
 * expiry document fails the pull without discarding the last committed cursor.
 *
 * Every direction reports the bytes it carried: pushes count the JSON request
 * bodies sent to the peer, pulls count the JSON response bodies received from
 * the peer. Each exchange (one merge, changes or export request) also records
 * its round-trip latency in a fixed-bucket histogram kept in memory.
 *
 * Peer health and applied counters persist best effort to one JSON document;
 * a missing, damaged or foreign document is ignored and synchronization starts
 * from fresh health. Persistence failures never fail a synchronization round
 * because the replicated register persists its own state strictly.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import { CLUSTER_CLOCK_NODE_ID_PATTERN } from './cluster-clock.ts';
import {
  DEFAULT_DURATION_BUCKETS_SECONDS,
  DurationHistogram,
  type DurationHistogramSnapshot,
} from './duration-histogram.ts';
import {
  CLUSTER_REPLICATION_EPOCH_PATTERN,
  MAX_CLUSTER_REPLICATION_CAPACITY,
  MAX_CLUSTER_REPLICATION_LIST_LIMIT,
  MAX_CLUSTER_REPLICATION_MERGE_RECORDS,
  parseClusterReplicationChangeRecord,
  parseClusterReplicationRecord,
  type ClusterReplicationChangeRecord,
  type ClusterReplicationLedger,
  type ClusterReplicationRecord,
} from './cluster-replication.ts';

/** Default sync health document name under `dataDir`. */
export const CLUSTER_REPLICATION_SYNC_FILE = 'cluster-replication-sync.json';

/** Schema version written into every sync health document. */
export const CLUSTER_REPLICATION_SYNC_SCHEMA = 1;

/** Largest number of peer nodes one synchronizer may follow. */
export const MAX_CLUSTER_REPLICATION_SYNC_PEERS = 16;

/** Closed set of supported `clusterReplicationSync` option names. */
export const CLUSTER_REPLICATION_SYNC_OPTION_KEYS: ReadonlySet<string> = new Set([
  'peers',
  'stateFile',
  'intervalMs',
  'backoffBaseMs',
  'backoffMaxMs',
  'timeoutMs',
  'fetch',
  'now',
]);

/** Closed set of supported fields on one configured peer. */
export const CLUSTER_REPLICATION_SYNC_PEER_OPTION_KEYS: ReadonlySet<string> = new Set([
  'peerId',
  'baseUrl',
  'mode',
  'headers',
]);

/** Closed set of synchronization directions accepted per peer. */
export const CLUSTER_REPLICATION_SYNC_MODES = ['pull', 'push', 'both'] as const;

/** Direction of synchronization configured for one peer. */
export type ClusterReplicationSyncMode = (typeof CLUSTER_REPLICATION_SYNC_MODES)[number];

/** Closed set of peer health states reported by `ClusterReplicationSync.status`. */
export const CLUSTER_REPLICATION_SYNC_HEALTH_STATES = ['healthy', 'degraded', 'down'] as const;

/** Coarse health classification of one synchronized peer. */
export type ClusterReplicationSyncHealthState =
  (typeof CLUSTER_REPLICATION_SYNC_HEALTH_STATES)[number];

/** Consecutive failures after which a peer health state becomes `down`. */
export const CLUSTER_REPLICATION_SYNC_DOWN_FAILURES = 3;

/** Default background synchronization interval in milliseconds. */
export const DEFAULT_CLUSTER_REPLICATION_SYNC_INTERVAL_MS = 5_000;

/** Shortest configurable background synchronization interval in milliseconds. */
export const MIN_CLUSTER_REPLICATION_SYNC_INTERVAL_MS = 100;

/** Longest configurable background synchronization interval in milliseconds. */
export const MAX_CLUSTER_REPLICATION_SYNC_INTERVAL_MS = 60_000;

/** Default base delay before retrying a failed peer in milliseconds. */
export const DEFAULT_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS = 1_000;

/** Shortest configurable peer retry base delay in milliseconds. */
export const MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS = 100;

/** Longest configurable peer retry base delay in milliseconds. */
export const MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS = 60_000;

/** Default ceiling of the exponential peer retry backoff in milliseconds. */
export const DEFAULT_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS = 30_000;

/** Shortest configurable peer retry backoff ceiling in milliseconds. */
export const MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS = 100;

/** Longest configurable peer retry backoff ceiling in milliseconds. */
export const MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS = 600_000;

/** Default per-request timeout in milliseconds. */
export const DEFAULT_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS = 5_000;

/** Shortest configurable per-request timeout in milliseconds. */
export const MIN_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS = 100;

/** Longest configurable per-request timeout in milliseconds. */
export const MAX_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS = 60_000;

/** Closed set of query parameters accepted by the manual tick route. */
export const CLUSTER_REPLICATION_SYNC_TICK_QUERY_KEYS: ReadonlySet<string> = new Set(['force']);

/** Largest number of change pages one pull may consume from a single peer. */
export const MAX_CLUSTER_REPLICATION_SYNC_PULL_PAGES = 64;

/** Bucket upper bounds in seconds of the replication exchange latency histogram. */
export const CLUSTER_REPLICATION_EXCHANGE_DURATION_BUCKETS_SECONDS: readonly number[] =
  DEFAULT_DURATION_BUCKETS_SECONDS;

/** Direction of one synchronous replication exchange. */
export type ClusterReplicationExchangeDirection = 'pull' | 'push';

/** In-memory latency histogram of the exchanges with one peer in one direction. */
export interface ClusterReplicationExchangeDuration extends DurationHistogramSnapshot {
  readonly peerId: string;
  readonly mode: ClusterReplicationSyncMode;
  readonly direction: ClusterReplicationExchangeDirection;
}

/** One peer configured for background synchronization. */
export interface ClusterReplicationSyncPeer {
  /** Node identifier expected in the peer's export. */
  readonly peerId: string;
  /** Peer origin such as `http://127.0.0.1:8080`; trailing slashes are removed. */
  readonly baseUrl: string;
  /** Directions synchronized for this peer. */
  readonly mode: ClusterReplicationSyncMode;
  /** Extra request headers such as an authorization token. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** One peer as supplied in `clusterReplicationSync.peers`. */
export interface ClusterReplicationSyncPeerOptions {
  readonly peerId: string;
  readonly baseUrl: string;
  readonly mode?: ClusterReplicationSyncMode;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options accepted by `createNovaServer` under `clusterReplicationSync`. */
export interface ClusterReplicationSyncOptions {
  /** Peer nodes to synchronize with; at most sixteen. */
  readonly peers: readonly ClusterReplicationSyncPeerOptions[];
  /** JSON file persisting peer health; omitted writes `cluster-replication-sync.json`. */
  readonly stateFile?: string | null;
  /** Background interval in milliseconds, or `null` for manual ticks only; defaults to 5000. */
  readonly intervalMs?: number | null;
  /** Base delay before retrying a failed peer in milliseconds; defaults to 1000. */
  readonly backoffBaseMs?: number;
  /** Ceiling of the exponential peer retry backoff in milliseconds; defaults to 30000. */
  readonly backoffMaxMs?: number;
  /** Per-request timeout in milliseconds; defaults to 5000. */
  readonly timeoutMs?: number;
  /** Request implementation; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Clock returning epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Validated `clusterReplicationSync` settings with every default resolved. */
export interface ResolvedClusterReplicationSyncOptions {
  readonly peers: readonly ClusterReplicationSyncPeer[];
  readonly stateFile: string | null;
  readonly intervalMs: number | null;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  readonly timeoutMs: number;
  readonly fetch: typeof fetch | undefined;
  readonly now: () => number;
}

/** Construction options for `ClusterReplicationSync`. */
export interface ClusterReplicationSyncConfig extends ResolvedClusterReplicationSyncOptions {
  readonly ledger: ClusterReplicationLedger;
}

/** Observed health and counters of one synchronized peer. */
export interface ClusterReplicationSyncPeerStatus {
  readonly peerId: string;
  readonly mode: ClusterReplicationSyncMode;
  readonly state: ClusterReplicationSyncHealthState;
  readonly consecutiveFailures: number;
  readonly lastAttemptAt: number | null;
  readonly lastSuccessAt: number | null;
  readonly nextAttemptAt: number | null;
  readonly lastError: string | null;
  /** Register entries applied locally by pulls from this peer. */
  readonly pulled: number;
  /** Register entries the peer applied from pushes by this node. */
  readonly pushed: number;
  /** JSON response body bytes received from this peer by pulls. */
  readonly pulledBytes: number;
  /** JSON request body bytes sent to this peer by pushes. */
  readonly pushedBytes: number;
  /** Conflict records reported in both directions. */
  readonly conflicts: number;
  /** Cursor the last incremental pull reached on the peer, or `null` before the first pull. */
  readonly pullCursor: number | null;
  /** Pull cursor resets recovered after the peer reported an expired cursor. */
  readonly pullResets: number;
}

/** Outcome of one synchronization direction with one peer. */
export interface ClusterReplicationSyncDirectionResult {
  readonly ok: boolean;
  /** Register entries applied by the receiver. */
  readonly applied: number;
  /** Conflict records created by the receiver. */
  readonly conflicts: number;
  /** Register entries sent or received in this direction. */
  readonly records: number;
  /** JSON request body bytes sent or response body bytes received in this direction. */
  readonly bytes: number;
  readonly error: string | null;
}

/** Outcome of synchronizing one peer during one round. */
export interface ClusterReplicationSyncPeerResult {
  readonly peerId: string;
  /** True when the peer was inside its backoff window and was not contacted. */
  readonly skipped: boolean;
  readonly ok: boolean;
  readonly pull: ClusterReplicationSyncDirectionResult | null;
  readonly push: ClusterReplicationSyncDirectionResult | null;
  readonly error: string | null;
}

/** Summary of one completed synchronization round. */
export interface ClusterReplicationSyncRound {
  readonly at: number;
  readonly peers: readonly ClusterReplicationSyncPeerResult[];
}

/** Snapshot of the synchronizer used by `GET /cluster/replication/sync`. */
export interface ClusterReplicationSyncStatus {
  readonly nodeId: string;
  readonly intervalMs: number | null;
  readonly peers: readonly ClusterReplicationSyncPeerStatus[];
  readonly lastRound: ClusterReplicationSyncRound | null;
}

/** Options of one manual or scheduled synchronization round. */
export interface ClusterReplicationSyncRunOptions {
  /** Contact every peer even when it is still inside its backoff window. */
  readonly force?: boolean;
}

/** Parsed query of `POST /cluster/replication/sync/tick`. */
export interface ClusterReplicationSyncTickOptions {
  readonly force: boolean;
}

interface PeerRuntimeState {
  consecutiveFailures: number;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  nextAttemptAt: number | null;
  lastError: string | null;
  pulled: number;
  pushed: number;
  pulledBytes: number;
  pushedBytes: number;
  conflicts: number;
  pullCursor: number | null;
  pullEpoch: string | null;
  pullResets: number;
  legacyPull: boolean;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function storedTimestamp(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

function boundedInteger(
  raw: unknown,
  path: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return raw;
}

function parseSyncPeers(value: unknown): readonly ClusterReplicationSyncPeer[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_CLUSTER_REPLICATION_SYNC_PEERS
  ) {
    throw new ConfigError(
      'clusterReplicationSync.peers',
      `must be an array of 1..${MAX_CLUSTER_REPLICATION_SYNC_PEERS} peer nodes`,
    );
  }
  const seen = new Set<string>();
  const peers: ClusterReplicationSyncPeer[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index] as unknown;
    const itemPath = `clusterReplicationSync.peers[${index}]`;
    if (!isPlainObject(raw)) throw new ConfigError(itemPath, 'must be an object');
    for (const key of Object.keys(raw)) {
      if (!CLUSTER_REPLICATION_SYNC_PEER_OPTION_KEYS.has(key)) {
        throw new ConfigError(`${itemPath}.${key}`, 'is not a supported field');
      }
    }
    const peerId = raw['peerId'];
    if (typeof peerId !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(peerId)) {
      throw new ConfigError(
        `${itemPath}.peerId`,
        'must be a cluster node identifier',
      );
    }
    if (seen.has(peerId)) {
      throw new ConfigError(`${itemPath}.peerId`, 'must not repeat peer ids');
    }
    seen.add(peerId);
    const baseUrl = raw['baseUrl'];
    if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(baseUrl);
    } catch {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    let mode: ClusterReplicationSyncMode = 'both';
    const rawMode = raw['mode'];
    if (rawMode !== undefined) {
      if (typeof rawMode !== 'string' || !CLUSTER_REPLICATION_SYNC_MODES.includes(rawMode as ClusterReplicationSyncMode)) {
        throw new ConfigError(`${itemPath}.mode`, `must be one of ${CLUSTER_REPLICATION_SYNC_MODES.join(', ')}`);
      }
      mode = rawMode as ClusterReplicationSyncMode;
    }
    let headers: Readonly<Record<string, string>> | undefined;
    const rawHeaders = raw['headers'];
    if (rawHeaders !== undefined) {
      if (!isPlainObject(rawHeaders)) {
        throw new ConfigError(`${itemPath}.headers`, 'must be an object of string header values');
      }
      const parsedHeaders: Record<string, string> = {};
      for (const [name, entry] of Object.entries(rawHeaders)) {
        if (typeof entry !== 'string') {
          throw new ConfigError(`${itemPath}.headers.${name}`, 'must be a string');
        }
        parsedHeaders[name] = entry;
      }
      headers = Object.freeze(parsedHeaders);
    }
    peers.push(
      Object.freeze({
        peerId,
        baseUrl: baseUrl.replace(/\/+$/, ''),
        mode,
        ...(headers === undefined ? {} : { headers }),
      }),
    );
  }
  return Object.freeze(peers);
}

/**
 * Validate `clusterReplicationSync` server options. `undefined` or `null`
 * disables synchronization; any other value must be a closed option object
 * with at least one peer and resolves every default.
 */
export function parseClusterReplicationSyncOptions(
  value: unknown,
): ResolvedClusterReplicationSyncOptions | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError('clusterReplicationSync', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!CLUSTER_REPLICATION_SYNC_OPTION_KEYS.has(key)) {
      throw new ConfigError(`clusterReplicationSync.${key}`, 'is not a supported option');
    }
  }
  const peers = parseSyncPeers(value['peers']);
  const rawStateFile = value['stateFile'];
  let stateFile: string | null = null;
  if (rawStateFile !== undefined && rawStateFile !== null) {
    if (typeof rawStateFile !== 'string' || rawStateFile.length === 0) {
      throw new ConfigError('clusterReplicationSync.stateFile', 'must be a non-empty string or null');
    }
    stateFile = rawStateFile;
  }
  const rawInterval = value['intervalMs'];
  let intervalMs: number | null = DEFAULT_CLUSTER_REPLICATION_SYNC_INTERVAL_MS;
  if (rawInterval === null) {
    intervalMs = null;
  } else if (rawInterval !== undefined) {
    intervalMs = boundedInteger(
      rawInterval,
      'clusterReplicationSync.intervalMs',
      DEFAULT_CLUSTER_REPLICATION_SYNC_INTERVAL_MS,
      MIN_CLUSTER_REPLICATION_SYNC_INTERVAL_MS,
      MAX_CLUSTER_REPLICATION_SYNC_INTERVAL_MS,
    );
  }
  const backoffBaseMs = boundedInteger(
    value['backoffBaseMs'],
    'clusterReplicationSync.backoffBaseMs',
    DEFAULT_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS,
    MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS,
    MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS,
  );
  const backoffMaxMs = boundedInteger(
    value['backoffMaxMs'],
    'clusterReplicationSync.backoffMaxMs',
    DEFAULT_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS,
    MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS,
    MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS,
  );
  if (backoffMaxMs < backoffBaseMs) {
    throw new ConfigError(
      'clusterReplicationSync.backoffMaxMs',
      'must be greater than or equal to backoffBaseMs',
    );
  }
  const timeoutMs = boundedInteger(
    value['timeoutMs'],
    'clusterReplicationSync.timeoutMs',
    DEFAULT_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS,
    MIN_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS,
    MAX_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS,
  );
  const rawFetch = value['fetch'];
  if (rawFetch !== undefined && typeof rawFetch !== 'function') {
    throw new ConfigError('clusterReplicationSync.fetch', 'must be a function');
  }
  const rawNow = value['now'];
  if (rawNow !== undefined && typeof rawNow !== 'function') {
    throw new ConfigError('clusterReplicationSync.now', 'must be a function');
  }
  return Object.freeze({
    peers,
    stateFile,
    intervalMs,
    backoffBaseMs,
    backoffMaxMs,
    timeoutMs,
    fetch: rawFetch as typeof fetch | undefined,
    now: (rawNow as (() => number) | undefined) ?? Date.now,
  });
}

/** Parse the query of `POST /cluster/replication/sync/tick`. */
export function parseClusterReplicationSyncTickQuery(
  url: URL,
): ClusterReplicationSyncTickOptions {
  for (const key of url.searchParams.keys()) {
    if (!CLUSTER_REPLICATION_SYNC_TICK_QUERY_KEYS.has(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${key} is not supported here`);
    }
  }
  const rawForce = url.searchParams.get('force');
  if (rawForce === null) return Object.freeze({ force: false });
  if (rawForce !== 'true' && rawForce !== 'false') {
    throw new NovaError('E_VALIDATION_FAILED', 'query force must be "true" or "false"');
  }
  return Object.freeze({ force: rawForce === 'true' });
}

function peerHealthState(failures: number): ClusterReplicationSyncHealthState {
  if (failures === 0) return 'healthy';
  return failures >= CLUSTER_REPLICATION_SYNC_DOWN_FAILURES ? 'down' : 'degraded';
}

function peerBackoffMs(baseMs: number, maxMs: number, failures: number): number {
  const exponent = Math.min(failures - 1, 30);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

function describeFailure(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

function parseMergeResponse(raw: unknown): { applied: number; conflicts: number } {
  if (!isPlainObject(raw)) {
    throw new Error('remote cluster replication merge response is invalid');
  }
  const results = raw['results'];
  if (!isPlainObject(results)) {
    throw new Error('remote cluster replication merge response is invalid');
  }
  const applied = results['applied'];
  if (!isNonNegativeInteger(applied)) {
    throw new Error('remote cluster replication merge response is invalid');
  }
  const conflicts = results['conflicts'];
  if (!Array.isArray(conflicts) || conflicts.some((entry) => typeof entry !== 'string')) {
    throw new Error('remote cluster replication merge response is invalid');
  }
  return { applied, conflicts: conflicts.length };
}

interface ExpiredCursorHint {
  readonly cursor: number;
  readonly epoch: string;
}

/**
 * Read the resumable cursor a peer sends with `410 Gone` when a pull cursor
 * predates its retained change window. The body is advisory: a missing,
 * malformed or non-JSON error document yields `null` and the caller fails the
 * pull after reconciling from a full export.
 */
async function parseExpiredCursorHint(response: Response): Promise<ExpiredCursorHint | null> {
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const context = raw['context'];
  if (!isPlainObject(context)) return null;
  const cursor = context['cursor'];
  if (!isNonNegativeInteger(cursor)) return null;
  const epoch = context['epoch'];
  if (typeof epoch !== 'string' || !CLUSTER_REPLICATION_EPOCH_PATTERN.test(epoch)) return null;
  return Object.freeze({ cursor, epoch });
}

interface ParsedChangesPage {
  readonly nodeId: string;
  readonly epoch: string;
  readonly cursor: number;
  readonly nextSince: number;
  readonly hasMore: boolean;
  readonly records: readonly ClusterReplicationChangeRecord[];
}

function parseChangesResponse(
  raw: unknown,
  expectedPeerId: string,
  since: number,
): ParsedChangesPage {
  const invalid: () => never = () => {
    throw new Error('remote cluster replication changes response is invalid');
  };
  if (!isPlainObject(raw)) invalid();
  const results = raw['results'];
  if (!isPlainObject(results)) invalid();
  const nodeId = results['nodeId'];
  if (typeof nodeId !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(nodeId)) invalid();
  if (nodeId !== expectedPeerId) {
    throw new Error(`remote node id ${nodeId} does not match peer ${expectedPeerId}`);
  }
  const epoch = results['epoch'];
  if (typeof epoch !== 'string' || !CLUSTER_REPLICATION_EPOCH_PATTERN.test(epoch)) invalid();
  if (results['since'] !== since) invalid();
  const cursor = results['cursor'];
  if (!isNonNegativeInteger(cursor)) invalid();
  const nextSince = results['nextSince'];
  if (!isNonNegativeInteger(nextSince)) invalid();
  const hasMore = results['hasMore'];
  if (typeof hasMore !== 'boolean') invalid();
  const total = results['total'];
  if (!isNonNegativeInteger(total)) invalid();
  const rawRecords = results['records'];
  if (!Array.isArray(rawRecords) || rawRecords.length > MAX_CLUSTER_REPLICATION_LIST_LIMIT) {
    invalid();
  }
  const records = rawRecords.map((item) => parseClusterReplicationChangeRecord(item));
  if (nextSince < since || nextSince > cursor) invalid();
  for (const record of records) {
    if (record.revision <= since || record.revision > cursor) invalid();
  }
  if (hasMore) {
    if (records.length === 0) invalid();
    const last = records[records.length - 1]!;
    if (nextSince <= since || nextSince !== last.revision) invalid();
  } else if (nextSince !== cursor) {
    invalid();
  }
  return Object.freeze({
    nodeId,
    epoch,
    cursor,
    nextSince,
    hasMore,
    records: Object.freeze(records),
  });
}

function parseExportResponse(
  raw: unknown,
  expectedPeerId: string,
): { nodeId: string; records: readonly ClusterReplicationRecord[] } {
  if (!isPlainObject(raw)) {
    throw new Error('remote cluster replication export response is invalid');
  }
  const results = raw['results'];
  if (!isPlainObject(results)) {
    throw new Error('remote cluster replication export response is invalid');
  }
  const nodeId = results['nodeId'];
  if (typeof nodeId !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(nodeId)) {
    throw new Error('remote cluster replication export response is invalid');
  }
  if (nodeId !== expectedPeerId) {
    throw new Error(`remote node id ${nodeId} does not match peer ${expectedPeerId}`);
  }
  const rawRecords = results['records'];
  if (!Array.isArray(rawRecords) || rawRecords.length > MAX_CLUSTER_REPLICATION_CAPACITY) {
    throw new Error('remote cluster replication export response is invalid');
  }
  const records = rawRecords.map((item) => parseClusterReplicationRecord(item));
  return { nodeId, records: Object.freeze(records) };
}

/**
 * Synchronizes the local cluster replication register with configured peers
 * over HTTP, tracking per-peer health with bounded exponential backoff.
 */
export class ClusterReplicationSync {
  readonly #ledger: ClusterReplicationLedger;
  readonly #nodeId: string;
  readonly #peers: readonly ClusterReplicationSyncPeer[];
  readonly #stateFile: string | null;
  readonly #intervalMs: number | null;
  readonly #backoffBaseMs: number;
  readonly #backoffMaxMs: number;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #states = new Map<string, PeerRuntimeState>();
  readonly #exchanges = new Map<string, DurationHistogram>();
  #lastRound: ClusterReplicationSyncRound | null = null;
  #writeSequence = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #queue: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(config: ClusterReplicationSyncConfig) {
    this.#ledger = config.ledger;
    this.#nodeId = config.ledger.export().nodeId;
    this.#peers = config.peers;
    if (this.#peers.some((peer) => peer.peerId === this.#nodeId)) {
      throw new ConfigError(
        'clusterReplicationSync.peers',
        `peerId ${this.#nodeId} must not refer to this node`,
      );
    }
    this.#stateFile = config.stateFile;
    this.#intervalMs = config.intervalMs;
    this.#backoffBaseMs = config.backoffBaseMs;
    this.#backoffMaxMs = config.backoffMaxMs;
    this.#timeoutMs = config.timeoutMs;
    this.#fetch = config.fetch ?? globalThis.fetch;
    this.#now = config.now;
    for (const peer of this.#peers) {
      this.#states.set(peer.peerId, {
        consecutiveFailures: 0,
        lastAttemptAt: null,
        lastSuccessAt: null,
        nextAttemptAt: null,
        lastError: null,
        pulled: 0,
        pushed: 0,
        pulledBytes: 0,
        pushedBytes: 0,
        conflicts: 0,
        pullCursor: null,
        pullEpoch: null,
        pullResets: 0,
        legacyPull: false,
      });
    }
    this.#load();
    this.#scheduleNext();
  }

  /** Snapshot of peer health, apply counters and the last completed round. */
  status(): ClusterReplicationSyncStatus {
    return Object.freeze({
      nodeId: this.#nodeId,
      intervalMs: this.#intervalMs,
      peers: Object.freeze(this.#peers.map((peer) => this.#peerStatus(peer))),
      lastRound: this.#lastRound,
    });
  }

  /**
   * Frozen exchange latency histograms observed so far, ordered by configured
   * peer and then pull before push. Peers and directions without any exchange
   * contribute no series.
   */
  exchangeDurations(): readonly ClusterReplicationExchangeDuration[] {
    const durations: ClusterReplicationExchangeDuration[] = [];
    for (const peer of this.#peers) {
      for (const direction of ['pull', 'push'] as const) {
        const histogram = this.#exchanges.get(this.#exchangeKey(peer.peerId, direction));
        if (histogram === undefined) continue;
        const observed = histogram.snapshot();
        durations.push(
          Object.freeze({
            peerId: peer.peerId,
            mode: peer.mode,
            direction,
            count: observed.count,
            sumSeconds: observed.sumSeconds,
            buckets: observed.buckets,
          }),
        );
      }
    }
    return Object.freeze(durations);
  }

  /**
   * Run one synchronization round, serialized behind any earlier round so
   * manual ticks and scheduled ticks never interleave network and ledger work.
   * Peers inside their backoff window are skipped unless `force` is set.
   */
  syncOnce(options: ClusterReplicationSyncRunOptions = {}): Promise<ClusterReplicationSyncRound> {
    const run = this.#queue.then(() => this.#runRound(options.force === true));
    this.#queue = run.then(() => undefined);
    return run;
  }

  /** Stop scheduled rounds; `syncOnce` and `status` stay usable. */
  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** Whether background synchronization has been stopped. */
  get disposed(): boolean {
    return this.#disposed;
  }

  #exchangeKey(peerId: string, direction: ClusterReplicationExchangeDirection): string {
    return `${peerId}\u0000${direction}`;
  }

  /**
   * Send one HTTP exchange and record its round-trip latency in the peer's
   * direction histogram, whether the request resolves or rejects.
   */
  async #timedFetch(
    direction: ClusterReplicationExchangeDirection,
    peerId: string,
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const startedAt = this.#now();
    try {
      return await this.#fetch(url, init);
    } finally {
      const key = this.#exchangeKey(peerId, direction);
      let histogram = this.#exchanges.get(key);
      if (histogram === undefined) {
        histogram = new DurationHistogram();
        this.#exchanges.set(key, histogram);
      }
      histogram.observe(this.#now() - startedAt);
    }
  }

  #scheduleNext(): void {
    if (this.#intervalMs === null || this.#disposed) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.syncOnce().finally(() => {
        this.#scheduleNext();
      });
    }, this.#intervalMs);
    this.#timer.unref();
  }

  async #runRound(force: boolean): Promise<ClusterReplicationSyncRound> {
    const results: ClusterReplicationSyncPeerResult[] = [];
    for (const peer of this.#peers) {
      const state = this.#states.get(peer.peerId)!;
      const now = this.#now();
      if (!force && state.nextAttemptAt !== null && now < state.nextAttemptAt) {
        results.push(
          Object.freeze({
            peerId: peer.peerId,
            skipped: true,
            ok: true,
            pull: null,
            push: null,
            error: null,
          }),
        );
        continue;
      }
      const result = await this.#syncPeer(peer, this.#ledger.export(), state);
      results.push(result);
      this.#recordOutcome(state, result, now);
      this.#persist();
    }
    const round: ClusterReplicationSyncRound = Object.freeze({
      at: this.#now(),
      peers: Object.freeze(results),
    });
    this.#lastRound = round;
    return round;
  }

  async #syncPeer(
    peer: ClusterReplicationSyncPeer,
    local: { readonly nodeId: string; readonly records: readonly ClusterReplicationRecord[] },
    state: PeerRuntimeState,
  ): Promise<ClusterReplicationSyncPeerResult> {
    let push: ClusterReplicationSyncDirectionResult | null = null;
    let pull: ClusterReplicationSyncDirectionResult | null = null;
    if (peer.mode === 'push' || peer.mode === 'both') {
      push = await this.#push(peer, local);
    }
    if (peer.mode === 'pull' || peer.mode === 'both') {
      pull = await this.#pull(peer, state);
    }
    const errors: string[] = [];
    if (push !== null && !push.ok) errors.push(push.error!);
    if (pull !== null && !pull.ok) errors.push(pull.error!);
    const error = errors.length === 0 ? null : errors.join('; ');
    return Object.freeze({
      peerId: peer.peerId,
      skipped: false,
      ok: error === null,
      pull,
      push,
      error,
    });
  }

  async #push(
    peer: ClusterReplicationSyncPeer,
    local: { readonly nodeId: string; readonly records: readonly ClusterReplicationRecord[] },
  ): Promise<ClusterReplicationSyncDirectionResult> {
    let applied = 0;
    let conflicts = 0;
    let records = 0;
    let bytes = 0;
    if (local.records.length === 0) {
      return Object.freeze({ ok: true, applied, conflicts, records, bytes, error: null });
    }
    try {
      for (
        let offset = 0;
        offset < local.records.length;
        offset += MAX_CLUSTER_REPLICATION_MERGE_RECORDS
      ) {
        const chunk = local.records.slice(offset, offset + MAX_CLUSTER_REPLICATION_MERGE_RECORDS);
        const body = JSON.stringify({ peerId: local.nodeId, records: chunk });
        const response = await this.#timedFetch(
          'push',
          peer.peerId,
          `${peer.baseUrl}/cluster/replication/merge`,
          {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
              ...peer.headers,
            },
            body,
            signal: AbortSignal.timeout(this.#timeoutMs),
          },
        );
        bytes += Buffer.byteLength(body, 'utf8');
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const outcome = parseMergeResponse(await response.json());
        applied += outcome.applied;
        conflicts += outcome.conflicts;
        records += chunk.length;
      }
      return Object.freeze({ ok: true, applied, conflicts, records, bytes, error: null });
    } catch (failure) {
      return Object.freeze({
        ok: false,
        applied,
        conflicts,
        records,
        bytes,
        error: describeFailure(failure),
      });
    }
  }

  async #pull(
    peer: ClusterReplicationSyncPeer,
    state: PeerRuntimeState,
  ): Promise<ClusterReplicationSyncDirectionResult> {
    if (state.legacyPull) return this.#pullExport(peer);
    let applied = 0;
    let conflicts = 0;
    let records = 0;
    let bytes = 0;
    let pages = 0;
    let restarted = false;
    let expired = false;
    let expectedEpoch = state.pullEpoch;
    let since = state.pullCursor ?? 0;
    try {
      for (;;) {
        if (pages >= MAX_CLUSTER_REPLICATION_SYNC_PULL_PAGES) {
          throw new Error('remote cluster replication changes response exceeded the page limit');
        }
        const response = await this.#timedFetch(
          'pull',
          peer.peerId,
          `${peer.baseUrl}/cluster/replication/changes?since=${since}&limit=${MAX_CLUSTER_REPLICATION_LIST_LIMIT}`,
          {
            headers: { accept: 'application/json', ...peer.headers },
            signal: AbortSignal.timeout(this.#timeoutMs),
          },
        );
        if (response.status === 404) {
          if (pages > 0) throw new Error('HTTP 404');
          state.legacyPull = true;
          state.pullCursor = null;
          state.pullEpoch = null;
          return this.#pullExport(peer);
        }
        if (response.status === 410) {
          if (expired) throw new Error('HTTP 410');
          expired = true;
          const hint = await parseExpiredCursorHint(response);
          const reconciled = await this.#pullExport(peer);
          applied += reconciled.applied;
          conflicts += reconciled.conflicts;
          records += reconciled.records;
          bytes += reconciled.bytes;
          if (!reconciled.ok) {
            return Object.freeze({
              ok: false,
              applied,
              conflicts,
              records,
              bytes,
              error: reconciled.error,
            });
          }
          if (hint === null) {
            throw new Error(
              'remote cluster replication expired cursor response is missing a resumable cursor',
            );
          }
          state.pullResets += 1;
          expectedEpoch = hint.epoch;
          state.pullEpoch = hint.epoch;
          state.pullCursor = hint.cursor;
          since = hint.cursor;
          continue;
        }
        if (response.status === 400) {
          if (restarted) throw new Error('HTTP 400');
          restarted = true;
          expectedEpoch = null;
          since = 0;
          continue;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        bytes += Buffer.byteLength(text, 'utf8');
        const page = parseChangesResponse(JSON.parse(text) as unknown, peer.peerId, since);
        if (expectedEpoch !== null && page.epoch !== expectedEpoch) {
          if (restarted) {
            throw new Error('remote cluster replication epoch changed repeatedly');
          }
          restarted = true;
          expectedEpoch = null;
          since = 0;
          continue;
        }
        const baseRecords = page.records.map(
          (record): ClusterReplicationRecord => ({
            target: record.target,
            key: record.key,
            sha256: record.sha256,
            size: record.size,
            deleted: record.deleted,
            origin: record.origin,
            stamp: record.stamp,
            floor: record.floor,
          }),
        );
        const merged = this.#ledger.merge({ peerId: peer.peerId, records: baseRecords });
        applied += merged.applied;
        conflicts += merged.conflicts.length;
        records += baseRecords.length;
        expectedEpoch = page.epoch;
        state.pullEpoch = page.epoch;
        state.pullCursor = page.nextSince;
        pages += 1;
        if (!page.hasMore) break;
        since = page.nextSince;
      }
      return Object.freeze({ ok: true, applied, conflicts, records, bytes, error: null });
    } catch (failure) {
      return Object.freeze({
        ok: false,
        applied,
        conflicts,
        records,
        bytes,
        error: describeFailure(failure),
      });
    }
  }

  async #pullExport(
    peer: ClusterReplicationSyncPeer,
  ): Promise<ClusterReplicationSyncDirectionResult> {
    let bytes = 0;
    try {
      const response = await this.#timedFetch(
        'pull',
        peer.peerId,
        `${peer.baseUrl}/cluster/replication/export`,
        {
          headers: { accept: 'application/json', ...peer.headers },
          signal: AbortSignal.timeout(this.#timeoutMs),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      bytes = Buffer.byteLength(text, 'utf8');
      const exported = parseExportResponse(JSON.parse(text) as unknown, peer.peerId);
      const merged = this.#ledger.merge({ peerId: exported.nodeId, records: exported.records });
      return Object.freeze({
        ok: true,
        applied: merged.applied,
        conflicts: merged.conflicts.length,
        records: exported.records.length,
        bytes,
        error: null,
      });
    } catch (failure) {
      return Object.freeze({
        ok: false,
        applied: 0,
        conflicts: 0,
        records: 0,
        bytes,
        error: describeFailure(failure),
      });
    }
  }

  #recordOutcome(
    state: PeerRuntimeState,
    result: ClusterReplicationSyncPeerResult,
    now: number,
  ): void {
    state.lastAttemptAt = now;
    state.pulled += result.pull?.applied ?? 0;
    state.pushed += result.push?.applied ?? 0;
    state.pulledBytes += result.pull?.bytes ?? 0;
    state.pushedBytes += result.push?.bytes ?? 0;
    state.conflicts += (result.pull?.conflicts ?? 0) + (result.push?.conflicts ?? 0);
    if (result.ok) {
      state.consecutiveFailures = 0;
      state.lastError = null;
      state.nextAttemptAt = null;
      state.lastSuccessAt = now;
      return;
    }
    state.consecutiveFailures += 1;
    state.lastError = result.error;
    state.nextAttemptAt = now + peerBackoffMs(
      this.#backoffBaseMs,
      this.#backoffMaxMs,
      state.consecutiveFailures,
    );
  }

  #peerStatus(peer: ClusterReplicationSyncPeer): ClusterReplicationSyncPeerStatus {
    const state = this.#states.get(peer.peerId)!;
    return Object.freeze({
      peerId: peer.peerId,
      mode: peer.mode,
      state: peerHealthState(state.consecutiveFailures),
      consecutiveFailures: state.consecutiveFailures,
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      nextAttemptAt: state.nextAttemptAt,
      lastError: state.lastError,
      pulled: state.pulled,
      pushed: state.pushed,
      pulledBytes: state.pulledBytes,
      pushedBytes: state.pushedBytes,
      conflicts: state.conflicts,
      pullCursor: state.pullCursor,
      pullResets: state.pullResets,
    });
  }

  #load(): void {
    const file = this.#stateFile;
    if (file === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    if (parsed['schema'] !== CLUSTER_REPLICATION_SYNC_SCHEMA) return;
    if (parsed['nodeId'] !== this.#nodeId) return;
    const peers = isPlainObject(parsed['peers']) ? parsed['peers'] : {};
    for (const peer of this.#peers) {
      const raw = peers[peer.peerId];
      if (!isPlainObject(raw)) continue;
      const state = this.#states.get(peer.peerId)!;
      if (isNonNegativeInteger(raw['consecutiveFailures'])) {
        state.consecutiveFailures = raw['consecutiveFailures'];
      }
      const lastAttemptAt = storedTimestamp(raw['lastAttemptAt']);
      if (lastAttemptAt !== undefined) state.lastAttemptAt = lastAttemptAt;
      const lastSuccessAt = storedTimestamp(raw['lastSuccessAt']);
      if (lastSuccessAt !== undefined) state.lastSuccessAt = lastSuccessAt;
      const nextAttemptAt = storedTimestamp(raw['nextAttemptAt']);
      if (nextAttemptAt !== undefined) state.nextAttemptAt = nextAttemptAt;
      if (raw['lastError'] === null || typeof raw['lastError'] === 'string') {
        state.lastError = raw['lastError'];
      }
      if (isNonNegativeInteger(raw['pulled'])) state.pulled = raw['pulled'];
      if (isNonNegativeInteger(raw['pushed'])) state.pushed = raw['pushed'];
      if (isNonNegativeInteger(raw['pulledBytes'])) state.pulledBytes = raw['pulledBytes'];
      if (isNonNegativeInteger(raw['pushedBytes'])) state.pushedBytes = raw['pushedBytes'];
      if (isNonNegativeInteger(raw['conflicts'])) state.conflicts = raw['conflicts'];
      if (isNonNegativeInteger(raw['pullResets'])) state.pullResets = raw['pullResets'];
      const pullCursor = raw['pullCursor'];
      const pullEpoch = raw['pullEpoch'];
      const validCursor = pullCursor === null || isNonNegativeInteger(pullCursor);
      const validEpoch =
        pullEpoch === null ||
        (typeof pullEpoch === 'string' && CLUSTER_REPLICATION_EPOCH_PATTERN.test(pullEpoch));
      if (validCursor && validEpoch && (pullCursor === null) === (pullEpoch === null)) {
        state.pullCursor = pullCursor as number | null;
        state.pullEpoch = pullEpoch as string | null;
      }
    }
  }

  #persist(): void {
    const file = this.#stateFile;
    if (file === null) return;
    this.#writeSequence += 1;
    const temporary = `${file}.${process.pid}.${this.#writeSequence}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const peers: Record<
        string,
        {
          consecutiveFailures: number;
          lastAttemptAt: number | null;
          lastSuccessAt: number | null;
          nextAttemptAt: number | null;
          lastError: string | null;
          pulled: number;
          pushed: number;
          pulledBytes: number;
          pushedBytes: number;
          conflicts: number;
          pullCursor: number | null;
          pullEpoch: string | null;
          pullResets: number;
        }
      > = {};
      for (const [peerId, state] of this.#states) {
        peers[peerId] = {
          consecutiveFailures: state.consecutiveFailures,
          lastAttemptAt: state.lastAttemptAt,
          lastSuccessAt: state.lastSuccessAt,
          nextAttemptAt: state.nextAttemptAt,
          lastError: state.lastError,
          pulled: state.pulled,
          pushed: state.pushed,
          pulledBytes: state.pulledBytes,
          pushedBytes: state.pushedBytes,
          conflicts: state.conflicts,
          pullCursor: state.pullCursor,
          pullEpoch: state.pullEpoch,
          pullResets: state.pullResets,
        };
      }
      const document = {
        schema: CLUSTER_REPLICATION_SYNC_SCHEMA,
        nodeId: this.#nodeId,
        peers,
      };
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, file);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created, was already moved or cannot be removed.
      }
    }
  }
}
