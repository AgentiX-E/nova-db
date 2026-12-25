import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceFederationConfig } from '@agentix-e/novadb-specs';
import { NovaError } from '../src/errors.ts';
import {
  FederationOutboundState,
  RemoteGraphClient,
  SERVICE_CACHE_GENERATION_FILE,
  SERVICE_CACHE_LOCK_FILE,
  SERVICE_CACHE_LOCK_STALE_MS,
  ServiceFederationClient,
  collectSparqlServices,
  normalizeServiceEndpoint,
  type SparqlServiceRequest,
} from '../src/ontology/index.ts';

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

interface RemoteServer {
  readonly url: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

const QUERY_BODY = JSON.stringify({
  head: { vars: ['s'] },
  results: { bindings: [{ s: { type: 'uri', value: 'urn:row' } }] },
});
const GRAPH_BODY = '<urn:graph-s> <urn:graph-p> "ok" .\n';

async function startRemote(): Promise<RemoteServer> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.on('error', () => undefined);
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/turtle', etag: '"graph-v1"' });
        res.end(GRAPH_BODY);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/sparql-results+json', etag: '"query-v1"' });
      res.end(QUERY_BODY);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function clientConfig(
  endpoint: string,
  overrides: {
    readonly allow?: readonly string[];
    readonly quotaPerMinute?: number;
    readonly endpointQuotas?: Readonly<Record<string, number>>;
    readonly cache?: ServiceFederationConfig['cache'];
    readonly timeoutMs?: number;
  } = {},
): ServiceFederationConfig {
  return {
    allow: overrides.allow ?? [endpoint],
    authToken: null,
    timeoutMs: overrides.timeoutMs ?? 1000,
    quotaPerMinute: overrides.quotaPerMinute ?? 100,
    endpointQuotas: overrides.endpointQuotas ?? {},
    maxPathNodes: 10,
    pushdown: { maxRows: 64, maxChunks: 8, adaptive: false },
    cache: overrides.cache ?? { enabled: false, maxEntries: 2, ttlMs: 0, directory: null },
  };
}

function serviceRequest(endpoint: string, suffix = ''): SparqlServiceRequest {
  const base = collectSparqlServices(`SELECT * WHERE { SERVICE <${endpoint}> { ?s ?p ?o } }`)[0]!;
  return suffix === '' ? base : { ...base, query: `${base.query}\n# ${suffix}` };
}

function watermark(lsn = 1): { groupId: string; lsn: number; publishedWatermark: number } {
  return { groupId: '1', lsn, publishedWatermark: lsn };
}

function cacheFileName(endpoint: string, request: SparqlServiceRequest): string {
  const endpointKey = normalizeServiceEndpoint(endpoint)!;
  const cacheKey = `${endpointKey}\u0000${request.query}`;
  return `${createHash('sha256').update(cacheKey, 'utf8').digest('hex')}.json`;
}

function jsonEntries(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.json'));
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test('FederationOutboundState layers endpoint windows under the global quota', () => {
  const endpointA = 'http://a.example/sparql';
  const endpointB = 'http://b.example/sparql';
  const endpointC = 'http://c.example/sparql';
  const state = new FederationOutboundState(5, { [endpointA]: 1, [endpointB]: 2 });
  assert.equal(state.reserve(0), null);
  assert.equal(state.reserve(1, endpointA), null);
  assert.deepEqual(state.reserve(2, endpointA), {
    retryAfterSeconds: 60,
    scope: 'endpoint',
    limit: 1,
  });
  assert.equal(state.reserve(3, endpointB), null);
  assert.equal(state.reserve(4, endpointB), null);
  assert.deepEqual(state.reserve(5, endpointB), {
    retryAfterSeconds: 60,
    scope: 'endpoint',
    limit: 2,
  });
  assert.equal(state.reserve(6, endpointC), null);
  assert.deepEqual(state.reserve(7, endpointC), {
    retryAfterSeconds: 60,
    scope: 'global',
    limit: 5,
  });
  assert.deepEqual(state.reserve(60_000, endpointA), {
    retryAfterSeconds: 1,
    scope: 'endpoint',
    limit: 1,
  });
  assert.equal(state.reserve(60_001, endpointA), null);
});

test('per-endpoint quota blocks one SERVICE endpoint without spending global slots', async () => {
  const remote = await startRemote();
  const endpointA = `${remote.url}/a`;
  const endpointB = `${remote.url}/b`;
  try {
    const blocked = new ServiceFederationClient(
      clientConfig(endpointA, {
        allow: [endpointA, endpointB],
        quotaPerMinute: 3,
        endpointQuotas: { [endpointA]: 1 },
      }),
    );
    const a1 = serviceRequest(endpointA, 'one');
    const a2 = serviceRequest(endpointA, 'two');
    assert.ok((await blocked.fetchAll([a1], watermark())).get(a1.key)!.ok);
    const denied = (await blocked.fetchAll([a2], watermark())).get(a2.key)!;
    assert.equal(denied.ok, false);
    if (denied.ok) assert.fail('endpoint quota must deny the second request');
    assert.equal(denied.error.code, 'SERVICE_QUOTA_EXCEEDED');
    const deniedDetails = asRecord(denied.error.details);
    assert.equal(deniedDetails.endpoint, endpointA);
    assert.equal(deniedDetails.endpointQuotaPerMinute, 1);
    assert.equal(deniedDetails.quotaPerMinute, 3);
    assert.equal(typeof deniedDetails.retryAfterSeconds, 'number');
    assert.equal(remote.requests.length, 1);

    const b1 = serviceRequest(endpointB, 'one');
    const b2 = serviceRequest(endpointB, 'two');
    const b3 = serviceRequest(endpointB, 'three');
    assert.ok((await blocked.fetchAll([b1], watermark())).get(b1.key)!.ok);
    assert.ok((await blocked.fetchAll([b2], watermark())).get(b2.key)!.ok);
    const global = (await blocked.fetchAll([b3], watermark())).get(b3.key)!;
    assert.equal(global.ok, false);
    if (global.ok) assert.fail('global quota must deny the fourth request');
    assert.equal(global.error.code, 'SERVICE_QUOTA_EXCEEDED');
    const globalDetails = asRecord(global.error.details);
    assert.equal(globalDetails.quotaPerMinute, 3);
    assert.equal(globalDetails.endpoint, undefined);
    assert.equal(remote.requests.length, 3);
  } finally {
    await remote.close();
  }
});

test('remote graph client enforces per-endpoint quota with named details', async () => {
  const remote = await startRemote();
  const graphIri = `${remote.url}/graph`;
  try {
    const client = new RemoteGraphClient(
      clientConfig(graphIri, {
        quotaPerMinute: 5,
        endpointQuotas: { [graphIri]: 1 },
      }),
    );
    await client.fetchRemoteGraph(graphIri, watermark());
    let failure: unknown;
    try {
      await client.fetchRemoteGraph(graphIri, watermark());
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof NovaError);
    assert.equal(failure.code, 'SERVICE_QUOTA_EXCEEDED');
    assert.equal(failure.status, 429);
    assert.equal(failure.context?.endpoint, graphIri);
    assert.equal(failure.context?.endpointQuotaPerMinute, 1);
    assert.equal(failure.context?.quotaPerMinute, 5);
    assert.equal(typeof failure.context?.retryAfterSeconds, 'number');
    assert.equal(remote.requests.length, 1);

    const globalClient = new RemoteGraphClient(
      clientConfig(graphIri, {
        quotaPerMinute: 1,
        endpointQuotas: { [graphIri]: 5 },
      }),
    );
    await globalClient.fetchRemoteGraph(graphIri, watermark());
    let globalFailure: unknown;
    try {
      await globalClient.fetchRemoteGraph(graphIri, watermark());
    } catch (error) {
      globalFailure = error;
    }
    assert.ok(globalFailure instanceof NovaError);
    assert.equal(globalFailure.code, 'SERVICE_QUOTA_EXCEEDED');
    assert.equal(globalFailure.context?.quotaPerMinute, 1);
    assert.equal(globalFailure.context?.endpoint, undefined);
    assert.equal(remote.requests.length, 2);
  } finally {
    await remote.close();
  }
});

test('shared cache invalidation generation clears memory and rejects older persisted entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-invalidation-'));
  const remote = await startRemote();
  const endpoint = `${remote.url}/sparql`;
  const cache: ServiceFederationConfig['cache'] = {
    enabled: true,
    maxEntries: 8,
    ttlMs: 60_000,
    directory: dir,
  };
  try {
    const request = serviceRequest(endpoint, 'invalidate');
    const writer = new ServiceFederationClient(clientConfig(endpoint, { cache }));
    const reader = new ServiceFederationClient(clientConfig(endpoint, { cache }));

    const first = (await writer.fetchAll([request], watermark())).get(request.key)!;
    assert.ok(first.ok);
    assert.equal(remote.requests.length, 1);
    const replayed = (await reader.fetchAll([request], watermark())).get(request.key)!;
    assert.deepEqual(replayed, first);
    assert.equal(remote.requests.length, 1);
    assert.deepEqual(reader.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 0,
      evictions: 0,
      entries: 1,
    });

    writer.invalidateCache();
    assert.equal(writer.cacheStats().entries, 0);
    assert.equal(existsSync(join(dir, SERVICE_CACHE_GENERATION_FILE)), true);

    const refreshed = (await reader.fetchAll([request], watermark())).get(request.key)!;
    assert.ok(refreshed.ok);
    assert.equal(remote.requests.length, 2);
    assert.equal(remote.requests[1]!.headers['if-none-match'], undefined);
    assert.deepEqual(reader.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 1,
      evictions: 0,
      entries: 1,
    });
    const generation = readFileSync(join(dir, SERVICE_CACHE_GENERATION_FILE), 'utf8');
    const stored = asRecord(
      JSON.parse(readFileSync(join(dir, cacheFileName(endpoint, request)), 'utf8')),
    );
    assert.equal(stored.generation, generation);

    const replayAfterInvalidation = (await writer.fetchAll([request], watermark())).get(request.key)!;
    assert.deepEqual(replayAfterInvalidation, refreshed);
    assert.equal(remote.requests.length, 2);
    assert.deepEqual(writer.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 1,
      evictions: 0,
      entries: 1,
    });

    const beforeLocal = remote.requests.length;
    const local = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: null },
      }),
    );
    const localRequest = serviceRequest(endpoint, 'local');
    assert.ok((await local.fetchAll([localRequest], watermark())).get(localRequest.key)!.ok);
    assert.ok((await local.fetchAll([localRequest], watermark())).get(localRequest.key)!.ok);
    assert.equal(remote.requests.length, beforeLocal + 1);
    local.invalidateCache();
    assert.equal(local.cacheStats().entries, 0);
    assert.ok((await local.fetchAll([localRequest], watermark())).get(localRequest.key)!.ok);
    assert.equal(remote.requests.length, beforeLocal + 2);
    assert.equal(remote.requests[beforeLocal + 1]!.headers['if-none-match'], undefined);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory');
    const beforeBlocked = remote.requests.length;
    const unwritable = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: blocker },
      }),
    );
    const blockedRequest = serviceRequest(endpoint, 'blocked-dir');
    assert.ok((await unwritable.fetchAll([blockedRequest], watermark())).get(blockedRequest.key)!.ok);
    assert.ok((await unwritable.fetchAll([blockedRequest], watermark())).get(blockedRequest.key)!.ok);
    assert.equal(remote.requests.length, beforeBlocked + 1);
    unwritable.invalidateCache();
    assert.equal(unwritable.cacheStats().entries, 0);
    assert.ok((await unwritable.fetchAll([blockedRequest], watermark())).get(blockedRequest.key)!.ok);
    assert.equal(remote.requests.length, beforeBlocked + 2);
  } finally {
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared cache maintenance skips pruning while locked and steals stale locks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cache-lock-'));
  const remote = await startRemote();
  const endpoint = `${remote.url}/sparql`;
  const cache: ServiceFederationConfig['cache'] = {
    enabled: true,
    maxEntries: 1,
    ttlMs: 0,
    directory: dir,
  };
  const lockPath = join(dir, SERVICE_CACHE_LOCK_FILE);
  const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));
  try {
    const writer = new ServiceFederationClient(clientConfig(endpoint, { cache }));
    const fetchNamed = async (suffix: string): Promise<void> => {
      const request = serviceRequest(endpoint, suffix);
      const slice = (await writer.fetchAll([request], watermark())).get(request.key)!;
      assert.ok(slice.ok);
    };

    await fetchNamed('lock-a');
    assert.deepEqual(jsonEntries(dir), [cacheFileName(endpoint, serviceRequest(endpoint, 'lock-a'))]);

    mkdirSync(lockPath);
    await pause();
    await fetchNamed('lock-b');
    assert.equal(existsSync(lockPath), true);
    assert.equal(jsonEntries(dir).length, 2);

    rmSync(lockPath, { recursive: true, force: true });
    await pause();
    await fetchNamed('lock-c');
    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(jsonEntries(dir), [cacheFileName(endpoint, serviceRequest(endpoint, 'lock-c'))]);

    const staleTime = new Date(Date.now() - SERVICE_CACHE_LOCK_STALE_MS - 1000);
    mkdirSync(lockPath);
    utimesSync(lockPath, staleTime, staleTime);
    await pause();
    await fetchNamed('lock-d');
    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(jsonEntries(dir), [cacheFileName(endpoint, serviceRequest(endpoint, 'lock-d'))]);

    writeFileSync(lockPath, 'stale lock file');
    utimesSync(lockPath, staleTime, staleTime);
    await pause();
    await fetchNamed('lock-e');
    assert.equal(existsSync(lockPath), false);
    assert.deepEqual(jsonEntries(dir), [cacheFileName(endpoint, serviceRequest(endpoint, 'lock-e'))]);
  } finally {
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
