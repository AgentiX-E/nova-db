import type { QueryWatermark } from '@agentix-e/novadb-specs';
import type { Engine } from '../store/engine.ts';
import type { QueryExecution } from '../store/query.ts';
import type { ServiceFederationClient } from '@agentix-e/novadb-core-ontology';

export {
  SERVICE_FEDERATION_HEADER,
  SERVICE_QUOTA_WINDOW_MS,
  ServiceFederationClient,
  normalizeServiceEndpoint,
} from '@agentix-e/novadb-core-ontology';

/**
 * Execute a query request, prefetching frozen SERVICE slices when the request
 * is a validated SPARQL query that references one or more remote endpoints.
 */
export async function queryWithServiceFederation(
  engine: Engine,
  client: ServiceFederationClient,
  body: unknown,
  tenant: string,
): Promise<QueryExecution> {
  const requests = engine.inspectServices(body, tenant);
  if (requests.length === 0) return engine.query(body, tenant);
  const localWatermark: QueryWatermark = {
    groupId: '1',
    lsn: engine.lsn,
    publishedWatermark: engine.lsn,
  };
  const remote = await client.fetchAll(requests, localWatermark);
  return engine.query(body, tenant, { remote });
}
