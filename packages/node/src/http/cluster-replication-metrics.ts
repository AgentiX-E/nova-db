/**
 * Metrics export for cluster replication state.
 *
 * `GET /cluster/replication/metrics` reports the register counters, the
 * synchronizer health of every configured peer and the peer directory summary
 * either as a JSON document or in the Prometheus text exposition format
 * (version `0.0.4`). The exporter only reads committed state: it never
 * contacts peers, never advances a cursor and never mutates any component.
 */
import { NovaError } from '../errors.ts';
import type {
  ClusterReplicationLedger,
  ClusterReplicationLedgerStats,
  ClusterReplicationTargetStats,
} from './cluster-replication.ts';
import type { ClusterReplicationPeerDirectory } from './cluster-replication-peers.ts';
import { CLUSTER_REPLICATION_EXCHANGE_DURATION_BUCKETS_SECONDS } from './cluster-replication-sync.ts';
import type {
  ClusterReplicationExchangeDuration,
  ClusterReplicationSync,
  ClusterReplicationSyncPeerStatus,
  ClusterReplicationSyncRound,
} from './cluster-replication-sync.ts';
import { escapePrometheusLabelValue } from './prometheus.ts';

/** Query parameters accepted by `GET /cluster/replication/metrics`. */
export const CLUSTER_REPLICATION_METRICS_QUERY_KEYS: ReadonlySet<string> = new Set(['format']);

/** Rendering formats of the replication metrics endpoint. */
export const CLUSTER_REPLICATION_METRICS_FORMATS = ['json', 'prometheus'] as const;

export type ClusterReplicationMetricsFormat = (typeof CLUSTER_REPLICATION_METRICS_FORMATS)[number];

/** Synchronizer counters exposed by the metrics snapshot. */
export interface ClusterReplicationSyncMetrics {
  readonly intervalMs: number | null;
  readonly peers: readonly ClusterReplicationSyncPeerStatus[];
  readonly lastRound: ClusterReplicationSyncRound | null;
  /** Exchange latency histograms observed so far, per peer and direction. */
  readonly exchanges: readonly ClusterReplicationExchangeDuration[];
}

/** Per-seed directory health exposed by the metrics snapshot. */
export interface ClusterReplicationDirectorySeedMetric {
  readonly peerId: string;
  readonly consecutiveFailures: number;
  readonly nextAttemptAt: number | null;
  readonly skipped: boolean;
}

/** Peer directory counters exposed by the metrics snapshot. */
export interface ClusterReplicationDirectoryMetrics {
  /** Configured seed peers the directory queries on refresh. */
  readonly configured: number;
  /** Peers currently discovered through the configured seeds. */
  readonly discovered: number;
  /** Seeds whose last refresh round failed. */
  readonly failedSources: number;
  /** Last refresh instant in epoch milliseconds, or `null` before the first refresh. */
  readonly refreshedAt: number | null;
  /** Whether the directory view is missing or older than its staleness bound. */
  readonly stale: boolean;
  /** Milliseconds since the last refresh, or `null` before the first refresh. */
  readonly ageMs: number | null;
  /** Consecutive refresh rounds in which every configured seed failed. */
  readonly consecutiveFailures: number;
  /** Per-seed health and backoff state in configured order. */
  readonly seeds: readonly ClusterReplicationDirectorySeedMetric[];
}

/** JSON body of `GET /cluster/replication/metrics`. */
export interface ClusterReplicationMetricsSnapshot {
  readonly nodeId: string;
  readonly replication: ClusterReplicationLedgerStats;
  /** Per-target retained entries and bytes sorted by target name. */
  readonly targets: readonly ClusterReplicationTargetStats[];
  readonly sync: ClusterReplicationSyncMetrics | null;
  readonly directory: ClusterReplicationDirectoryMetrics | null;
}

/** Components read when collecting one metrics snapshot. */
export interface ClusterReplicationMetricsSources {
  readonly ledger: ClusterReplicationLedger;
  readonly sync: ClusterReplicationSync | null;
  readonly directory: ClusterReplicationPeerDirectory | null;
}

/**
 * Parse the `format` query of the replication metrics endpoint. Absent selects
 * JSON; `prometheus` selects the Prometheus text exposition format (version
 * `0.0.4`); anything else is rejected with `E_VALIDATION_FAILED`.
 */
export function parseClusterReplicationMetricsFormat(
  raw: string | null,
): ClusterReplicationMetricsFormat {
  if (raw === null || raw === 'json') return 'json';
  if (raw === 'prometheus') return 'prometheus';
  throw new NovaError('E_VALIDATION_FAILED', 'query format must be "json" or "prometheus"');
}

/**
 * Collect one frozen metrics snapshot from the configured replication
 * components. Unconfigured synchronizer and directory sections stay `null`
 * instead of reporting synthetic zeroes.
 */
export function collectClusterReplicationMetrics(
  sources: ClusterReplicationMetricsSources,
): ClusterReplicationMetricsSnapshot {
  const stats = sources.ledger.stats();
  const syncStatus = sources.sync === null ? null : sources.sync.status();
  const directoryStatus = sources.directory === null ? null : sources.directory.status();
  return Object.freeze({
    nodeId: stats.nodeId,
    replication: stats,
    targets: sources.ledger.targetStats(),
    sync:
      syncStatus === null
        ? null
        : Object.freeze({
            intervalMs: syncStatus.intervalMs,
            peers: syncStatus.peers,
            lastRound: syncStatus.lastRound,
            exchanges: sources.sync!.exchangeDurations(),
          }),
    directory:
      directoryStatus === null
        ? null
        : Object.freeze({
            configured: directoryStatus.configured.length,
            discovered: directoryStatus.discovered.length,
            failedSources: directoryStatus.sources.filter((source) => !source.ok).length,
            refreshedAt: directoryStatus.refreshedAt,
            stale: directoryStatus.stale,
            ageMs: directoryStatus.ageMs,
            consecutiveFailures: directoryStatus.consecutiveFailures,
            seeds: Object.freeze(
              directoryStatus.seeds.map((seed) =>
                Object.freeze({
                  peerId: seed.peerId,
                  consecutiveFailures: seed.consecutiveFailures,
                  nextAttemptAt: seed.nextAttemptAt,
                  skipped: seed.skipped,
                }),
              ),
            ),
          }),
  });
}

function peerLabels(peer: ClusterReplicationSyncPeerStatus): string {
  return `peer="${escapePrometheusLabelValue(peer.peerId)}",mode="${escapePrometheusLabelValue(peer.mode)}"`;
}

function secondsFromMs(value: number): number {
  return Math.floor(value / 1000);
}

/**
 * Render a metrics snapshot in the Prometheus text exposition format. Metric
 * names are stable and documented in the user manual; each peer contributes
 * one series per counter, and timestamps use seconds since the Unix epoch.
 * The document ends with a newline as required by the format.
 */
export function formatClusterReplicationMetricsPrometheus(
  snapshot: ClusterReplicationMetricsSnapshot,
): string {
  const replication = snapshot.replication;
  const lines = [
    '# HELP novadb_cluster_replication_records_retained Retained replicated register entries.',
    '# TYPE novadb_cluster_replication_records_retained gauge',
    `novadb_cluster_replication_records_retained ${replication.records}`,
    '# HELP novadb_cluster_replication_records_bytes Sum of sizes of retained replicated register entries.',
    '# TYPE novadb_cluster_replication_records_bytes gauge',
    `novadb_cluster_replication_records_bytes ${replication.bytes}`,
    '# HELP novadb_cluster_replication_records_capacity Configured retention bound of the replicated register.',
    '# TYPE novadb_cluster_replication_records_capacity gauge',
    `novadb_cluster_replication_records_capacity ${replication.capacity}`,
    '# HELP novadb_cluster_replication_conflicts_retained Retained active conflict records.',
    '# TYPE novadb_cluster_replication_conflicts_retained gauge',
    `novadb_cluster_replication_conflicts_retained ${replication.conflicts}`,
    '# HELP novadb_cluster_replication_resolutions_retained Retained audited resolution records.',
    '# TYPE novadb_cluster_replication_resolutions_retained gauge',
    `novadb_cluster_replication_resolutions_retained ${replication.resolutions}`,
    '# HELP novadb_cluster_replication_revision Highest revision allocated in the register.',
    '# TYPE novadb_cluster_replication_revision gauge',
    `novadb_cluster_replication_revision ${replication.revision}`,
    '# HELP novadb_cluster_replication_retained_from Highest evicted revision, 0 while every revision is still derivable.',
    '# TYPE novadb_cluster_replication_retained_from gauge',
    `novadb_cluster_replication_retained_from ${replication.retainedFrom}`,
  ];
  if (snapshot.targets.length > 0) {
    lines.push(
      '# HELP novadb_cluster_replication_target_records Retained register entries of one replication target.',
      '# TYPE novadb_cluster_replication_target_records gauge',
    );
    for (const target of snapshot.targets) {
      lines.push(
        `novadb_cluster_replication_target_records{target="${escapePrometheusLabelValue(target.target)}"} ${target.records}`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_target_bytes Sum of sizes of retained entries of one replication target.',
      '# TYPE novadb_cluster_replication_target_bytes gauge',
    );
    for (const target of snapshot.targets) {
      lines.push(
        `novadb_cluster_replication_target_bytes{target="${escapePrometheusLabelValue(target.target)}"} ${target.bytes}`,
      );
    }
  }
  const sync = snapshot.sync;
  if (sync !== null) {
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_state Active synchronization health state of one peer.',
      '# TYPE novadb_cluster_replication_sync_peer_state gauge',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_state{${peerLabels(peer)},state="${escapePrometheusLabelValue(peer.state)}"} 1`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_consecutive_failures Consecutive failed synchronization attempts of one peer.',
      '# TYPE novadb_cluster_replication_sync_peer_consecutive_failures gauge',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_consecutive_failures{${peerLabels(peer)}} ${peer.consecutiveFailures}`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_pulled Register entries applied locally by pulls from one peer.',
      '# TYPE novadb_cluster_replication_sync_peer_pulled counter',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_pulled{${peerLabels(peer)}} ${peer.pulled}`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_pushed Register entries one peer applied from pushes by this node.',
      '# TYPE novadb_cluster_replication_sync_peer_pushed counter',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_pushed{${peerLabels(peer)}} ${peer.pushed}`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_pulled_bytes JSON response body bytes received from one peer by pulls.',
      '# TYPE novadb_cluster_replication_sync_peer_pulled_bytes counter',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_pulled_bytes{${peerLabels(peer)}} ${peer.pulledBytes}`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_pushed_bytes JSON request body bytes sent to one peer by pushes.',
      '# TYPE novadb_cluster_replication_sync_peer_pushed_bytes counter',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_pushed_bytes{${peerLabels(peer)}} ${peer.pushedBytes}`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_conflicts Conflict records reported in both directions with one peer.',
      '# TYPE novadb_cluster_replication_sync_peer_conflicts counter',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_conflicts{${peerLabels(peer)}} ${peer.conflicts}`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_pull_cursor Incremental pull cursor reached on one peer, 0 before the first pull.',
      '# TYPE novadb_cluster_replication_sync_peer_pull_cursor gauge',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_pull_cursor{${peerLabels(peer)}} ${peer.pullCursor ?? 0}`,
      );
    }
    lines.push(
      '# HELP novadb_cluster_replication_sync_peer_pull_resets Pull cursor resets recovered after one peer reported an expired cursor.',
      '# TYPE novadb_cluster_replication_sync_peer_pull_resets counter',
    );
    for (const peer of sync.peers) {
      lines.push(
        `novadb_cluster_replication_sync_peer_pull_resets{${peerLabels(peer)}} ${peer.pullResets}`,
      );
    }
    const succeeded = sync.peers.filter(
      (
        peer,
      ): peer is ClusterReplicationSyncPeerStatus & {
        lastSuccessAt: number;
      } => peer.lastSuccessAt !== null,
    );
    if (succeeded.length > 0) {
      lines.push(
        '# HELP novadb_cluster_replication_sync_peer_last_success_timestamp_seconds Unix time of the last successful exchange with one peer.',
        '# TYPE novadb_cluster_replication_sync_peer_last_success_timestamp_seconds gauge',
      );
      for (const peer of succeeded) {
        lines.push(
          `novadb_cluster_replication_sync_peer_last_success_timestamp_seconds{${peerLabels(peer)}} ${secondsFromMs(peer.lastSuccessAt)}`,
        );
      }
    }
    if (sync.exchanges.length > 0) {
      lines.push(
        '# HELP novadb_cluster_replication_sync_exchange_duration_seconds Round-trip latency of replication exchanges in seconds.',
        '# TYPE novadb_cluster_replication_sync_exchange_duration_seconds histogram',
      );
      for (const exchange of sync.exchanges) {
        const labels = `peer="${escapePrometheusLabelValue(exchange.peerId)}",mode="${escapePrometheusLabelValue(exchange.mode)}",direction="${exchange.direction}"`;
        for (
          let index = 0;
          index < CLUSTER_REPLICATION_EXCHANGE_DURATION_BUCKETS_SECONDS.length;
          index += 1
        ) {
          lines.push(
            `novadb_cluster_replication_sync_exchange_duration_seconds_bucket{${labels},le="${CLUSTER_REPLICATION_EXCHANGE_DURATION_BUCKETS_SECONDS[index]}"} ${exchange.buckets[index]!}`,
          );
        }
        lines.push(
          `novadb_cluster_replication_sync_exchange_duration_seconds_bucket{${labels},le="+Inf"} ${exchange.count}`,
          `novadb_cluster_replication_sync_exchange_duration_seconds_sum{${labels}} ${exchange.sumSeconds}`,
          `novadb_cluster_replication_sync_exchange_duration_seconds_count{${labels}} ${exchange.count}`,
        );
      }
    }
  }
  const directory = snapshot.directory;
  if (directory !== null) {
    lines.push(
      '# HELP novadb_cluster_replication_directory_configured Configured seed peers of the peer directory.',
      '# TYPE novadb_cluster_replication_directory_configured gauge',
      `novadb_cluster_replication_directory_configured ${directory.configured}`,
      '# HELP novadb_cluster_replication_directory_discovered Peers discovered through the configured seeds.',
      '# TYPE novadb_cluster_replication_directory_discovered gauge',
      `novadb_cluster_replication_directory_discovered ${directory.discovered}`,
      '# HELP novadb_cluster_replication_directory_failed_sources Seeds whose last directory refresh failed.',
      '# TYPE novadb_cluster_replication_directory_failed_sources gauge',
      `novadb_cluster_replication_directory_failed_sources ${directory.failedSources}`,
      '# HELP novadb_cluster_replication_directory_last_refresh_timestamp_seconds Unix time of the last directory refresh, 0 before the first refresh.',
      '# TYPE novadb_cluster_replication_directory_last_refresh_timestamp_seconds gauge',
      `novadb_cluster_replication_directory_last_refresh_timestamp_seconds ${
        directory.refreshedAt === null ? 0 : secondsFromMs(directory.refreshedAt)
      }`,
      '# HELP novadb_cluster_replication_directory_stale Whether the directory view is missing or older than its staleness bound.',
      '# TYPE novadb_cluster_replication_directory_stale gauge',
      `novadb_cluster_replication_directory_stale ${directory.stale ? 1 : 0}`,
      '# HELP novadb_cluster_replication_directory_age_seconds Seconds since the last directory refresh, 0 before the first refresh.',
      '# TYPE novadb_cluster_replication_directory_age_seconds gauge',
      `novadb_cluster_replication_directory_age_seconds ${
        directory.ageMs === null ? 0 : secondsFromMs(directory.ageMs)
      }`,
      '# HELP novadb_cluster_replication_directory_consecutive_failures Consecutive directory refresh rounds in which every seed failed.',
      '# TYPE novadb_cluster_replication_directory_consecutive_failures gauge',
      `novadb_cluster_replication_directory_consecutive_failures ${directory.consecutiveFailures}`,
    );
    if (directory.seeds.length > 0) {
      lines.push(
        '# HELP novadb_cluster_replication_directory_seed_consecutive_failures Consecutive failed refresh attempts of one directory seed.',
        '# TYPE novadb_cluster_replication_directory_seed_consecutive_failures gauge',
      );
      for (const seed of directory.seeds) {
        lines.push(
          `novadb_cluster_replication_directory_seed_consecutive_failures{peer="${escapePrometheusLabelValue(seed.peerId)}"} ${seed.consecutiveFailures}`,
        );
      }
      lines.push(
        '# HELP novadb_cluster_replication_directory_seed_skipped Whether the latest refresh round skipped one seed inside its backoff window.',
        '# TYPE novadb_cluster_replication_directory_seed_skipped gauge',
      );
      for (const seed of directory.seeds) {
        lines.push(
          `novadb_cluster_replication_directory_seed_skipped{peer="${escapePrometheusLabelValue(seed.peerId)}"} ${seed.skipped ? 1 : 0}`,
        );
      }
      lines.push(
        '# HELP novadb_cluster_replication_directory_seed_next_attempt_timestamp_seconds Unix time when one directory seed leaves its backoff window, 0 when eligible.',
        '# TYPE novadb_cluster_replication_directory_seed_next_attempt_timestamp_seconds gauge',
      );
      for (const seed of directory.seeds) {
        lines.push(
          `novadb_cluster_replication_directory_seed_next_attempt_timestamp_seconds{peer="${escapePrometheusLabelValue(seed.peerId)}"} ${
            seed.nextAttemptAt === null ? 0 : secondsFromMs(seed.nextAttemptAt)
          }`,
        );
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
