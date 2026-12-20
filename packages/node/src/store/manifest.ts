import { chainDigest } from '@agentix-e/db-node/audit';
import type { ManifestRecord, TableDefinition } from '@agentix-e/novadb-specs';
import { canonicalJson } from '../envelope.ts';

/**
 * Build the content-addressed table manifest emitted on every committed table
 * definition change. The state hash covers the tenant and the definition, so
 * identical definitions in different tenants never share a manifest id.
 */
export function tableManifest(
  tenant: string,
  definition: TableDefinition,
  sealLsn: number,
  jobId: string | null,
  nowMs: number,
): ManifestRecord {
  const stateHash = chainDigest(canonicalJson({ tenant, definition }));
  return {
    manifestId: `tm-${stateHash.slice(0, 16)}`,
    kind: 'TABLE_MANIFEST',
    sealLsn,
    stateHash: `sha256:${stateHash}`,
    interval: { fromLsn: definition.createdAtLsn, toLsn: sealLsn },
    jobId,
    createdAt: new Date(nowMs).toISOString(),
  };
}
