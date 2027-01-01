/**
 * Cluster-scoped Workbench overview history fan-out.
 *
 * The local history covers this node only. This collector queries the
 * configured replication synchronization peers over real HTTP, validates each
 * peer's history document and merges the reachable series with the local one.
 * Peers are contacted in parallel and isolated: one unreachable, slow or
 * malformed peer becomes a failed row and never fails the request or blocks
 * the other peers. Only configured replication peers are contacted; discovered
 * directory peers stay observational and are never promoted automatically.
 */
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  parseWorkbenchOverviewHistory,
  summarizeWorkbenchClusterHistory,
  type WorkbenchClusterHistory,
  type WorkbenchClusterPeerHistory,
  type WorkbenchOverviewHistory,
  type WorkbenchOverviewHistoryQuery,
} from '@agentix-e/novadb-extension-workbench';
import type { WorkbenchClusterPeer } from './workbench-cluster-overview.ts';

/** Inputs of one cluster history collection. */
export interface WorkbenchClusterHistoryOptions {
  readonly nodeId: string | null;
  readonly local: WorkbenchOverviewHistory;
  readonly peers: readonly WorkbenchClusterPeer[];
  readonly timeoutMs: number;
  readonly query?: WorkbenchOverviewHistoryQuery;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

function requestError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `request failed: ${message}`;
}

function peerHistoryUrl(baseUrl: string, query: WorkbenchOverviewHistoryQuery | undefined): string {
  const params = new URLSearchParams({ limit: String(MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT) });
  if (query?.since !== undefined && query.since !== null) params.set('since', String(query.since));
  if (query?.until !== undefined && query.until !== null) params.set('until', String(query.until));
  if (query?.before !== undefined && query.before !== null) params.set('before', String(query.before));
  return `${baseUrl}/workbench/overview/history?${params.toString()}`;
}

async function readPeerHistory(
  peer: WorkbenchClusterPeer,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  now: () => number,
  query: WorkbenchOverviewHistoryQuery | undefined,
): Promise<WorkbenchClusterPeerHistory> {
  const startedAt = now();
  let ok = false;
  let history: WorkbenchOverviewHistory | null = null;
  let error: string | null = null;
  try {
    const response = await fetchImpl(
      peerHistoryUrl(peer.baseUrl, query),
      {
        method: 'GET',
        headers: { accept: 'application/json', ...(peer.headers ?? {}) },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!response.ok) {
      await response.text();
      error = `HTTP ${response.status}`;
    } else {
      const body = (await response.json()) as { results?: unknown } | null;
      const parsed = parseWorkbenchOverviewHistory(body?.results);
      if (parsed === null) {
        error = 'invalid history payload';
      } else {
        history = parsed;
        ok = true;
      }
    }
  } catch (failure) {
    error = requestError(failure);
  }
  return Object.freeze({
    peerId: peer.peerId,
    ok,
    history,
    error,
    latencyMs: Math.max(0, now() - startedAt),
  });
}

/** Query every configured peer in parallel and merge the reachable histories. */
export async function collectWorkbenchClusterHistory(
  options: WorkbenchClusterHistoryOptions,
): Promise<WorkbenchClusterHistory> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const peers = await Promise.all(
    options.peers.map((peer) =>
      readPeerHistory(peer, options.timeoutMs, fetchImpl, now, options.query),
    ),
  );
  return summarizeWorkbenchClusterHistory({
    nodeId: options.nodeId,
    local: options.local,
    peers,
    ...(options.query === undefined ? {} : { query: options.query }),
  });
}
