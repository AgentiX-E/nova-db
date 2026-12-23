/** Multi-cluster federation contracts shared by the cluster runtime and gateways. */

import type { ClusterRole } from './cluster.ts';

export type FederationTopology = 'active-active' | 'primary-standby';
export type FederationEnvelopeKind = 'entry' | 'repair';
export type FederationOp = 'SET' | 'DELETE' | 'NOOP';
export type FederationTransport = 'http' | 'mtls';

/** PEM material and listen address for the cross-datacenter mTLS transport. */
export interface FederationTlsConfig {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
  readonly host?: string;
  readonly port: number;
}

export interface FederationPeerConfig {
  readonly clusterId: string;
  readonly url: string;
  readonly authToken?: string;
  /** Numeric wire identity used by the mTLS certificate (CN `raft-node-<n>`). */
  readonly transportNodeId?: number;
}

export interface FederationConfig {
  readonly clusterId: string;
  readonly authToken: string;
  readonly topology?: FederationTopology;
  readonly acceptLocalWrites?: boolean;
  readonly peers?: readonly FederationPeerConfig[];
  readonly allow?: readonly string[];
  readonly timeoutMs?: number;
  readonly quotaPerMinute?: number;
  readonly maxAttempts?: number;
  readonly dispatchIntervalMs?: number;
  readonly antiEntropyIntervalMs?: number;
  readonly buckets?: number;
  readonly batchSize?: number;
  /** Numeric wire identity used by the mTLS certificate (CN `raft-node-<n>`). */
  readonly transportNodeId?: number;
  /** When present, peer traffic runs over the mTLS transport instead of HTTP. */
  readonly tls?: FederationTlsConfig;
}

export interface FederationEnvelope {
  readonly protocol: 1;
  readonly kind: FederationEnvelopeKind;
  readonly origin: string;
  readonly groupId: string;
  readonly version: number;
  readonly term: number;
  readonly stamp: string;
  readonly fencingToken: string;
  readonly op: FederationOp;
  readonly key: string;
  readonly value?: string;
  readonly digest: string;
}

export interface FederationEnvelopeResult {
  readonly id: string;
  readonly outcome: 'applied' | 'duplicate' | 'stale';
}

export interface FederationIngestResult {
  readonly origin: string;
  readonly applied: number;
  readonly duplicates: number;
  readonly stale: number;
  readonly results: readonly FederationEnvelopeResult[];
}

export interface FederationGroupDigest {
  readonly groupId: string;
  readonly commitIndex: number;
  readonly appliedIndex: number;
  readonly bucketCount: number;
  readonly digest: string;
  readonly buckets: readonly string[];
}

export interface FederationDigestResult {
  readonly origin: string;
  readonly groups: readonly FederationGroupDigest[];
}

export interface FederationKeyDigest {
  readonly key: string;
  readonly digest: string;
}

export interface FederationBucketKeysResult {
  readonly origin: string;
  readonly groupId: string;
  readonly bucketCount: number;
  readonly keys: readonly FederationKeyDigest[];
}

export interface FederationPeerStatus {
  readonly clusterId: string;
  readonly url: string;
  readonly pending: number;
  readonly deadLetters: number;
  readonly delivered: number;
  readonly duplicates: number;
  readonly repaired: number;
  readonly rounds: number;
  readonly lastError: string | null;
}

/**
 * Second dedup key for replicated changes: `(dc, uri, watermark)` names the
 * highest applied change of one object URI observed from one origin site.
 */
export interface FederationCdcWatermark {
  readonly dc: string;
  readonly uri: string;
  /** Canonical HLC stamp of the highest change applied from `dc` for `uri`. */
  readonly watermark: string;
  readonly digest: string;
}

/** Reply of `GET /federation/cdc` exposing the durable object watermark ledger. */
export interface FederationCdcResult {
  readonly origin: string;
  readonly tracked: number;
  readonly watermarks: readonly FederationCdcWatermark[];
}

export interface FederationStatus {
  readonly clusterId: string;
  readonly topology: FederationTopology;
  readonly acceptLocalWrites: boolean;
  readonly transport: FederationTransport;
  /** Number of successful federation peer mTLS credential rotations on this node. */
  readonly tlsReloads?: number;
  readonly bucketCount: number;
  readonly allow: readonly string[];
  readonly timeoutMs: number;
  readonly quotaPerMinute: number;
  readonly peers: readonly FederationPeerStatus[];
  readonly inbox: {
    readonly applied: number;
    readonly duplicates: number;
    readonly stale: number;
  };
  readonly cdc: {
    readonly tracked: number;
  };
  readonly subscriptions: readonly FederationSubscriptionStatus[];
}

export interface FederationWatermarkGroup {
  readonly groupId: string;
  readonly appliedIndex: number;
  readonly commitIndex: number;
  readonly term: number;
  readonly role: ClusterRole;
  /**
   * Highest applied index of an entry minted by this node and published to its
   * outbox peers. Entries applied on behalf of another origin are excluded
   * because they are not re-broadcast; standby subscriptions track this stream.
   */
  readonly exportedIndex: number;
}

/** Local commit watermark one node publishes for read-only standby subscribers. */
export interface FederationWatermarkResult {
  readonly origin: string;
  readonly clock: string;
  readonly groups: readonly FederationWatermarkGroup[];
}

/** Last observed commit watermark of one read-only standby subscription. */
export interface FederationSubscriptionStatus {
  readonly clusterId: string;
  readonly url: string;
  readonly rounds: number;
  readonly remoteApplied: number | null;
  readonly localApplied: number;
  readonly lag: number | null;
  readonly lastError: string | null;
}

export interface FederationPeerSyncSummary {
  readonly clusterId: string;
  readonly dispatched: number;
  readonly delivered: number;
  readonly deadLettered: number;
  readonly pending: number;
  readonly deadLetters: number;
  readonly repairsPushed: number;
  readonly bucketsCompared: number;
  readonly bucketsDiffering: number;
  readonly converged: boolean;
  readonly lastError: string | null;
}

export interface FederationSyncSummary {
  readonly clusterId: string;
  readonly topology: FederationTopology;
  readonly acceptLocalWrites: boolean;
  readonly peers: readonly FederationPeerSyncSummary[];
  readonly subscriptions: readonly FederationSubscriptionStatus[];
}
