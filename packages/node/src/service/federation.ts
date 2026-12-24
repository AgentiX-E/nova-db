import type { QueryWatermark } from '@agentix-e/novadb-specs';
import type { Engine } from '../store/engine.ts';
import type { QueryExecution } from '../store/query.ts';
import {
  applyServiceSeeds,
  serviceSliceKey,
  type ServiceFederationClient,
  type SparqlRemoteSlice,
  type SparqlResult,
  type SparqlServiceRequest,
} from '../ontology/index.ts';

export {
  SERVICE_FEDERATION_HEADER,
  SERVICE_QUOTA_WINDOW_MS,
  ServiceFederationClient,
  normalizeServiceEndpoint,
} from '../ontology/index.ts';

/** Upper bound on fixed-point discovery rounds for variable SERVICE endpoints. */
export const MAX_SERVICE_DISCOVERY_ROUNDS = 8;

/**
 * Execute a query request, prefetching frozen SERVICE slices when the request
 * is a validated SPARQL query that references one or more remote endpoints.
 * Constant endpoints are fetched once up front. Variable endpoints are
 * discovered deterministically: a probe pass reports every endpoint bound to
 * the endpoint variable, the fresh endpoints are frozen, and the probe repeats
 * until no new endpoint appears (bounded by MAX_SERVICE_DISCOVERY_ROUNDS).
 * Constant endpoints also receive left-hand join seeds as a trailing VALUES
 * clause when the seed pass can prove every remote solution binds the pushed
 * variables; variable endpoints receive per-bound-endpoint seeds computed only from
 * the left solutions that bind that endpoint IRI, falling back to the unscoped pattern.
 */
export async function queryWithServiceFederation(
  engine: Engine,
  client: ServiceFederationClient,
  body: unknown,
  tenant: string,
  captureResult?: (result: SparqlResult) => void,
): Promise<QueryExecution> {
  const requests = engine.inspectServices(body, tenant);
  if (requests.length === 0) {
    return engine.query(
      body,
      tenant,
      captureResult === undefined ? undefined : { captureResult },
    );
  }
  const localWatermark: QueryWatermark = {
    groupId: '1',
    lsn: engine.lsn,
    publishedWatermark: engine.lsn,
  };
  const remote = new Map<string, SparqlRemoteSlice>();
  const seeds = engine.serviceSeeds(body, tenant);
  const constant = requests
    .filter((request) => request.variable === null)
    .map((request) => {
      const seed = seeds.get(request.key);
      return seed === undefined ? request : { ...request, query: applyServiceSeeds(request.query, seed) };
    });
  const dynamic = requests.filter((request) => request.variable !== null);
  if (constant.length > 0) {
    for (const [key, slice] of await client.fetchAll(constant, localWatermark)) {
      remote.set(key, slice);
    }
  }
  if (dynamic.length > 0) {
    const patterns = new Map<string, SparqlServiceRequest>();
    for (const request of dynamic) patterns.set(request.key, request);
    const fetched = new Set<string>();
    for (let round = 0; round < MAX_SERVICE_DISCOVERY_ROUNDS; round += 1) {
      const bindings = engine.probeServices(body, tenant, remote);
      const concrete: SparqlServiceRequest[] = [];
      for (const binding of bindings) {
        const pattern = patterns.get(binding.key)!;
        const sliceKey = serviceSliceKey(binding.key, binding.iri);
        if (fetched.has(sliceKey)) continue;
        fetched.add(sliceKey);
        const seed = seeds.get(sliceKey);
        concrete.push({
          ...pattern,
          key: sliceKey,
          iri: binding.iri,
          variable: null,
          query: seed === undefined ? pattern.query : applyServiceSeeds(pattern.query, seed),
        });
      }
      if (concrete.length === 0) break;
      for (const [key, slice] of await client.fetchAll(concrete, localWatermark)) {
        remote.set(key, slice);
      }
    }
  }
  return engine.query(body, tenant, {
    remote,
    ...(captureResult === undefined ? {} : { captureResult }),
  });
}
