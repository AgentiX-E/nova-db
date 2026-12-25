import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceFederationConfig } from '@agentix-e/novadb-specs';
import {
  ServiceFederationClient,
  adaptivePushdownLimits,
  collectSparqlServices,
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
    assert.deepEqual(client.pushdownLimits, { maxRows: 4, maxChunks: 4 });

    fail = true;
    const failed = serviceRequest(endpoint, 'fail');
    assert.equal((await client.fetchAll([failed], testWatermark())).get(failed.key)!.ok, false);
    assert.deepEqual(client.pushdownLimits, { maxRows: 4, maxChunks: 4 });

    fail = false;
    step = 100;
    const fast = serviceRequest(endpoint, 'fast');
    assert.ok((await client.fetchAll([fast], testWatermark())).get(fast.key)!.ok);
    assert.deepEqual(client.pushdownLimits, { maxRows: 5, maxChunks: 4 });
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
    assert.deepEqual(client.pushdownLimits, { maxRows: 4, maxChunks: 4 });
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
    assert.deepEqual(client.costStats(), {
      samples: 0,
      avgLatencyMs: 0,
      latencyP50Ms: 0,
      latencyP95Ms: 0,
      latencyP99Ms: 0,
      avgRows: 0,
      errorRate: 0,
    });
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
  } finally {
    await windowRemote.close();
  }
});
