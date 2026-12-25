import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceFederationConfig } from '@agentix-e/novadb-specs';
import {
  SERVICE_CACHE_GENERATION_FILE,
  ServiceFederationClient,
  adaptivePushdownLimits,
  collectSparqlServices,
  createGenerationToken,
  normalizeServiceEndpoint,
  type SparqlServiceRequest,
} from '../src/ontology/index.ts';

interface RemoteRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

interface RemoteReply {
  readonly status?: number;
  readonly etag?: string | null;
  readonly body?: string;
}

type RemoteHandler = (request: RemoteRequest) => RemoteReply;

interface RemoteServer {
  readonly url: string;
  readonly requests: RemoteRequest[];
  setHandler(handler: RemoteHandler): void;
  close(): Promise<void>;
}

const REMOTE_BODY = JSON.stringify({
  head: { vars: ['s', 'rn'] },
  results: {
    bindings: [
      { s: { type: 'uri', value: 'urn:alice' }, rn: { type: 'literal', value: 'Remote Alice' } },
      {
        s: { type: 'uri', value: 'urn:bob' },
        rn: { type: 'typed-literal', value: '7', datatype: 'http://www.w3.org/2001/XMLSchema#integer' },
      },
      { s: { type: 'uri', value: 'urn:carol' }, rn: { type: 'literal', value: 'Ciao', 'xml:lang': 'it' } },
    ],
  },
});

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

async function startRemote(handler: RemoteHandler): Promise<RemoteServer> {
  let current = handler;
  const requests: RemoteRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const recorded: RemoteRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      const reply = current(recorded);
      res.on('error', () => undefined);
      if (reply.etag !== null && reply.etag !== undefined) res.setHeader('etag', reply.etag);
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/sparql-results+json' });
      res.end(reply.body ?? REMOTE_BODY);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    setHandler(next: RemoteHandler): void {
      current = next;
    },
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
    readonly cache?: ServiceFederationConfig['cache'];
    readonly pushdown?: ServiceFederationConfig['pushdown'];
    readonly allow?: readonly string[];
    readonly timeoutMs?: number;
    readonly invalidation?: ServiceFederationConfig['invalidation'];
  } = {},
): ServiceFederationConfig {
  return {
    allow: overrides.allow ?? [endpoint],
    authToken: null,
    timeoutMs: overrides.timeoutMs ?? 1000,
    quotaPerMinute: 100,
    maxPathNodes: 10,
    pushdown: overrides.pushdown ?? { maxRows: 64, maxChunks: 8, adaptive: false },
    cache: overrides.cache ?? { enabled: true, maxEntries: 2, ttlMs: 0, directory: null },
    ...(overrides.invalidation === undefined ? {} : { invalidation: overrides.invalidation }),
  };
}

function serviceRequest(endpoint: string, suffix = ''): SparqlServiceRequest {
  const base = collectSparqlServices(`SELECT * WHERE { SERVICE <${endpoint}> { ?s ?p ?o } }`)[0]!;
  return suffix === '' ? base : { ...base, query: `${base.query}\n# ${suffix}` };
}

function testWatermark(lsn = 1): { groupId: string; lsn: number; publishedWatermark: number } {
  return { groupId: '1', lsn, publishedWatermark: lsn };
}

function cacheFileName(endpoint: string, request: SparqlServiceRequest): string {
  const endpointKey = normalizeServiceEndpoint(endpoint)!;
  const cacheKey = `${endpointKey}\u0000${request.query}`;
  return `${createHash('sha256').update(cacheKey, 'utf8').digest('hex')}.json`;
}

test('shared cache directory persists slices and replays them across independent clients', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-shared-cache-'));
  const remote = await startRemote((request) => {
    if (request.headers['if-none-match'] === '"v1"') return { status: 304, etag: '"v1"', body: '' };
    return { etag: '"v1"', body: REMOTE_BODY };
  });
  const endpoint = `${remote.url}/sparql`;
  try {
    const request = serviceRequest(endpoint);
    const reader = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 4, ttlMs: 60_000, directory: dir },
      }),
    );
    const first = (await reader.fetchAll([request], testWatermark(2))).get(request.key)!;
    assert.ok(first.ok);
    assert.equal(remote.requests.length, 1);
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.json')).length, 1);

    const replay = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 4, ttlMs: 60_000, directory: dir },
      }),
    );
    const shared = (await replay.fetchAll([request], testWatermark(2))).get(request.key)!;
    assert.deepEqual(shared, first);
    assert.equal(remote.requests.length, 1);
    assert.deepEqual(replay.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 0,
      evictions: 0,
      entries: 1,
    });

    const revalidator = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 4, ttlMs: 0, directory: dir },
      }),
    );
    const watermark = testWatermark(9);
    const refreshed = (await revalidator.fetchAll([request], watermark)).get(request.key)!;
    assert.ok(refreshed.ok);
    assert.equal(remote.requests.length, 2);
    assert.equal(remote.requests[1]!.headers['if-none-match'], '"v1"');
    assert.equal(refreshed.anchor.etag, '"v1"');
    assert.equal(refreshed.anchor.fetchLsn, 1);
    assert.deepEqual(refreshed.anchor.localWatermark, watermark);
    assert.equal(refreshed.anchor.bodyDigest, first.anchor.bodyDigest);
    assert.notEqual(refreshed.anchor.fetchSnapshotDigest, first.anchor.fetchSnapshotDigest);
    assert.deepEqual(refreshed.bindings, first.bindings);
    assert.deepEqual(revalidator.cacheStats(), {
      ttlHits: 0,
      revalidations: 1,
      fetches: 1,
      evictions: 0,
      entries: 1,
    });
  } finally {
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared cache directory prunes to maxEntries and ignores malformed entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-shared-prune-'));
  const remote = await startRemote(() => ({ etag: '"p"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  const cache = {
    enabled: true,
    maxEntries: 1,
    ttlMs: 60_000,
    directory: dir,
  };
  try {
    const first = serviceRequest(endpoint, 'a');
    const second = serviceRequest(endpoint, 'b');
    const writer = new ServiceFederationClient(clientConfig(endpoint, { cache }));
    assert.ok((await writer.fetchAll([first], testWatermark())).get(first.key)!.ok);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok((await writer.fetchAll([second], testWatermark())).get(second.key)!.ok);
    assert.equal(remote.requests.length, 2);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith('.json')),
      [cacheFileName(endpoint, second)],
    );

    const reader = new ServiceFederationClient(clientConfig(endpoint, { cache }));
    assert.ok((await reader.fetchAll([second], testWatermark())).get(second.key)!.ok);
    assert.equal(remote.requests.length, 2);
    assert.ok((await reader.fetchAll([first], testWatermark())).get(first.key)!.ok);
    assert.equal(remote.requests.length, 3);
    assert.equal(remote.requests[2]!.headers['if-none-match'], undefined);
    assert.deepEqual(reader.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 1,
      evictions: 1,
      entries: 1,
    });
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith('.json')),
      [cacheFileName(endpoint, first)],
    );

    const malformedDir = mkdtempSync(join(tmpdir(), 'novadb-shared-bad-'));
    const malformedEndpoint = endpoint;
    const malformedRemote = await startRemote(() => ({ etag: '"m"', body: REMOTE_BODY }));
    const malformedBase = `${malformedRemote.url}/sparql`;
    const malformedClient = new ServiceFederationClient(
      clientConfig(malformedBase, {
        cache: { enabled: true, maxEntries: 16, ttlMs: 60_000, directory: malformedDir },
      }),
    );
    try {
      const watermark = testWatermark(4);
      const variants: ((cacheKey: string) => string)[] = [
        () => 'not json',
        () => JSON.stringify(null),
        (key) =>
          JSON.stringify({
            cacheKey: 'other',
            etag: '"m"',
            storedAt: 1,
            body: REMOTE_BODY,
            fetchLsn: 1,
            localWatermark: watermark,
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: 5,
            storedAt: 1,
            body: REMOTE_BODY,
            fetchLsn: 1,
            localWatermark: watermark,
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: 1,
            body: 7,
            fetchLsn: 1,
            localWatermark: watermark,
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: '1',
            body: REMOTE_BODY,
            fetchLsn: 1,
            localWatermark: watermark,
          }),
        (key) =>
          `{"cacheKey":${JSON.stringify(key)},"etag":"\\"m\\"","storedAt":1e999,"body":${JSON.stringify(REMOTE_BODY)},"fetchLsn":1,"localWatermark":${JSON.stringify(watermark)}}`,
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: 1,
            body: REMOTE_BODY,
            fetchLsn: 1.5,
            localWatermark: watermark,
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: 1,
            body: REMOTE_BODY,
            fetchLsn: 1,
            localWatermark: null,
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: 1,
            body: REMOTE_BODY,
            fetchLsn: 1,
            localWatermark: { groupId: 1, lsn: 1, publishedWatermark: 1 },
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: 1,
            body: REMOTE_BODY,
            fetchLsn: 1,
            localWatermark: { groupId: '1', lsn: '1', publishedWatermark: 1 },
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: 1,
            body: REMOTE_BODY,
            fetchLsn: 1,
            localWatermark: { groupId: '1', lsn: 1, publishedWatermark: '1' },
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: 1,
            body: 'not json',
            fetchLsn: 1,
            localWatermark: watermark,
          }),
        (key) =>
          JSON.stringify({
            cacheKey: key,
            etag: '"m"',
            storedAt: 1,
            body: '{}',
            fetchLsn: 1,
            localWatermark: watermark,
          }),
      ];
      for (let index = 0; index < variants.length; index += 1) {
        const request = serviceRequest(malformedBase, `bad-${index}`);
        const endpointKey = normalizeServiceEndpoint(malformedBase)!;
        const cacheKey = `${endpointKey}\u0000${request.query}`;
        writeFileSync(join(malformedDir, cacheFileName(malformedBase, request)), variants[index]!(cacheKey));
        const result = (await malformedClient.fetchAll([request], watermark)).get(request.key)!;
        assert.ok(result.ok, `variant ${index} falls back to network`);
        assert.equal(malformedRemote.requests.length, index + 1);
        const stored = asRecord(JSON.parse(readFileSync(join(malformedDir, cacheFileName(malformedBase, request)), 'utf8')));
        assert.equal(stored.cacheKey, cacheKey);
      }
    } finally {
      await malformedRemote.close();
      rmSync(malformedDir, { recursive: true, force: true });
    }
  } finally {
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unwritable shared directory falls back to process-local caching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-shared-blocked-'));
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'not a directory');
  const remote = await startRemote(() => ({ etag: '"b"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  try {
    const client = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 2, ttlMs: 60_000, directory: blocker },
      }),
    );
    const request = serviceRequest(endpoint);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    assert.deepEqual(client.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 1,
      evictions: 0,
      entries: 1,
    });
  } finally {
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('disabled cache never creates or reads a shared directory', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'novadb-shared-off-')), 'cache');
  const remote = await startRemote(() => ({ etag: '"d"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  try {
    const client = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: false, maxEntries: 2, ttlMs: 60_000, directory: dir },
      }),
    );
    const request = serviceRequest(endpoint);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(client.cacheStats(), {
      ttlHits: 0,
      revalidations: 0,
      fetches: 2,
      evictions: 0,
      entries: 0,
    });
  } finally {
    await remote.close();
    rmSync(join(dir, '..'), { recursive: true, force: true });
  }
});

test('adaptivePushdownLimits shrinks against latency, row and error risk without raising caps', () => {
  const configured = { maxRows: 8, maxChunks: 4 };
  assert.deepEqual(
    adaptivePushdownLimits(
      configured,
      { samples: 0, avgLatencyMs: 0, latencyP50Ms: 0, latencyP95Ms: 0, latencyP99Ms: 0, avgRows: 0, errorRate: 0 },
      1000,
      10,
    ),
    configured,
  );
  assert.deepEqual(
    adaptivePushdownLimits(
      configured,
      { samples: 1, avgLatencyMs: 900, latencyP50Ms: 900, latencyP95Ms: 900, latencyP99Ms: 900, avgRows: 1, errorRate: 0 },
      1000,
      10,
    ),
    { maxRows: 2, maxChunks: 4 },
  );
  assert.deepEqual(
    adaptivePushdownLimits(
      configured,
      { samples: 1, avgLatencyMs: 10, latencyP50Ms: 10, latencyP95Ms: 10, latencyP99Ms: 10, avgRows: 8, errorRate: 0 },
      1000,
      10,
    ),
    { maxRows: 2, maxChunks: 4 },
  );
  assert.deepEqual(
    adaptivePushdownLimits(
      configured,
      { samples: 1, avgLatencyMs: 10, latencyP50Ms: 10, latencyP95Ms: 10, latencyP99Ms: 10, avgRows: 1, errorRate: 0.6 },
      1000,
      10,
    ),
    { maxRows: 4, maxChunks: 4 },
  );
  assert.deepEqual(
    adaptivePushdownLimits(
      configured,
      { samples: 1, avgLatencyMs: 5000, latencyP50Ms: 5000, latencyP95Ms: 5000, latencyP99Ms: 5000, avgRows: 1, errorRate: 0 },
      1000,
      10,
    ),
    { maxRows: 2, maxChunks: 4 },
  );
  assert.deepEqual(
    adaptivePushdownLimits(
      configured,
      { samples: 20, avgLatencyMs: 100, latencyP50Ms: 50, latencyP95Ms: 500, latencyP99Ms: 800, avgRows: 1, errorRate: 0 },
      1000,
      10,
    ),
    { maxRows: 4, maxChunks: 4 },
  );
  assert.deepEqual(
    adaptivePushdownLimits(
      configured,
      { samples: 20, avgLatencyMs: 900, latencyP50Ms: 50, latencyP95Ms: 200, latencyP99Ms: 950, avgRows: 1, errorRate: 0 },
      1000,
      10,
    ),
    { maxRows: 7, maxChunks: 4 },
  );
  assert.deepEqual(
    adaptivePushdownLimits(
      { maxRows: 1, maxChunks: 4 },
      { samples: 1, avgLatencyMs: 10, latencyP50Ms: 10, latencyP95Ms: 10, latencyP99Ms: 10, avgRows: 1, errorRate: 0 },
      1000,
      10,
    ),
    { maxRows: 1, maxChunks: 4 },
  );
  assert.deepEqual(
    adaptivePushdownLimits(
      configured,
      { samples: 1, avgLatencyMs: 0, latencyP50Ms: 0, latencyP95Ms: 0, latencyP99Ms: 0, avgRows: 0, errorRate: 0 },
      0,
      0,
    ),
    configured,
  );
});

test('adaptive client shrinks pushdown limits after slow or failing fetches and recovers on fast ones', async () => {
  let now = 0;
  let step = 400;
  const clock = (): number => {
    const value = now;
    now += step;
    return value;
  };
  let fail = false;
  const remote = await startRemote(() => {
    if (fail) return { status: 500, etag: '"a"', body: '' };
    return { etag: '"a"', body: REMOTE_BODY };
  });
  const endpoint = `${remote.url}/sparql`;
  try {
    const client = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: false, maxEntries: 2, ttlMs: 0, directory: null },
        pushdown: { maxRows: 8, maxChunks: 4, adaptive: true },
      }),
      undefined,
      clock,
    );
    assert.deepEqual(client.pushdownLimits, { maxRows: 8, maxChunks: 4 });

    const first = serviceRequest(endpoint, 'slow-1');
    assert.ok((await client.fetchAll([first], testWatermark())).get(first.key)!.ok);
    assert.deepEqual(client.pushdownLimits, { maxRows: 5, maxChunks: 4 });

    step = 800;
    const second = serviceRequest(endpoint, 'slow-2');
    assert.ok((await client.fetchAll([second], testWatermark())).get(second.key)!.ok);
    assert.deepEqual(client.pushdownLimits, { maxRows: 2, maxChunks: 4 });

    fail = true;
    const failed = serviceRequest(endpoint, 'fail');
    assert.equal((await client.fetchAll([failed], testWatermark())).get(failed.key)!.ok, false);
    assert.deepEqual(client.pushdownLimits, { maxRows: 2, maxChunks: 4 });

    fail = false;
    step = 100;
    const fast = serviceRequest(endpoint, 'fast');
    assert.ok((await client.fetchAll([fast], testWatermark())).get(fast.key)!.ok);
    // A single fast sample cannot move the nearest-rank p95 below the tail.
    assert.equal(client.costStats().latencyP95Ms, 800);
    assert.deepEqual(client.pushdownLimits, { maxRows: 2, maxChunks: 4 });

    for (let index = 0; index < 60; index += 1) {
      const recovery = serviceRequest(endpoint, `recover-${index}`);
      assert.ok((await client.fetchAll([recovery], testWatermark())).get(recovery.key)!.ok);
    }
    assert.equal(client.costStats().latencyP95Ms, 100);
    assert.deepEqual(client.pushdownLimits, { maxRows: 6, maxChunks: 4 });
  } finally {
    await remote.close();
  }

  let secondNow = 0;
  const secondClock = (): number => {
    const value = secondNow;
    secondNow += 900;
    return value;
  };
  const disabledRemote = await startRemote(() => ({ etag: '"f"', body: REMOTE_BODY }));
  try {
    const disabled = new ServiceFederationClient(
      clientConfig(`${disabledRemote.url}/sparql`, {
        cache: { enabled: false, maxEntries: 2, ttlMs: 0, directory: null },
        pushdown: { maxRows: 8, maxChunks: 4, adaptive: false },
      }),
      undefined,
      secondClock,
    );
    const request = serviceRequest(`${disabledRemote.url}/sparql`, 'static');
    assert.ok((await disabled.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.deepEqual(disabled.pushdownLimits, { maxRows: 8, maxChunks: 4 });
  } finally {
    await disabledRemote.close();
  }
});

test('adaptive client aggregates cost samples across multiple endpoints', async () => {
  let now = 0;
  let step = 100;
  const clock = (): number => {
    const value = now;
    now += step;
    return value;
  };
  const remote = await startRemote(() => ({ etag: '"agg"', body: REMOTE_BODY }));
  const firstEndpoint = `${remote.url}/a`;
  const secondEndpoint = `${remote.url}/b`;
  try {
    const client = new ServiceFederationClient(
      clientConfig(firstEndpoint, {
        allow: [firstEndpoint, secondEndpoint],
        cache: { enabled: false, maxEntries: 2, ttlMs: 0, directory: null },
        pushdown: { maxRows: 8, maxChunks: 4, adaptive: true },
      }),
      undefined,
      clock,
    );
    const first = serviceRequest(firstEndpoint, 'one');
    assert.ok((await client.fetchAll([first], testWatermark())).get(first.key)!.ok);
    assert.deepEqual(client.pushdownLimits, { maxRows: 6, maxChunks: 4 });

    step = 900;
    const second = serviceRequest(secondEndpoint, 'two');
    assert.ok((await client.fetchAll([second], testWatermark())).get(second.key)!.ok);
    assert.deepEqual(client.pushdownLimits, { maxRows: 2, maxChunks: 4 });
  } finally {
    await remote.close();
  }
});

test('costStats reports nearest-rank latency percentiles over a bounded window', async () => {
  const remote = await startRemote(() => ({ etag: '"lat"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  let tick = 0;
  const percentiles = [10, 20, 30, 40, 50];
  let sample = 0;
  const clock = (): number => {
    tick += 1;
    if (tick % 2 === 1) return 0;
    const value = percentiles[Math.min(sample, percentiles.length - 1)]!;
    sample += 1;
    return value;
  };
  try {
    const client = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: false, maxEntries: 2, ttlMs: 0, directory: null },
      }),
      undefined,
      clock,
    );
    const emptyCost = {
      samples: 0,
      avgLatencyMs: 0,
      latencyP50Ms: 0,
      latencyP95Ms: 0,
      latencyP99Ms: 0,
      avgRows: 0,
      errorRate: 0,
    };
    assert.deepEqual(client.costStats(), emptyCost);
    assert.deepEqual(client.endpointCost(endpoint), emptyCost);
    assert.equal(client.endpointRisk(endpoint), undefined);
    for (let index = 0; index < percentiles.length; index += 1) {
      const request = serviceRequest(endpoint, `p-${index}`);
      assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    }
    const stats = client.costStats();
    assert.equal(stats.samples, 5);
    assert.equal(stats.latencyP50Ms, 30);
    assert.equal(stats.latencyP95Ms, 50);
    assert.equal(stats.latencyP99Ms, 50);
    assert.equal(stats.errorRate, 0);
    assert.deepEqual(client.endpointCost(endpoint), stats);
    assert.deepEqual(client.endpointCost(`${endpoint}?ignored=1`), stats);
    assert.equal(client.endpointRisk(endpoint), 0.05);
    assert.equal(client.endpointCost('http://127.0.0.1:1/other').samples, 0);
    assert.equal(client.endpointRisk('not a url'), undefined);
  } finally {
    await remote.close();
  }

  let ticks = 0;
  let current = 0;
  const growing = (): number => {
    ticks += 1;
    if (ticks % 2 === 1) return 0;
    current += 10;
    return current;
  };
  const windowRemote = await startRemote(() => ({ etag: '"win"', body: REMOTE_BODY }));
  try {
    const windowed = new ServiceFederationClient(
      clientConfig(`${windowRemote.url}/sparql`, {
        cache: { enabled: false, maxEntries: 2, ttlMs: 0, directory: null },
      }),
      undefined,
      growing,
    );
    for (let index = 0; index < 70; index += 1) {
      const request = serviceRequest(`${windowRemote.url}/sparql`, `w-${index}`);
      assert.ok((await windowed.fetchAll([request], testWatermark())).get(request.key)!.ok);
    }
    const windowStats = windowed.costStats();
    assert.equal(windowStats.samples, 70);
    assert.equal(windowStats.latencyP50Ms, 380);
    assert.equal(windowStats.latencyP95Ms, 670);
    assert.equal(windowStats.latencyP99Ms, 700);
    assert.deepEqual(windowed.endpointCost(`${windowRemote.url}/sparql`), windowStats);
  } finally {
    await windowRemote.close();
  }
});

test('cross-volume invalidation bus clears and rejects cached slices across separate cache directories', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'novadb-bus-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'novadb-bus-b-'));
  let generation = '';
  const bus = await startRemote((request) => {
    if (request.method === 'GET') return { status: 200, body: JSON.stringify({ generation }) };
    if (request.method === 'POST') {
      const parsed = JSON.parse(request.body) as { generation?: unknown };
      if (typeof parsed.generation !== 'string') return { status: 400, body: '' };
      generation = parsed.generation;
      return { status: 204, body: '' };
    }
    return { status: 405, body: '' };
  });
  const remote = await startRemote(() => ({ etag: '"cross"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  const invalidation = {
    endpoint: `${bus.url}/invalidate`,
    authToken: 'bus-token',
    pollIntervalMs: 0,
    timeoutMs: 500,
  };
  const cacheA = { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: dirA };
  const cacheB = { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: dirB };
  const request = serviceRequest(endpoint, 'cross-volume');
  try {
    const writer = new ServiceFederationClient(
      clientConfig(endpoint, { cache: cacheA, invalidation }),
    );
    const reader = new ServiceFederationClient(
      clientConfig(endpoint, { cache: cacheB, invalidation }),
    );
    assert.ok((await writer.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    assert.ok((await writer.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    assert.deepEqual(writer.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 1,
      evictions: 0,
      entries: 1,
    });
    const pulls = bus.requests.filter((entry) => entry.method === 'GET');
    assert.equal(pulls.length, 2);
    assert.equal(pulls[0]!.url, '/invalidate');
    assert.equal(pulls[0]!.headers['x-novadb-federation'], '1');
    assert.equal(pulls[0]!.headers.accept, 'application/json');
    assert.equal(pulls[0]!.headers.authorization, 'Bearer bus-token');

    writer.invalidateCache();
    assert.equal(bus.requests.filter((entry) => entry.method === 'POST').length, 0);
    assert.equal(writer.cacheStats().entries, 0);

    const published = await writer.invalidateCacheEverywhere();
    assert.equal(published.published, true);
    assert.equal(
      published.generation,
      readFileSync(join(dirA, SERVICE_CACHE_GENERATION_FILE), 'utf8'),
    );
    const posts = bus.requests.filter((entry) => entry.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.headers['content-type'], 'application/json');
    assert.equal(posts[0]!.headers.authorization, 'Bearer bus-token');
    assert.deepEqual(JSON.parse(posts[0]!.body), { generation: published.generation });

    assert.ok((await reader.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);
    assert.deepEqual(reader.cacheStats(), {
      ttlHits: 0,
      revalidations: 0,
      fetches: 1,
      evictions: 0,
      entries: 1,
    });
    assert.ok((await reader.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);

    assert.ok((await writer.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 3);

    const second = await reader.invalidateCacheEverywhere();
    assert.equal(second.published, true);
    assert.deepEqual(reader.cacheStats(), {
      ttlHits: 1,
      revalidations: 0,
      fetches: 1,
      evictions: 0,
      entries: 0,
    });
    assert.ok((await writer.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 4);
    assert.equal(remote.requests[3]!.headers['if-none-match'], undefined);
    const writerStored = asRecord(
      JSON.parse(readFileSync(join(dirA, cacheFileName(endpoint, request)), 'utf8')),
    );
    assert.equal(writerStored.networkGeneration, second.generation);
  } finally {
    await bus.close();
    await remote.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('cross-volume invalidation polling is throttled while sync and broadcast stay explicit', async () => {
  let generation = '';
  const bus = await startRemote((request) => {
    if (request.method === 'GET') return { status: 200, body: JSON.stringify({ generation }) };
    const parsed = JSON.parse(request.body) as { generation?: unknown };
    if (typeof parsed.generation !== 'string') return { status: 400, body: '' };
    generation = parsed.generation;
    return { status: 204, body: '' };
  });
  const remote = await startRemote(() => ({ etag: '"throttle"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  const request = serviceRequest(endpoint, 'throttled');
  try {
    const client = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 4, ttlMs: 60_000, directory: null },
        invalidation: {
          endpoint: `${bus.url}/invalidate`,
          authToken: null,
          pollIntervalMs: 60_000,
          timeoutMs: 500,
        },
      }),
    );
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    assert.equal(bus.requests.length, 1);
    assert.equal(bus.requests[0]!.headers.authorization, undefined);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    assert.equal(bus.requests.length, 1);

    generation = 'external-generation';
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    assert.equal(bus.requests.length, 1);
    assert.equal(client.cacheStats().ttlHits, 2);

    const synced = await client.syncInvalidation();
    assert.deepEqual(synced, { generation: 'external-generation', changed: true, synced: true });
    assert.equal(client.cacheStats().entries, 0);
    assert.equal(bus.requests.length, 2);
    const again = await client.syncInvalidation();
    assert.deepEqual(again, { generation: 'external-generation', changed: false, synced: true });
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);
    assert.equal(remote.requests[1]!.headers['if-none-match'], undefined);
    assert.equal(bus.requests.length, 3);

    const plain = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 4, ttlMs: 60_000, directory: null },
      }),
    );
    assert.ok((await plain.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.deepEqual(await plain.syncInvalidation(), {
      generation: '',
      changed: false,
      synced: false,
    });
    const local = await plain.invalidateCacheEverywhere();
    assert.equal(local.published, false);
    assert.equal(typeof local.generation, 'string');
    assert.ok(local.generation.length > 0);
    assert.equal(plain.cacheStats().entries, 0);

    const malformed = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 4, ttlMs: 60_000, directory: null },
        invalidation: {
          endpoint: 'not a url',
          authToken: null,
          pollIntervalMs: 0,
          timeoutMs: 100,
        },
      }),
    );
    assert.deepEqual(await malformed.syncInvalidation(), {
      generation: '',
      changed: false,
      synced: false,
    });
    const invalidPublish = await malformed.invalidateCacheEverywhere();
    assert.equal(invalidPublish.published, false);
    assert.ok((await malformed.fetchAll([request], testWatermark())).get(request.key)!.ok);
  } finally {
    await bus.close();
    await remote.close();
  }
});

test('cross-volume invalidation bus failures fail open without breaking slice caching', async () => {
  const remote = await startRemote(() => ({ etag: '"failopen"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  const bus = await startRemote(() => ({ status: 200, body: 'not json' }));
  const request = serviceRequest(endpoint, 'fail-open');
  try {
    const client = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 4, ttlMs: 60_000, directory: null },
        invalidation: {
          endpoint: `${bus.url}/invalidate`,
          authToken: null,
          pollIntervalMs: 0,
          timeoutMs: 500,
        },
      }),
    );
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    assert.deepEqual(await client.syncInvalidation(), {
      generation: '',
      changed: false,
      synced: false,
    });

    bus.setHandler(() => ({ status: 200, body: JSON.stringify({ generation: 5 }) }));
    assert.equal((await client.syncInvalidation()).synced, false);

    bus.setHandler(() => ({ status: 500, body: JSON.stringify({ generation: 'x' }) }));
    assert.equal((await client.syncInvalidation()).synced, false);

    bus.setHandler(() => ({ status: 200, body: 'x'.repeat(70_000) }));
    assert.equal((await client.syncInvalidation()).synced, false);

    bus.setHandler(() => ({ status: 503, body: '' }));
    const rejected = await client.invalidateCacheEverywhere();
    assert.equal(rejected.published, false);
    assert.equal(client.cacheStats().entries, 0);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);

    const unreachable = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache: { enabled: true, maxEntries: 4, ttlMs: 60_000, directory: null },
        invalidation: {
          endpoint: 'http://127.0.0.1:1/invalidate',
          authToken: null,
          pollIntervalMs: 0,
          timeoutMs: 100,
        },
      }),
    );
    assert.equal((await unreachable.syncInvalidation()).synced, false);
    assert.ok((await unreachable.fetchAll([request], testWatermark())).get(request.key)!.ok);
  } finally {
    await bus.close();
    await remote.close();
  }
});

test('shared slice entries written without a bus are rejected once a bus generation is known', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-bus-format-'));
  const remote = await startRemote(() => ({ etag: '"busfmt"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  const bus = await startRemote(() => ({ status: 200, body: JSON.stringify({ generation: '' }) }));
  const cache = { enabled: true, maxEntries: 4, ttlMs: 60_000, directory: dir };
  const request = serviceRequest(endpoint, 'bus-format');
  try {
    const plain = new ServiceFederationClient(clientConfig(endpoint, { cache }));
    assert.ok((await plain.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 1);
    const stored = asRecord(
      JSON.parse(readFileSync(join(dir, cacheFileName(endpoint, request)), 'utf8')),
    );
    assert.equal(stored.networkGeneration, undefined);

    const busClient = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache,
        invalidation: {
          endpoint: `${bus.url}/invalidate`,
          authToken: null,
          pollIntervalMs: 0,
          timeoutMs: 500,
        },
      }),
    );
    assert.ok((await busClient.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);
    const withBus = asRecord(
      JSON.parse(readFileSync(join(dir, cacheFileName(endpoint, request)), 'utf8')),
    );
    assert.equal(withBus.networkGeneration, '');

    const next = new ServiceFederationClient(
      clientConfig(endpoint, {
        cache,
        invalidation: {
          endpoint: `${bus.url}/invalidate`,
          authToken: null,
          pollIntervalMs: 0,
          timeoutMs: 500,
        },
      }),
    );
    assert.ok((await next.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);
    assert.equal(next.cacheStats().ttlHits, 1);
  } finally {
    await bus.close();
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scoped invalidation clears only listed endpoints while unaffected persisted slices stay valid', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'novadb-scope-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'novadb-scope-b-'));
  let busState: { generation: string; endpoints?: string[] } = { generation: '' };
  const posted: { generation?: unknown; endpoints?: unknown }[] = [];
  const bus = await startRemote((request) => {
    if (request.method === 'GET') return { status: 200, body: JSON.stringify(busState) };
    if (request.method !== 'POST') return { status: 405, body: '' };
    const parsed = JSON.parse(request.body) as { generation: string; endpoints?: string[] };
    posted.push(parsed);
    busState =
      parsed.endpoints === undefined
        ? { generation: parsed.generation }
        : { generation: parsed.generation, endpoints: parsed.endpoints };
    return { status: 204, body: '' };
  });
  const remoteA = await startRemote(() => ({ etag: '"scope-a"', body: REMOTE_BODY }));
  const remoteB = await startRemote(() => ({ etag: '"scope-b"', body: REMOTE_BODY }));
  const endpointA = `${remoteA.url}/sparql`;
  const endpointB = `${remoteB.url}/sparql`;
  const invalidation = {
    endpoint: `${bus.url}/invalidate`,
    authToken: null,
    pollIntervalMs: 0,
    timeoutMs: 500,
  };
  const cacheA = { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: dirA };
  const cacheB = { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: dirB };
  const requestA = serviceRequest(endpointA, 'scoped-a');
  const requestB = serviceRequest(endpointB, 'scoped-b');
  try {
    const writer = new ServiceFederationClient(
      clientConfig(endpointA, { allow: [endpointA, endpointB], cache: cacheA, invalidation }),
    );
    const reader = new ServiceFederationClient(
      clientConfig(endpointA, { allow: [endpointA, endpointB], cache: cacheB, invalidation }),
    );
    for (const client of [writer, reader]) {
      assert.ok((await client.fetchAll([requestA], testWatermark())).get(requestA.key)!.ok);
      assert.ok((await client.fetchAll([requestB], testWatermark())).get(requestB.key)!.ok);
    }
    assert.equal(remoteA.requests.length, 2);
    assert.equal(remoteB.requests.length, 2);

    const scoped = await writer.invalidateCacheEverywhere([
      endpointA,
      endpointA,
      `${endpointA}?ignored=1`,
      'not a url',
    ]);
    assert.equal(scoped.published, true);
    assert.deepEqual(posted[0], { generation: scoped.generation, endpoints: [endpointA] });
    assert.deepEqual(writer.cacheStats(), {
      ttlHits: 0,
      revalidations: 0,
      fetches: 2,
      evictions: 0,
      entries: 1,
    });
    assert.ok((await writer.fetchAll([requestB], testWatermark())).get(requestB.key)!.ok);
    assert.equal(remoteB.requests.length, 2);
    assert.ok((await writer.fetchAll([requestA], testWatermark())).get(requestA.key)!.ok);
    assert.equal(remoteA.requests.length, 3);
    const rewrittenA = asRecord(
      JSON.parse(readFileSync(join(dirA, cacheFileName(endpointA, requestA)), 'utf8')),
    );
    assert.equal(rewrittenA.networkGeneration, scoped.generation);

    const synced = await reader.syncInvalidation();
    assert.deepEqual(synced, {
      generation: scoped.generation,
      changed: true,
      synced: true,
    });
    assert.deepEqual(reader.cacheStats(), {
      ttlHits: 0,
      revalidations: 0,
      fetches: 2,
      evictions: 0,
      entries: 1,
    });
    assert.ok((await reader.fetchAll([requestB], testWatermark())).get(requestB.key)!.ok);
    assert.equal(remoteB.requests.length, 2);
    assert.ok((await reader.fetchAll([requestA], testWatermark())).get(requestA.key)!.ok);
    assert.equal(remoteA.requests.length, 4);

    const restarted = new ServiceFederationClient(
      clientConfig(endpointA, { allow: [endpointA, endpointB], cache: cacheB, invalidation }),
    );
    assert.ok((await restarted.fetchAll([requestA], testWatermark())).get(requestA.key)!.ok);
    assert.equal(remoteA.requests.length, 4);
    assert.equal(restarted.cacheStats().ttlHits, 1);
    assert.ok((await restarted.fetchAll([requestB], testWatermark())).get(requestB.key)!.ok);
    assert.equal(remoteB.requests.length, 2);

    const global = await writer.invalidateCacheEverywhere();
    assert.equal(global.published, true);
    assert.deepEqual(posted[1], { generation: global.generation });
    assert.equal(writer.cacheStats().entries, 0);
    const afterGlobal = await reader.syncInvalidation();
    assert.deepEqual(afterGlobal, { generation: global.generation, changed: true, synced: true });
    assert.equal(reader.cacheStats().entries, 0);
    assert.ok((await reader.fetchAll([requestA], testWatermark())).get(requestA.key)!.ok);
    assert.equal(remoteA.requests.length, 5);
  } finally {
    await bus.close();
    await remoteA.close();
    await remoteB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('rolled back bus generations are ignored using token order and the shared high-water mark', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-rollback-'));
  const remote = await startRemote(() => ({ etag: '"rollback"', body: REMOTE_BODY }));
  const endpoint = `${remote.url}/sparql`;
  const request = serviceRequest(endpoint, 'rollback');
  const newer = createGenerationToken(Date.now() + 60_000);
  const older = 'novadb-gen:00000000000001:0123456789abcdef';
  let generation = older;
  const bus = await startRemote((req) =>
    req.method === 'GET' ? { status: 200, body: JSON.stringify({ generation }) } : { status: 204, body: '' },
  );
  const cache = { enabled: true, maxEntries: 8, ttlMs: 60_000, directory: dir };
  const invalidation = {
    endpoint: `${bus.url}/invalidate`,
    authToken: null,
    pollIntervalMs: 0,
    timeoutMs: 500,
  };
  try {
    const client = new ServiceFederationClient(clientConfig(endpoint, { cache, invalidation }));
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    generation = newer;
    assert.deepEqual(await client.syncInvalidation(), { generation: newer, changed: true, synced: true });
    assert.equal(client.cacheStats().entries, 0);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);
    assert.equal(client.cacheStats().entries, 1);

    generation = older;
    assert.deepEqual(await client.syncInvalidation(), {
      generation: newer,
      changed: false,
      synced: true,
    });
    assert.equal(client.cacheStats().entries, 1);
    assert.ok((await client.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);

    const restarted = new ServiceFederationClient(clientConfig(endpoint, { cache, invalidation }));
    assert.deepEqual(await restarted.syncInvalidation(), {
      generation: newer,
      changed: false,
      synced: true,
    });
    assert.ok((await restarted.fetchAll([request], testWatermark())).get(request.key)!.ok);
    assert.equal(remote.requests.length, 2);
    assert.equal(restarted.cacheStats().ttlHits, 1);

    generation = 'opaque-external-generation';
    assert.deepEqual(await client.syncInvalidation(), {
      generation: 'opaque-external-generation',
      changed: true,
      synced: true,
    });
    assert.equal(client.cacheStats().entries, 0);
  } finally {
    await bus.close();
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
