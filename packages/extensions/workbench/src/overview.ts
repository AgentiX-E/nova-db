/**
 * Workbench system overview summaries.
 *
 * The overview projects the node's unified metrics snapshot into a small,
 * bounded shape for the Workbench reference page. It only reads counters and
 * status fields from the injected source; it never contacts peers, never
 * mutates state and never fabricates a configured section that the node did
 * not provide.
 */

/** Replication ledger, synchronizer and directory metrics read by the overview. */
export interface WorkbenchOverviewReplicationInput {
  readonly nodeId: string;
  readonly replication: {
    readonly records: number;
    readonly bytes: number;
    readonly conflicts: number;
  };
  readonly sync: {
    readonly peers: readonly { readonly state: string }[];
  } | null;
  readonly directory: {
    readonly configured: number;
    readonly discovered: number;
    readonly stale: boolean;
  } | null;
}

/** Unified metrics snapshot fields consumed by the overview summary. */
export interface WorkbenchOverviewMetrics {
  readonly replication: WorkbenchOverviewReplicationInput | null;
  readonly storageEvents: {
    readonly activeStreams: number;
    readonly openedStreams: number;
    readonly droppedFrames: number;
  };
  readonly http: {
    readonly requests: readonly { readonly route: string; readonly count: number }[];
  };
  readonly queries: {
    readonly requests: readonly { readonly outcome: string; readonly count: number }[];
    readonly rows: readonly { readonly rows: number }[];
  };
  readonly extensions: {
    readonly slots: readonly unknown[];
    readonly approvals: { readonly total: number; readonly pending: number };
  } | null;
  readonly runProgress: {
    readonly runs: {
      readonly running: number;
      readonly succeeded: number;
      readonly failed: number;
      readonly cancelled: number;
    };
    readonly events: number;
  } | null;
}

/** Replication summary shown on the Workbench overview. */
export interface WorkbenchOverviewReplication {
  readonly configured: boolean;
  readonly nodeId: string | null;
  readonly records: number;
  readonly bytes: number;
  readonly conflicts: number;
  readonly sync: {
    readonly configured: boolean;
    readonly peers: number;
    readonly healthy: number;
    readonly degraded: number;
    readonly down: number;
  };
  readonly directory: {
    readonly configured: boolean;
    readonly seeds: number;
    readonly discovered: number;
    readonly stale: boolean;
  };
}

/** Frozen projection of the node's unified metrics for the Workbench overview. */
export interface WorkbenchOverview {
  readonly replication: WorkbenchOverviewReplication;
  readonly requests: {
    readonly total: number;
    readonly routes: number;
  };
  readonly queries: {
    readonly total: number;
    readonly ok: number;
    readonly error: number;
    readonly rows: number;
  };
  readonly extensions: {
    readonly configured: boolean;
    readonly slots: number;
    readonly approvalsTotal: number;
    readonly approvalsPending: number;
  };
  readonly storage: {
    readonly activeStreams: number;
    readonly openedStreams: number;
    readonly droppedFrames: number;
  };
  readonly runs: {
    readonly configured: boolean;
    readonly running: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly events: number;
  };
}

function sumCounts(entries: readonly { readonly count: number }[]): number {
  let total = 0;
  for (const entry of entries) total += entry.count;
  return total;
}

function summarizeReplication(
  input: WorkbenchOverviewReplicationInput | null,
): WorkbenchOverviewReplication {
  if (input === null) {
    return Object.freeze({
      configured: false,
      nodeId: null,
      records: 0,
      bytes: 0,
      conflicts: 0,
      sync: Object.freeze({
        configured: false,
        peers: 0,
        healthy: 0,
        degraded: 0,
        down: 0,
      }),
      directory: Object.freeze({
        configured: false,
        seeds: 0,
        discovered: 0,
        stale: false,
      }),
    });
  }
  let healthy = 0;
  let degraded = 0;
  let down = 0;
  const peers = input.sync === null ? [] : input.sync.peers;
  for (const peer of peers) {
    if (peer.state === 'healthy') healthy += 1;
    else if (peer.state === 'degraded') degraded += 1;
    else down += 1;
  }
  const directory = input.directory === null ? null : input.directory;
  return Object.freeze({
    configured: true,
    nodeId: input.nodeId,
    records: input.replication.records,
    bytes: input.replication.bytes,
    conflicts: input.replication.conflicts,
    sync: Object.freeze({
      configured: input.sync !== null,
      peers: peers.length,
      healthy,
      degraded,
      down,
    }),
    directory: Object.freeze({
      configured: directory !== null,
      seeds: directory === null ? 0 : directory.configured,
      discovered: directory === null ? 0 : directory.discovered,
      stale: directory !== null && directory.stale,
    }),
  });
}

/** Project one unified metrics snapshot into the bounded Workbench overview. */
export function summarizeWorkbenchOverview(input: WorkbenchOverviewMetrics): WorkbenchOverview {
  const requests = input.http.requests;
  let ok = 0;
  let error = 0;
  for (const entry of input.queries.requests) {
    if (entry.outcome === 'ok') ok += entry.count;
    if (entry.outcome === 'error') error += entry.count;
  }
  let queryRows = 0;
  for (const entry of input.queries.rows) queryRows += entry.rows;
  const extensions = input.extensions;
  const runProgress = input.runProgress;
  return Object.freeze({
    replication: summarizeReplication(input.replication),
    requests: Object.freeze({
      total: sumCounts(requests),
      routes: requests.length,
    }),
    queries: Object.freeze({
      total: sumCounts(input.queries.requests),
      ok,
      error,
      rows: queryRows,
    }),
    extensions: Object.freeze({
      configured: extensions !== null,
      slots: extensions === null ? 0 : extensions.slots.length,
      approvalsTotal: extensions === null ? 0 : extensions.approvals.total,
      approvalsPending: extensions === null ? 0 : extensions.approvals.pending,
    }),
    storage: Object.freeze({
      activeStreams: input.storageEvents.activeStreams,
      openedStreams: input.storageEvents.openedStreams,
      droppedFrames: input.storageEvents.droppedFrames,
    }),
    runs: Object.freeze({
      configured: runProgress !== null,
      running: runProgress === null ? 0 : runProgress.runs.running,
      succeeded: runProgress === null ? 0 : runProgress.runs.succeeded,
      failed: runProgress === null ? 0 : runProgress.runs.failed,
      cancelled: runProgress === null ? 0 : runProgress.runs.cancelled,
      events: runProgress === null ? 0 : runProgress.events,
    }),
  });
}
