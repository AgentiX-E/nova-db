/**
 * Unified Prometheus scrape endpoint.
 *
 * `GET /metrics` composes the Prometheus text exports of every subsystem into
 * one document: cluster replication (register, synchronizer and peer
 * directory), the storage activity event journal, in-process HTTP request
 * counters and duration histograms, query execution metrics, extension
 * lifecycle and approval metrics, and the run progress journal. Sections keep
 * their own stable metric names and appear in that fixed order.
 * The endpoint only reads committed state: it never contacts peers, never
 * advances a cursor and never mutates any component. Unconfigured subsystems
 * contribute no lines to the text document and report `null` in the JSON
 * snapshot instead of synthetic zeroes.
 */
import { NovaError } from '../errors.ts';
import {
  collectClusterReplicationMetrics,
  formatClusterReplicationMetricsPrometheus,
  type ClusterReplicationMetricsSnapshot,
  type ClusterReplicationMetricsSources,
} from './cluster-replication-metrics.ts';
import {
  formatExtensionMetricsPrometheus,
  type ExtensionMetricsSnapshot,
} from './extension-metrics.ts';
import {
  formatRunProgressMetricsPrometheus,
  type RunProgressMetrics,
} from './run-progress.ts';
import {
  formatHttpRequestMetricsPrometheus,
  type HttpRequestMetricsSnapshot,
} from './request-metrics.ts';
import {
  formatQueryMetricsPrometheus,
  type QueryMetricsSnapshot,
} from './query-metrics.ts';
import {
  formatStorageEventMetricsPrometheus,
  type StorageEventLogMetrics,
} from './storage-events.ts';

/** Query parameters accepted by `GET /metrics`. */
export const GLOBAL_METRICS_QUERY_KEYS: ReadonlySet<string> = new Set(['format']);

/** Rendering formats of the unified metrics endpoint. */
export const GLOBAL_METRICS_FORMATS = ['prometheus', 'json'] as const;

export type GlobalMetricsFormat = (typeof GLOBAL_METRICS_FORMATS)[number];

/** Components read when collecting one unified metrics snapshot. */
export interface GlobalMetricsSources {
  /** Replication components, or `null` when `clusterReplication` is not configured. */
  readonly replication: ClusterReplicationMetricsSources | null;
  /** Storage activity journal counters, always available. */
  readonly storageEvents: StorageEventLogMetrics;
  /** In-process HTTP request counters and duration histograms, always available. */
  readonly http: HttpRequestMetricsSnapshot;
  /** In-process query execution counters and durations, always available. */
  readonly queries: QueryMetricsSnapshot;
  /** Extension lifecycle and approval metrics, or `null` when `extensionLifecycle` is not configured. */
  readonly extensions: ExtensionMetricsSnapshot | null;
  /** Run progress journal counters, or `null` when `runProgress` is not configured. */
  readonly runProgress: RunProgressMetrics | null;
}

/** JSON body of `GET /metrics?format=json`. */
export interface GlobalMetricsSnapshot {
  readonly replication: ClusterReplicationMetricsSnapshot | null;
  readonly storageEvents: StorageEventLogMetrics;
  readonly http: HttpRequestMetricsSnapshot;
  readonly queries: QueryMetricsSnapshot;
  readonly extensions: ExtensionMetricsSnapshot | null;
  readonly runProgress: RunProgressMetrics | null;
}

/**
 * Parse the `format` query of the unified metrics endpoint. Absent selects the
 * Prometheus text exposition format (version `0.0.4`) so the path can be
 * scraped without parameters; `json` selects the structured snapshot; anything
 * else is rejected with `E_VALIDATION_FAILED`.
 */
export function parseGlobalMetricsFormat(raw: string | null): GlobalMetricsFormat {
  if (raw === null || raw === 'prometheus') return 'prometheus';
  if (raw === 'json') return 'json';
  throw new NovaError('E_VALIDATION_FAILED', 'query format must be "prometheus" or "json"');
}

/**
 * Collect one frozen unified metrics snapshot from the configured subsystems.
 * Unconfigured replication, extension and run progress sections stay `null`.
 */
export function collectGlobalMetrics(sources: GlobalMetricsSources): GlobalMetricsSnapshot {
  return Object.freeze({
    replication:
      sources.replication === null
        ? null
        : collectClusterReplicationMetrics(sources.replication),
    storageEvents: sources.storageEvents,
    http: sources.http,
    queries: sources.queries,
    extensions: sources.extensions,
    runProgress: sources.runProgress,
  });
}

/**
 * Render a unified metrics snapshot in the Prometheus text exposition format.
 * Sections appear in a fixed order (replication, storage events, HTTP
 * requests, queries, extensions, run progress), separated by single newlines,
 * and the document ends with one newline as the format requires. Sections are
 * omitted when their subsystem is unconfigured.
 */
export function formatGlobalMetricsPrometheus(snapshot: GlobalMetricsSnapshot): string {
  const sections: string[] = [];
  if (snapshot.replication !== null) {
    sections.push(formatClusterReplicationMetricsPrometheus(snapshot.replication));
  }
  sections.push(formatStorageEventMetricsPrometheus(snapshot.storageEvents));
  sections.push(formatHttpRequestMetricsPrometheus(snapshot.http));
  sections.push(formatQueryMetricsPrometheus(snapshot.queries));
  if (snapshot.extensions !== null) {
    sections.push(formatExtensionMetricsPrometheus(snapshot.extensions));
  }
  if (snapshot.runProgress !== null) {
    sections.push(formatRunProgressMetricsPrometheus(snapshot.runProgress));
  }
  return `${sections.map((section) => section.replace(/\n+$/, '')).join('\n')}\n`;
}
