/** Multi-Raft single-cluster contracts shared by the cluster runtime and gateways. */

export type ClusterRole = 'follower' | 'candidate' | 'leader';
export type ClusterConsistency = 'lease' | 'readindex' | 'auto';

export interface ClusterPeerConfig {
  readonly nodeId: string;
  readonly host: string;
  readonly port: number;
}

export interface ClusterReadProof {
  readonly groupId: string;
  readonly index: number;
  readonly term: number;
  readonly leaderId: string;
  readonly mode: 'READ_INDEX' | 'LEASE_READ';
}

export type ClusterCommand =
  | { readonly op: 'SET'; readonly key: string; readonly value: string }
  | { readonly op: 'DELETE'; readonly key: string }
  | {
      readonly op: 'CAS';
      readonly key: string;
      readonly expected: string | null;
      readonly value: string;
    }
  | { readonly op: 'NOOP' };

export interface ClusterCommandResult {
  readonly ok: boolean;
  readonly key: string;
  readonly value: string | null;
  readonly previous: string | null;
  readonly applied: number;
  readonly term: number;
  readonly fencingToken: string;
  readonly duplicate: boolean;
}

export interface ClusterReadResult {
  readonly key: string;
  readonly value: string | null;
  readonly applied: number;
  readonly proof: ClusterReadProof;
}

export interface ClusterKvDump {
  readonly groupId: string;
  readonly nodeId: string;
  readonly role: ClusterRole;
  readonly term: number;
  readonly appliedIndex: number;
  readonly commitIndex: number;
  readonly digest: string;
  readonly kv: Readonly<Record<string, string>>;
}

export interface ClusterGroupStatus {
  readonly groupId: string;
  readonly nodeId: string;
  readonly role: ClusterRole;
  readonly leaderId: string | null;
  readonly term: number;
  readonly commitIndex: number;
  readonly appliedIndex: number;
  readonly lastLogIndex: number;
  readonly snapshotIndex: number;
  readonly leaseUntilMs: number;
  readonly replicas: readonly string[];
}

export interface ClusterGroupLeader {
  readonly groupId: string;
  readonly leaderId: string | null;
  readonly leaderPort: number | null;
  readonly term: number;
  readonly partitioned: boolean;
}

export interface ClusterCheckpointResult {
  readonly groupId: string;
  readonly bytes: number;
  readonly version: 'cluster-v1';
  readonly appliedIndex: number;
}

export interface ClusterPartitionRecord {
  readonly partitionId: string;
  readonly groupId: string;
  readonly nodeId: string;
}
