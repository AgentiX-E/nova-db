import type { JsonValue } from './table.ts';

/** Tenant lifecycle states. DELETED is terminal and tombstoned. */
export type TenantState = 'ACTIVE' | 'SUSPENDED' | 'ARCHIVING' | 'DELETED';

export interface QuotaLimits {
  readonly concurrency: number;
  readonly rows: number;
  readonly bytes: number;
}

/** Platform-declared ceiling: quota upper bounds plus delegable operations. */
export interface TenantCeiling extends QuotaLimits {
  readonly operations: readonly string[];
}

export interface ErasureReceipt {
  readonly tenantId: string;
  readonly objects: number;
  readonly digest: string;
}

export interface TenantRecord {
  readonly tenantId: string;
  readonly displayName: string;
  readonly state: TenantState;
  readonly epoch: number;
  readonly ceiling: TenantCeiling;
  readonly quota: QuotaLimits;
  readonly createdAtLsn: number;
  readonly erasureReceipt?: ErasureReceipt;
}

export interface RoleRecord {
  readonly roleId: string;
  readonly operations: readonly string[];
  readonly attributes: Readonly<Record<string, JsonValue>>;
  readonly reserved: boolean;
  readonly epoch: number;
}

export interface BindingSelector {
  readonly type?: string;
  readonly resource?: Readonly<Record<string, unknown>>;
}

export interface BindingRecord {
  readonly bindingId: string;
  readonly principal: string;
  readonly roleId: string;
  readonly effect: 'ALLOW' | 'DENY';
  readonly selector?: BindingSelector;
  readonly epoch: number;
}

export interface QuotaScopeRecord {
  readonly scope: string;
  readonly limits: QuotaLimits;
  readonly epoch: number;
}

export interface AuditChainPosition {
  readonly writer: string;
  readonly seq: number;
  readonly prev: string;
  readonly hash: string;
}

export interface AuditEntry {
  readonly id: string;
  readonly tenant: string;
  readonly operation: string;
  readonly atEpoch: number;
  readonly chain: AuditChainPosition;
}

export interface SupportGrantRecord {
  readonly grantId: string;
  readonly tenantId: string;
  readonly operations: readonly string[];
  readonly ttlSeconds: number;
  readonly reason: string;
  readonly approverId: string;
  readonly approvedBy: string;
  readonly status: 'ACTIVE' | 'REVOKED';
  readonly createdAtEpoch: number;
  readonly expiresAtMs: number;
}

/** Frozen manifest vocabulary: tm-, sm-, gm- and dl- artifacts. */
export type ManifestKind =
  | 'TABLE_MANIFEST'
  | 'SCHEMA_MANIFEST'
  | 'GROUP_MANIFEST'
  | 'DL_ENTAILMENT_SET';

export interface ManifestInterval {
  readonly fromLsn: number;
  readonly toLsn: number;
}

export interface ManifestRecord {
  readonly manifestId: string;
  readonly kind: ManifestKind;
  readonly sealLsn: number;
  readonly stateHash: string;
  readonly interval: ManifestInterval;
  readonly jobId: string | null;
  readonly createdAt: string;
}
