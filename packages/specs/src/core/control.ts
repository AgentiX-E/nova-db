import type { ItemKey } from './table.ts';

/** Semantic recipe languages accepted by the view registry. */
export type ViewLang = 'sql' | 'cypher' | 'ontology' | 'shape' | 'rules';

/** Immutable, named view persisted in the committed log. */
export interface ViewRecord {
  readonly name: string;
  readonly lang: ViewLang;
  readonly declaration: Readonly<Record<string, unknown>>;
  readonly digest: string;
  readonly createdAtLsn: number;
}

/** Reverse reference from a table policy to a view name. */
export interface ViewUsage {
  readonly table: string;
  readonly field: 'analyticsPolicy.sql' | 'analyticsPolicy.cypher';
}

/** Full job kind vocabulary from the public contract. */
export type JobKind =
  | 'CREATE_TABLE'
  | 'CREATE_INDEX'
  | 'DROP_INDEX'
  | 'ANALYTICS_BACKFILL'
  | 'ARCHIVE_UNIT'
  | 'COMPACT'
  | 'RESHARD'
  | 'PURGE'
  | 'ONTOLOGY_LOAD'
  | 'CLOSURE_REBUILD'
  | 'READ_BARRIER'
  | 'CROSS_GROUP_TX'
  | 'SHUTDOWN';

/** Terminal and in-flight job states exposed on the wire. */
export type JobState =
  | 'QUEUED'
  | 'RUNNING'
  | 'CREATING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED';

export interface JobGroupProgress {
  readonly groupId: string;
  readonly state: 'OK';
  readonly appliedLsn: number;
}

export interface JobAuditEntry {
  readonly atLsn: number;
  readonly action: string;
}

/** Durable job record; bodyInLog is false because params stay in the log only. */
export interface JobRecord {
  readonly jobId: string;
  readonly kind: JobKind;
  readonly state: JobState;
  readonly tenant: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>>;
  readonly createdAtLsn: number;
  readonly updatedAtLsn: number;
  readonly progress: readonly JobGroupProgress[];
  readonly audit: readonly JobAuditEntry[];
  readonly bodyInLog: false;
}

/** One operation inside a cross-group atomic transaction. */
export interface TransactionOperation {
  readonly table: string;
  readonly op: 'PUT' | 'DELETE';
  readonly key: ItemKey;
  readonly value?: unknown;
}

export interface TransactionResult {
  readonly state: 'COMMITTED';
  readonly prepared: Readonly<Record<string, 'OK'>>;
  readonly entriesChanged: number;
}

export interface ReadBarrierResult {
  readonly barrierId: string;
  readonly readBarrier: 'READ_INDEX';
  readonly consistencyLevel: 'EVENTUAL' | 'STRONG' | 'READ_YOUR_WRITES';
  readonly lsn: number;
  readonly epoch: string;
}

/** Declarative lifecycle policy accepted by POST /tables and PATCH /tables/{table}. */
export interface TableLifecycleRule {
  readonly tierAfterSeconds?: number;
  readonly archiveRetentionSeconds?: number;
  readonly hotOnly?: boolean;
  readonly complianceDelete?: boolean;
  readonly sidecarEnabled?: boolean;
}

export interface ClusterGroup {
  readonly groupId: string;
  readonly leaderId: string;
  readonly term: number;
  readonly commitIndex: number;
  readonly replicas: number;
}

export interface ClusterNode {
  readonly nodeId: string;
  readonly role: 'leader';
  readonly appliedIndex: number;
}

export interface ClusterSnapshot {
  readonly mode: 'single-node';
  readonly nodeId: string;
  readonly epoch: string;
  readonly lsn: number;
  readonly groups: readonly ClusterGroup[];
  readonly nodes: readonly ClusterNode[];
  readonly balance?: { readonly skew: number; readonly equal: boolean };
  readonly pools?: { readonly readSlots: number; readonly min: number; readonly max: number };
  readonly manifests?: { readonly items: readonly never[] };
  readonly views?: { readonly count: number };
  readonly jobs?: { readonly count: number };
  readonly federation?: {
    readonly allow: readonly string[];
    readonly timeoutMs: null;
    readonly quotaPerMinute: null;
    readonly remoteKnowsLocalWatermark: false;
  };
  readonly dl?: { readonly items: readonly never[] };
  readonly drift?: { readonly drifts: readonly never[] };
  readonly capacity?: {
    readonly tables: number;
    readonly views: number;
    readonly jobs: number;
    readonly walBytes: number;
  };
}
