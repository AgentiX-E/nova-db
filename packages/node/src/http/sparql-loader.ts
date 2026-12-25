import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { ServiceFederationConfig } from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';
import {
  RDF_NQUADS_MEDIA_TYPE,
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  normalizeServiceEndpoint,
  normalizeTriples,
  parseRdfDocument,
  type RdfTriple,
  type SparqlLoadedDocument,
} from '../ontology/index.ts';

/** Media types accepted for documents referenced by SPARQL Update LOAD. */
const SPARQL_LOAD_INPUT_TYPES: readonly string[] = [
  RDF_NTRIPLES_MEDIA_TYPE,
  RDF_TURTLE_MEDIA_TYPE,
  RDF_XML_MEDIA_TYPE,
  RDF_NQUADS_MEDIA_TYPE,
  RDF_TRIG_MEDIA_TYPE,
];

const NO_NAMED_GRAPHS: ReadonlyMap<string, readonly RdfTriple[]> = new Map();

/** Resolves one LOAD document IRI into its graph or dataset payload. */
export type SparqlGraphLoader = (iri: string) => Promise<SparqlLoadedDocument>;

interface LoadHttpResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly body: string;
}

function mediaTypeOf(contentType: string | undefined): string {
  if (contentType === undefined) return '';
  return contentType.split(';')[0]!.trim().toLowerCase();
}

function getRdfDocument(
  url: URL,
  authToken: string | null,
  signal: AbortSignal,
): Promise<LoadHttpResponse> {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers: Record<string, string> = {
    accept: `${RDF_NTRIPLES_MEDIA_TYPE}, ${RDF_TURTLE_MEDIA_TYPE};q=0.9, ${RDF_XML_MEDIA_TYPE};q=0.8, ${RDF_NQUADS_MEDIA_TYPE};q=0.7, ${RDF_TRIG_MEDIA_TYPE};q=0.7`,
  };
  if (authToken !== null) headers.authorization = `Bearer ${authToken}`;
  return new Promise((resolve, reject) => {
    const request = send(url, { method: 'GET', headers, signal }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const raw = response.headers['content-type'];
        resolve({
          status: Number(response.statusCode),
          contentType: typeof raw === 'string' ? raw : undefined,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

/**
 * Build the SPARQL Update LOAD loader over the federation allowlist. Requests
 * outside the allowlist are rejected before any network I/O; accepted
 * endpoints receive a GET with RDF media accept headers, the optional bearer
 * token and the federation timeout.
 */
export function createSparqlGraphLoader(federation: ServiceFederationConfig): SparqlGraphLoader {
  return async (iri: string): Promise<SparqlLoadedDocument> => {
    const endpointKey = normalizeServiceEndpoint(iri);
    if (endpointKey === null || !federation.allow.includes(endpointKey)) {
      throw new NovaError('SERVICE_IRI_NOT_ALLOWED', `graph source ${iri} is not allowed`, {
        allowKey: iri,
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), federation.timeoutMs);
    let response: LoadHttpResponse;
    try {
      response = await getRdfDocument(new URL(endpointKey), federation.authToken, controller.signal);
    } catch {
      clearTimeout(timer);
      throw new NovaError('SPARQL_UPDATE_FAILED', `graph source ${endpointKey} could not be read`, {
        operation: 'load',
        iri,
        reason: controller.signal.aborted ? 'timeout' : 'network',
      });
    }
    clearTimeout(timer);
    if (response.status < 200 || response.status >= 300) {
      throw new NovaError(
        'SPARQL_UPDATE_FAILED',
        `graph source ${endpointKey} answered ${response.status}`,
        { operation: 'load', iri, status: response.status },
      );
    }
    const mediaType = mediaTypeOf(response.contentType) || RDF_TURTLE_MEDIA_TYPE;
    const parsed = parseRdfDocument(mediaType, response.body, endpointKey);
    if (parsed.kind === 'unsupported') {
      throw new NovaError(
        'SPARQL_UNSUPPORTED_MEDIA_TYPE',
        `graph source ${endpointKey} media type is not supported`,
        { contentType: mediaType, supported: SPARQL_LOAD_INPUT_TYPES },
      );
    }
    if (parsed.kind === 'dataset') {
      return {
        triples: normalizeTriples([
          ...parsed.defaultTriples,
          ...[...parsed.namedGraphs.values()].flat(),
        ]),
        defaultTriples: normalizeTriples(parsed.defaultTriples),
        namedGraphs: parsed.namedGraphs,
      };
    }
    return { triples: parsed.triples, defaultTriples: parsed.triples, namedGraphs: NO_NAMED_GRAPHS };
  };
}
