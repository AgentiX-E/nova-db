import { createHash } from 'node:crypto';
import type { QueryAnchor, QueryWatermark } from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';
import type { Engine } from '../store/engine.ts';
import { assembleQueryDataset, type QueryExecution, type QueryExecuteOptions } from '../store/query.ts';
import {
  applyServiceSeedChunks,
  relabelBlankNodes,
  serviceSliceKey,
  type RdfTriple,
  type RemoteGraphClient,
  type ServiceFederationClient,
  type SparqlDataset,
  type SparqlDatasetSelection,
  type SparqlRemoteSlice,
  type SparqlResult,
  type SparqlServicePushdownLimits,
  type SparqlServiceRequest,
  type SparqlServiceSeed,
} from '../ontology/index.ts';

export {
  FederationOutboundState,
  REMOTE_GRAPH_ACCEPT_HEADER,
  REMOTE_GRAPH_MAX_REDIRECTS,
  REMOTE_GRAPH_MEDIA_TYPES,
  RemoteGraphClient,
  SERVICE_FEDERATION_HEADER,
  SERVICE_QUOTA_WINDOW_MS,
  ServiceFederationClient,
  normalizeServiceEndpoint,
} from '../ontology/index.ts';

/** Upper bound on fixed-point discovery rounds for variable SERVICE endpoints. */
export const MAX_SERVICE_DISCOVERY_ROUNDS = 8;

/** Options forwarded to every local evaluation pass of a federated query. */
export interface ServiceFederationOptions {
  readonly captureResult?: (result: SparqlResult) => void;
  /** Protocol dataset selection applied to local graph patterns on every pass. */
  readonly dataset?: SparqlDatasetSelection;
}

interface FetchPart {
  readonly partKey: string;
  readonly request: SparqlServiceRequest;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Combine the slices fetched for disjoint seed chunks of one SERVICE slice.
 * Any failed chunk fails the whole slice. The merged anchor composes every
 * chunk digest deterministically and keeps the individual anchors in
 * `chunkAnchors`; a single-chunk slice is returned unchanged.
 */
export function mergeServiceChunkSlices(parts: readonly SparqlRemoteSlice[]): SparqlRemoteSlice {
  if (parts.length === 1) return parts[0]!;
  const okParts: Extract<SparqlRemoteSlice, { readonly ok: true }>[] = [];
  for (const part of parts) {
    if (!part.ok) return part;
    okParts.push(part);
  }
  const anchors = okParts.map((part) => part.anchor);
  const first = anchors[0]!;
  const last = anchors.at(-1)!;
  const digestOf = (values: readonly string[]): string =>
    `sha256:${sha256Hex(JSON.stringify(values))}`;
  const fetchSnapshotDigest = digestOf(anchors.map((anchor) => anchor.fetchSnapshotDigest));
  const sameEtag = anchors.every((anchor) => anchor.etag === first.etag);
  const anchor: QueryAnchor = {
    etag: sameEtag ? first.etag : `W/"chunked-${fetchSnapshotDigest.slice('sha256:'.length, 'sha256:'.length + 16)}"`,
    bodyDigest: digestOf(anchors.map((entry) => entry.bodyDigest)),
    fetchSnapshotDigest,
    fetchLsn: last.fetchLsn,
    localWatermark: first.localWatermark,
    federated: true,
    remoteKnowsLocalWatermark: false,
  };
  return {
    ok: true,
    bindings: okParts.flatMap((part) => part.bindings),
    anchor,
    chunkAnchors: anchors,
  };
}

/**
 * Expand one logical SERVICE slice into fetch parts. A seed that fits in one
 * chunk (or no seed) keeps the slice key as the request key; larger seeds
 * produce one request per chunk so each response stays admissible under the
 * remote row cap and the local quota.
 */
function addServiceFetchParts(
  parts: FetchPart[],
  groups: Map<string, readonly string[]>,
  request: SparqlServiceRequest,
  sliceKey: string,
  seed: SparqlServiceSeed | undefined,
  limits: SparqlServicePushdownLimits,
): void {
  const queries = applyServiceSeedChunks(request.query, seed, limits);
  if (queries.length === 1) {
    parts.push({ partKey: sliceKey, request: { ...request, key: sliceKey, query: queries[0]! } });
    groups.set(sliceKey, [sliceKey]);
    return;
  }
  const partKeys: string[] = [];
  for (let index = 0; index < queries.length; index += 1) {
    const partKey = `${sliceKey}\u0001chunk-${index}`;
    partKeys.push(partKey);
    parts.push({ partKey, request: { ...request, key: partKey, query: queries[index]! } });
  }
  groups.set(sliceKey, partKeys);
}

async function fetchServiceGroups(
  client: ServiceFederationClient,
  parts: readonly FetchPart[],
  groups: ReadonlyMap<string, readonly string[]>,
  remote: Map<string, SparqlRemoteSlice>,
  localWatermark: QueryWatermark,
): Promise<void> {
  const slices = await client.fetchAll(
    parts.map((part) => part.request),
    localWatermark,
  );
  for (const [sliceKey, partKeys] of groups) {
    const fetched = partKeys.map((partKey) => slices.get(partKey)!);
    remote.set(sliceKey, mergeServiceChunkSlices(fetched));
  }
}

interface RemoteQueryDataset {
  readonly dataset: SparqlDataset | undefined;
  readonly anchors: readonly QueryAnchor[];
}

/** Pre-fetched USING / USING NAMED graphs of one SPARQL Update request. */
export interface RemoteUpdateDataset {
  readonly usingGraphs: ReadonlyMap<string, readonly RdfTriple[]> | undefined;
  readonly anchors: readonly QueryAnchor[];
}

/**
 * Dereference USING / USING NAMED http(s) graph IRIs of a SPARQL Update
 * request that are absent from the local named graphs. A protocol USING
 * dataset overrides update clauses, so nothing is fetched when it is present.
 * Every referenced IRI must pass the allowlist before any network I/O and
 * remote graphs are standardized apart with distinct blank-node prefixes.
 * Fetched graphs are evaluation-only and are never committed to the store.
 */
export async function resolveRemoteUpdateDataset(
  engine: Engine,
  client: RemoteGraphClient,
  text: string,
  tenant: string,
  localWatermark: QueryWatermark,
  protocolUsing: SparqlDatasetSelection | null,
): Promise<RemoteUpdateDataset> {
  const references = engine.updateDatasetReferences(text, tenant, protocolUsing);
  const remoteIris: string[] = [];
  for (const reference of references) {
    if (reference.dereference && !remoteIris.includes(reference.iri)) remoteIris.push(reference.iri);
  }
  if (remoteIris.length === 0) return { usingGraphs: undefined, anchors: [] };
  for (const iri of remoteIris) {
    if (!client.isEndpointAllowed(iri)) {
      throw new NovaError(
        'SERVICE_IRI_NOT_ALLOWED',
        `graph source ${iri} is not allowed`,
        { allowKey: iri },
      );
    }
  }
  const usingGraphs = new Map<string, readonly RdfTriple[]>();
  const anchors: QueryAnchor[] = [];
  let index = 0;
  for (const iri of remoteIris) {
    const document = await client.fetchRemoteGraph(iri, localWatermark);
    usingGraphs.set(iri, relabelBlankNodes(document.triples, `ru${index}_`));
    anchors.push(document.anchor);
    index += 1;
  }
  return { usingGraphs, anchors };
}

/**
 * Dereference FROM / FROM NAMED http(s) graph IRIs that are absent from the
 * local named graphs. Protocol dataset selections override query dataset
 * clauses, so no remote graph is fetched when a protocol dataset is present.
 * Every referenced IRI must pass the allowlist before any network I/O and
 * remote graphs are standardized apart with distinct blank-node prefixes.
 */
async function resolveRemoteQueryDataset(
  engine: Engine,
  client: RemoteGraphClient,
  body: unknown,
  tenant: string,
  localWatermark: QueryWatermark,
  protocolDataset: SparqlDatasetSelection | undefined,
): Promise<RemoteQueryDataset> {
  if (protocolDataset !== undefined) return { dataset: undefined, anchors: [] };
  const references = engine.queryDatasetReferences(body, tenant);
  const remoteIris: string[] = [];
  for (const reference of references) {
    if (reference.dereference && !remoteIris.includes(reference.iri)) remoteIris.push(reference.iri);
  }
  if (remoteIris.length === 0) return { dataset: undefined, anchors: [] };
  for (const iri of remoteIris) {
    if (!client.isEndpointAllowed(iri)) {
      throw new NovaError('SERVICE_IRI_NOT_ALLOWED', `graph source ${iri} is not allowed`, {
        allowKey: iri,
      });
    }
  }
  const remote = new Map<string, readonly RdfTriple[]>();
  const anchors: QueryAnchor[] = [];
  let index = 0;
  for (const iri of remoteIris) {
    const document = await client.fetchRemoteGraph(iri, localWatermark);
    remote.set(iri, relabelBlankNodes(document.triples, `rg${index}_`));
    anchors.push(document.anchor);
    index += 1;
  }
  return { dataset: assembleQueryDataset(references, remote), anchors };
}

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
 * Seed sets above one chunk are fetched as several disjoint VALUES chunks and
 * merged into one frozen slice carrying every chunk anchor.
 */
export async function queryWithServiceFederation(
  engine: Engine,
  client: ServiceFederationClient,
  remoteGraphs: RemoteGraphClient,
  body: unknown,
  tenant: string,
  options?: ServiceFederationOptions,
): Promise<QueryExecution> {
  const captureResult = options?.captureResult;
  const requests = engine.inspectServices(body, tenant);
  const localWatermark: QueryWatermark = {
    groupId: '1',
    lsn: engine.lsn,
    publishedWatermark: engine.lsn,
  };
  const remoteDataset = await resolveRemoteQueryDataset(
    engine,
    remoteGraphs,
    body,
    tenant,
    localWatermark,
    options?.dataset,
  );
  const pushdown = client.pushdownLimits;
  const engineOptions: QueryExecuteOptions = {
    ...(options?.dataset === undefined ? {} : { dataset: options.dataset }),
    ...(remoteDataset.dataset === undefined ? {} : { resolvedDataset: remoteDataset.dataset }),
    ...(remoteDataset.anchors.length === 0 ? {} : { remoteGraphAnchors: remoteDataset.anchors }),
    pushdown,
    serviceRisk: (endpointIri) => client.endpointRisk(endpointIri),
  };
  if (requests.length === 0) {
    return engine.query(body, tenant, {
      ...engineOptions,
      ...(captureResult === undefined ? {} : { captureResult }),
    });
  }
  const remote = new Map<string, SparqlRemoteSlice>();
  const seeds = engine.serviceSeeds(body, tenant, engineOptions);
  const constant = requests.filter((request) => request.variable === null);
  if (constant.length > 0) {
    const parts: FetchPart[] = [];
    const groups = new Map<string, readonly string[]>();
    for (const request of constant) {
      addServiceFetchParts(parts, groups, request, request.key, seeds.get(request.key), pushdown);
    }
    await fetchServiceGroups(client, parts, groups, remote, localWatermark);
  }
  const dynamic = requests.filter((request) => request.variable !== null);
  if (dynamic.length > 0) {
    const patterns = new Map<string, SparqlServiceRequest>();
    for (const request of dynamic) patterns.set(request.key, request);
    const fetched = new Set<string>();
    for (let round = 0; round < MAX_SERVICE_DISCOVERY_ROUNDS; round += 1) {
      const bindings = engine.probeServices(body, tenant, remote, engineOptions);
      const parts: FetchPart[] = [];
      const groups = new Map<string, readonly string[]>();
      for (const binding of bindings) {
        const pattern = patterns.get(binding.key)!;
        const sliceKey = serviceSliceKey(binding.key, binding.iri);
        if (fetched.has(sliceKey)) continue;
        fetched.add(sliceKey);
        addServiceFetchParts(
          parts,
          groups,
          { ...pattern, key: sliceKey, iri: binding.iri, variable: null },
          sliceKey,
          seeds.get(sliceKey),
          pushdown,
        );
      }
      if (groups.size === 0) break;
      await fetchServiceGroups(client, parts, groups, remote, localWatermark);
    }
  }
  return engine.query(body, tenant, {
    ...engineOptions,
    remote,
    ...(captureResult === undefined ? {} : { captureResult }),
  });
}
