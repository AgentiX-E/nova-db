import type { StorageTierBackendPriorityConfig } from './config.ts';

/** Table and item domain values shared across NovaDB packages. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface KeySchema {
  readonly partitionKey: string;
  readonly sortKey?: string;
}

export interface ItemKey {
  readonly partitionKey: string;
  readonly sortKey?: string;
}

export interface AnalyticsPolicy {
  readonly sql?: string;
  readonly cypher?: string;
}

/** Per-table archive location override and its resolved backend echo. */
export interface TableArchiveConfig {
  readonly location: string;
  readonly backendPriority?: readonly StorageTierBackendPriorityConfig[];
  readonly backendId?: string;
}

export interface TableDefinition {
  readonly name: string;
  readonly key: KeySchema;
  readonly indexes: readonly string[];
  readonly analyticsPolicy: AnalyticsPolicy;
  readonly billingMode?: string;
  readonly rcu?: number;
  readonly wcu?: number;
  readonly lifecycleRule?: Readonly<Record<string, boolean | number>>;
  readonly archive?: TableArchiveConfig;
  readonly createdAtLsn: number;
}

export interface StoredItem {
  readonly key: ItemKey;
  readonly value: JsonValue;
  readonly version: number;
  readonly lsn: number;
}

export interface TableSummary {
  readonly tableName: string;
  readonly state: 'ACTIVE';
  readonly key: KeySchema;
  readonly analyticsPolicy: AnalyticsPolicy;
}

/** Condition kinds accepted by atomic batch writes. */
export type ConditionKind = 'NOT_EXISTS' | 'EXISTS' | 'VERSION_EQ';

export interface WriteCondition {
  readonly key: ItemKey;
  readonly kind: ConditionKind;
  readonly version?: number;
}

export interface BatchMutation {
  readonly op: 'PUT' | 'DELETE';
  readonly key: ItemKey;
  readonly value?: JsonValue;
}

export interface PutItemResult {
  readonly item: StoredItem;
  readonly applied: number;
  readonly idempotentDuplicate: boolean;
}

export interface DeleteItemResult {
  readonly deleted: boolean;
  readonly applied: number;
  readonly idempotentDuplicate: boolean;
}

export interface BatchWriteResult {
  readonly committed: true;
  readonly entriesAdded: number;
  readonly applied: number;
  readonly idempotentDuplicate: boolean;
}

export interface ScanResult {
  readonly rows: readonly StoredItem[];
  readonly nextCursor: string | null;
  readonly applied: number;
}
