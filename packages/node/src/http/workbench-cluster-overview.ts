/**
 * Cluster-scoped Workbench overview fan-out.
 *
 * The local overview covers this node only. This collector queries the
 * configured replication synchronization peers over real HTTP and combines
 * their validated overview documents with the local one. Peers are contacted
 * in parallel and isolated: one unreachable, slow or malformed peer becomes a
 * failed row and never fails the request or blocks the other peers. Only
 * configured replication peers are contacted; discovered directory peers stay
 * observational and are never promoted automatically.
 */
import {
  parseWorkbenchOverview,
  summarizeWorkbenchClusterOverview,
  type WorkbenchClusterOverview,
  type WorkbenchClusterPeerOverview,
  type WorkbenchOverview,
} from '@agentix-e/novadb-extension-workbench';

/** One configured replication peer queried for the cluster overview. */
export interface WorkbenchClusterPeer {
  readonly peerId: string;
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Inputs of one cluster overview collection. */
export interface WorkbenchClusterOverviewOptions {
  readonly nodeId: string | null;
  readonly local: WorkbenchOverview;
  readonly peers: readonly WorkbenchClusterPeer[];
  readonly timeoutMs: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

function requestError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `request failed: ${message}`;
}

async function readPeerOverview(
  peer: WorkbenchClusterPeer,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<WorkbenchClusterPeerOverview> {
  const startedAt = now();
  let ok = false;
  let overview: WorkbenchOverview | null = null;
  let error: string | null = null;
  try {
    const response = await fetchImpl(`${peer.baseUrl}/workbench/overview`, {
      method: 'GET',
      headers: { accept: 'application/json', ...(peer.headers ?? {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.text();
      error = `HTTP ${response.status}`;
    } else {
      const body = (await response.json()) as { results?: unknown } | null;
      const parsed = parseWorkbenchOverview(body?.results);
      if (parsed === null) {
        error = 'invalid overview payload';
      } else {
        overview = parsed;
        ok = true;
      }
    }
  } catch (failure) {
    error = requestError(failure);
  }
  return Object.freeze({
    peerId: peer.peerId,
    ok,
    overview,
    error,
    latencyMs: Math.max(0, now() - startedAt),
  });
}

/** Query every configured peer in parallel and summarize the reachable ones. */
export async function collectWorkbenchClusterOverview(
  options: WorkbenchClusterOverviewOptions,
): Promise<WorkbenchClusterOverview> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const peers = await Promise.all(
    options.peers.map((peer) => readPeerOverview(peer, options.timeoutMs, fetchImpl, now)),
  );
  return summarizeWorkbenchClusterOverview(options.local, options.nodeId, peers);
}
