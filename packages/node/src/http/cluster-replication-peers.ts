/**
 * Peer directory discovery for the cluster replication synchronizer.
 *
 * Every node with configured synchronization peers answers
 * `GET /cluster/replication/peers` with its own configured peers and the
 * directory it discovered through them. A refresh queries that directory on
 * every configured seed peer over HTTP, verifies the seed identity and records
 * any peer that is neither the local node nor a configured seed as a
 * discovered peer. Discovery is observational and ephemeral: discovered peers
 * are never contacted or added to synchronization automatically, and their
 * advertised URLs are only exposed after strict validation.
 */
import { isPlainObject } from '../envelope.ts';
import { ConfigError } from '../errors.ts';
import { CLUSTER_CLOCK_NODE_ID_PATTERN } from './cluster-clock.ts';
import {
  CLUSTER_REPLICATION_SYNC_MODES,
  type ClusterReplicationSyncMode,
} from './cluster-replication-sync.ts';

/** Largest number of directory entries accepted from one seed peer. */
export const MAX_CLUSTER_REPLICATION_DIRECTORY_ENTRIES = 64;

/** Largest accepted character length of one advertised peer base URL. */
export const MAX_CLUSTER_REPLICATION_PEER_URL_LENGTH = 512;

/** One configured seed peer the directory queries on refresh. */
export interface ClusterReplicationDirectorySeed {
  readonly peerId: string;
  readonly baseUrl: string;
  readonly mode: ClusterReplicationSyncMode;
  readonly headers?: Readonly<Record<string, string>>;
}

/** One configured synchronization peer exposed in the directory view. */
export interface ClusterReplicationDirectoryConfiguredPeer {
  readonly peerId: string;
  readonly baseUrl: string;
  readonly mode: ClusterReplicationSyncMode;
}

/** One peer discovered through a configured seed peer. */
export interface ClusterReplicationDirectoryDiscoveredPeer {
  readonly peerId: string;
  readonly baseUrl: string;
  readonly via: readonly string[];
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
}

/** Outcome of querying one seed peer during the last refresh. */
export interface ClusterReplicationDirectorySource {
  readonly peerId: string;
  readonly ok: boolean;
  readonly peers: number;
  readonly error: string | null;
}

/** Point-in-time peer directory view served by `GET /cluster/replication/peers`. */
export interface ClusterReplicationPeerDirectoryStatus {
  readonly nodeId: string;
  readonly configured: readonly ClusterReplicationDirectoryConfiguredPeer[];
  readonly discovered: readonly ClusterReplicationDirectoryDiscoveredPeer[];
  readonly refreshedAt: number | null;
  readonly sources: readonly ClusterReplicationDirectorySource[];
}

/** Options building one `ClusterReplicationPeerDirectory`. */
export interface ClusterReplicationPeerDirectoryOptions {
  readonly nodeId: string;
  readonly peers: readonly ClusterReplicationDirectorySeed[];
  readonly timeoutMs: number;
  readonly now: () => number;
  /**
   * Background refresh period in milliseconds; `null` or omitted refreshes
   * only on explicit `refresh()` calls. The server passes the synchronizer's
   * scheduled interval so discovery follows the synchronization cadence.
   */
  readonly refreshIntervalMs?: number | null;
  readonly fetch?: typeof fetch;
}

interface AdvertisedPeer {
  readonly peerId: string;
  readonly baseUrl: string;
  readonly mode: ClusterReplicationSyncMode | null;
}

interface DerivedDiscoveredPeer {
  readonly peerId: string;
  readonly baseUrl: string;
  readonly via: string[];
}

interface SeenPeer {
  readonly firstSeenAt: number;
  lastSeenAt: number;
}

const DIRECTORY_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'peerId',
  'baseUrl',
  'mode',
  'via',
  'firstSeenAt',
  'lastSeenAt',
]);

function parsePeerBaseUrl(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CLUSTER_REPLICATION_PEER_URL_LENGTH
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username.length > 0 || url.password.length > 0) return null;
  return raw.replace(/\/+$/, '');
}

function parseAdvertisedPeer(raw: unknown): AdvertisedPeer | null {
  if (!isPlainObject(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (!DIRECTORY_ENTRY_KEYS.has(key)) return null;
  }
  const peerId = raw['peerId'];
  if (typeof peerId !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(peerId)) return null;
  const baseUrl = parsePeerBaseUrl(raw['baseUrl']);
  if (baseUrl === null) return null;
  const rawMode = raw['mode'];
  if (rawMode === undefined) return Object.freeze({ peerId, baseUrl, mode: null });
  if (
    typeof rawMode !== 'string' ||
    !CLUSTER_REPLICATION_SYNC_MODES.includes(rawMode as ClusterReplicationSyncMode)
  ) {
    return null;
  }
  return Object.freeze({ peerId, baseUrl, mode: rawMode as ClusterReplicationSyncMode });
}

function parseAdvertisedPeers(raw: unknown, expectedPeerId: string): readonly AdvertisedPeer[] {
  const invalid: () => never = () => {
    throw new Error('remote cluster replication peer directory response is invalid');
  };
  if (!isPlainObject(raw)) invalid();
  const results = raw['results'];
  if (!isPlainObject(results)) invalid();
  const nodeId = results['nodeId'];
  if (typeof nodeId !== 'string' || !CLUSTER_CLOCK_NODE_ID_PATTERN.test(nodeId)) invalid();
  if (nodeId !== expectedPeerId) {
    throw new Error(`remote node id ${nodeId} does not match peer ${expectedPeerId}`);
  }
  const configured = results['configured'];
  const discovered = results['discovered'];
  if (!Array.isArray(configured) || !Array.isArray(discovered)) invalid();
  if (configured.length + discovered.length > MAX_CLUSTER_REPLICATION_DIRECTORY_ENTRIES) {
    invalid();
  }
  const peers: AdvertisedPeer[] = [];
  const seen = new Set<string>();
  for (const entry of [...configured, ...discovered]) {
    const parsed = parseAdvertisedPeer(entry);
    if (parsed === null || seen.has(parsed.peerId)) invalid();
    seen.add(parsed.peerId);
    peers.push(parsed);
  }
  return Object.freeze(peers);
}

function describeFailure(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/**
 * Observational directory of configured and discovered replication peers.
 * Refreshes are single-flight: concurrent callers share one in-flight round.
 * Each round queries every seed and retains the last successful listing of a
 * seed that fails. When a refresh interval is configured the directory also
 * refreshes itself in the background until `dispose()` is called.
 */
export class ClusterReplicationPeerDirectory {
  readonly #nodeId: string;
  readonly #seeds: readonly ClusterReplicationDirectorySeed[];
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #refreshIntervalMs: number | null;
  readonly #fetch: typeof fetch;
  readonly #configuredIds: ReadonlySet<string>;
  #advertised = new Map<string, readonly AdvertisedPeer[]>();
  #seen = new Map<string, SeenPeer>();
  #sources: readonly ClusterReplicationDirectorySource[] = Object.freeze([]);
  #refreshedAt: number | null = null;
  #inflight: Promise<ClusterReplicationPeerDirectoryStatus> | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #disposed = false;

  constructor(options: ClusterReplicationPeerDirectoryOptions) {
    this.#nodeId = options.nodeId;
    this.#seeds = options.peers;
    this.#timeoutMs = options.timeoutMs;
    this.#now = options.now;
    const refreshIntervalMs = options.refreshIntervalMs ?? null;
    if (
      refreshIntervalMs !== null &&
      (!Number.isSafeInteger(refreshIntervalMs) || refreshIntervalMs < 1)
    ) {
      throw new ConfigError(
        'clusterReplicationSync.intervalMs',
        'must be a positive integer or null',
      );
    }
    this.#refreshIntervalMs = refreshIntervalMs;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#configuredIds = new Set(options.peers.map((peer) => peer.peerId));
    this.#scheduleNext();
  }

  /** Last known directory view without contacting any peer. */
  status(): ClusterReplicationPeerDirectoryStatus {
    return Object.freeze({
      nodeId: this.#nodeId,
      configured: Object.freeze(
        this.#seeds.map((seed) =>
          Object.freeze({ peerId: seed.peerId, baseUrl: seed.baseUrl, mode: seed.mode }),
        ),
      ),
      discovered: Object.freeze(this.#discovered()),
      refreshedAt: this.#refreshedAt,
      sources: this.#sources,
    });
  }

  /**
   * Query every configured seed once and merge its advertised peers. A call
   * issued while a round is still running joins that round instead of
   * contacting the seeds a second time.
   */
  refresh(): Promise<ClusterReplicationPeerDirectoryStatus> {
    if (this.#inflight !== null) return this.#inflight;
    const pending = this.#runRefresh();
    this.#inflight = pending;
    return pending.finally(() => {
      if (this.#inflight === pending) this.#inflight = null;
    });
  }

  /** Stop background refreshes; an in-flight round still settles normally. */
  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  /** Whether background directory refreshes have been stopped. */
  get disposed(): boolean {
    return this.#disposed;
  }

  #scheduleNext(): void {
    if (this.#refreshIntervalMs === null || this.#disposed) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.refresh().then(() => {
        this.#scheduleNext();
      });
    }, this.#refreshIntervalMs);
    this.#timer.unref();
  }

  async #runRefresh(): Promise<ClusterReplicationPeerDirectoryStatus> {
    const now = this.#now();
    const sources: ClusterReplicationDirectorySource[] = [];
    const advertised = new Map(this.#advertised);
    const observed = new Set<string>();
    for (const seed of this.#seeds) {
      try {
        const listing = await this.#fetchListing(seed);
        advertised.set(seed.peerId, listing);
        for (const entry of listing) {
          if (entry.peerId === this.#nodeId) continue;
          if (this.#configuredIds.has(entry.peerId)) continue;
          observed.add(entry.peerId);
        }
        sources.push(
          Object.freeze({ peerId: seed.peerId, ok: true, peers: listing.length, error: null }),
        );
      } catch (failure) {
        sources.push(
          Object.freeze({
            peerId: seed.peerId,
            ok: false,
            peers: 0,
            error: describeFailure(failure),
          }),
        );
      }
    }
    this.#advertised = advertised;
    this.#sources = Object.freeze(sources);
    this.#refreshedAt = now;
    this.#refreshSeen(observed, now);
    return this.status();
  }

  async #fetchListing(seed: ClusterReplicationDirectorySeed): Promise<readonly AdvertisedPeer[]> {
    const response = await this.#fetch(`${seed.baseUrl}/cluster/replication/peers`, {
      headers: { accept: 'application/json', ...seed.headers },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseAdvertisedPeers(await response.json(), seed.peerId);
  }

  #refreshSeen(observed: ReadonlySet<string>, now: number): void {
    const derived = this.#deriveDiscovered();
    const nextSeen = new Map<string, SeenPeer>();
    for (const entry of derived) {
      const previous = this.#seen.get(entry.peerId);
      if (previous === undefined) {
        nextSeen.set(entry.peerId, { firstSeenAt: now, lastSeenAt: now });
      } else {
        nextSeen.set(entry.peerId, {
          firstSeenAt: previous.firstSeenAt,
          lastSeenAt: observed.has(entry.peerId) ? now : previous.lastSeenAt,
        });
      }
    }
    this.#seen = nextSeen;
  }

  #deriveDiscovered(): DerivedDiscoveredPeer[] {
    const merged = new Map<string, DerivedDiscoveredPeer>();
    for (const seed of this.#seeds) {
      const listing = this.#advertised.get(seed.peerId) ?? [];
      for (const entry of listing) {
        if (entry.peerId === this.#nodeId || this.#configuredIds.has(entry.peerId)) continue;
        const existing = merged.get(entry.peerId);
        if (existing === undefined) {
          merged.set(entry.peerId, {
            peerId: entry.peerId,
            baseUrl: entry.baseUrl,
            via: [seed.peerId],
          });
        } else {
          existing.via.push(seed.peerId);
        }
      }
    }
    return [...merged.values()].sort((left, right) => (left.peerId < right.peerId ? -1 : 1));
  }

  #discovered(): ClusterReplicationDirectoryDiscoveredPeer[] {
    return this.#deriveDiscovered().map((entry) => {
      const seen = this.#seen.get(entry.peerId) as SeenPeer;
      return Object.freeze({
        peerId: entry.peerId,
        baseUrl: entry.baseUrl,
        via: Object.freeze(entry.via.slice()),
        firstSeenAt: seen.firstSeenAt,
        lastSeenAt: seen.lastSeenAt,
      });
    });
  }
}
