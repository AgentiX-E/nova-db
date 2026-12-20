import { createHash } from 'node:crypto';
import type { ManifestRecord, TableDefinition } from '@agentix-e/novadb-specs';
import { canonicalJson } from '../envelope.ts';

/**
 * Build the content-addressed table manifest emitted on every committed table
 * definition change. The manifest id is derived from the state hash, so the
 * same definition always addresses the same manifest.
 */
export function tableManifest(
  definition: TableDefinition,
  sealLsn: number,
  jobId: string | null,
  nowMs: number,
): ManifestRecord {
  const stateHash = createHash('sha256')
    .update(canonicalJson(definition), 'utf8')
    .digest('hex');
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
