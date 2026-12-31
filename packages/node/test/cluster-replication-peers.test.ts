import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ClusterReplicationPeerDirectory,
  MAX_CLUSTER_REPLICATION_DIRECTORY_ENTRIES,
  MAX_CLUSTER_REPLICATION_PEER_URL_LENGTH,
  type ClusterReplicationDirectorySeed,
  type ClusterReplicationPeerDirectoryStatus,
} from '../src/http/cluster-replication-peers.ts';
import type { ClusterReplicationOptions } from '../src/http/cluster-replication.ts';
import type { ClusterReplicationSyncOptions } from '../src/http/cluster-replication-sync.ts';

const BASE_MS = Date.parse('2026-12-31T00:00:00.000Z');

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function scriptedFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
}

function seed(overrides: Partial<ClusterReplicationDirectorySeed> = {}): ClusterReplicationDirectorySeed {
  return {
    peerId: 'node-b',
    baseUrl: 'http://peer-b.test',
    mode: 'both',
    ...overrides,
  };
}

function directory(
  peers: readonly ClusterReplicationDirectorySeed[],
  fetchImpl: typeof fetch,
  now: () => number = () => BASE_MS,
): ClusterReplicationPeerDirectory {
  return new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers,
    timeoutMs: 1_000,
    now,
    fetch: fetchImpl,
  });
}

function directoryBody(nodeId: string, configured: unknown[], discovered: unknown[]): unknown {
  return { status: 200, results: { nodeId, configured, discovered } };
}

function peerEntry(peerId: string, baseUrl: string, mode?: unknown): Record<string, unknown> {
  return {
    peerId,
    baseUrl,
    ...(mode === undefined ? {} : { mode }),
  };
}

test('peer directory reports an empty view before any refresh', () => {
  const dir = directory(
    [seed({ peerId: 'node-b', baseUrl: 'http://peer-b.test', mode: 'pull' })],
    scriptedFetch(() => jsonResponse({})),
  );
  const status = dir.status();
  assert.equal(status.nodeId, 'node-a');
  assert.equal(status.refreshedAt, null);
  assert.deepEqual(status.sources, []);
  assert.deepEqual(status.discovered, []);
  assert.deepEqual(status.configured, [
    { peerId: 'node-b', baseUrl: 'http://peer-b.test', mode: 'pull' },
  ]);
  assert.ok(Object.isFrozen(status));
  assert.ok(Object.isFrozen(status.configured));
  assert.ok(Object.isFrozen(status.configured[0]));
  assert.ok(Object.isFrozen(status.discovered));
});

test('peer directory merges discovered peers across seeds and tracks first/last seen', async () => {
  let now = BASE_MS;
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const dir = directory(
    [
      seed({ peerId: 'node-b', baseUrl: 'http://peer-b.test', mode: 'both' }),
      seed({
        peerId: 'node-d',
        baseUrl: 'http://peer-d.test',
        mode: 'pull',
        headers: { authorization: 'Bearer token' },
      }),
    ],
    scriptedFetch((url, init) => {
      urls.push(url);
      headers.push({ ...(init?.headers as Record<string, string>) });
      if (url.startsWith('http://peer-b.test')) {
        return jsonResponse(
          directoryBody(
            'node-b',
            [
              peerEntry('node-a', 'http://peer-a.test', 'both'),
              peerEntry('node-d', 'http://peer-d.test', 'pull'),
            ],
            [
              peerEntry('node-b', 'http://peer-b.test'),
              peerEntry('node-c', 'http://peer-c.test/'),
            ],
          ),
        );
      }
      return jsonResponse(
        directoryBody(
          'node-d',
          [peerEntry('node-b', 'http://peer-b.test', 'both')],
          [
            peerEntry('node-c', 'http://peer-c.test'),
            peerEntry('node-e', 'http://peer-e.test', 'push'),
          ],
        ),
      );
    }),
    () => now,
  );

  const first = await dir.refresh();
  assert.equal(first.refreshedAt, BASE_MS);
  assert.deepEqual(
    first.discovered.map((entry) => ({
      peerId: entry.peerId,
      baseUrl: entry.baseUrl,
      via: [...entry.via],
      firstSeenAt: entry.firstSeenAt,
      lastSeenAt: entry.lastSeenAt,
    })),
    [
      {
        peerId: 'node-c',
        baseUrl: 'http://peer-c.test',
        via: ['node-b', 'node-d'],
        firstSeenAt: BASE_MS,
        lastSeenAt: BASE_MS,
      },
      {
        peerId: 'node-e',
        baseUrl: 'http://peer-e.test',
        via: ['node-d'],
        firstSeenAt: BASE_MS,
        lastSeenAt: BASE_MS,
      },
    ],
  );
  assert.ok(Object.isFrozen(first.discovered[0]));
  assert.ok(Object.isFrozen(first.discovered[0]!.via));
  assert.deepEqual(
    first.sources.map((source) => ({
      peerId: source.peerId,
      ok: source.ok,
      peers: source.peers,
      error: source.error,
    })),
    [
      { peerId: 'node-b', ok: true, peers: 4, error: null },
      { peerId: 'node-d', ok: true, peers: 3, error: null },
    ],
  );
  assert.ok(Object.isFrozen(first.sources));
  assert.ok(Object.isFrozen(first.sources[0]));
  assert.deepEqual(urls, [
    'http://peer-b.test/cluster/replication/peers',
    'http://peer-d.test/cluster/replication/peers',
  ]);
  assert.deepEqual(headers, [
    { accept: 'application/json' },
    { accept: 'application/json', authorization: 'Bearer token' },
  ]);

  // A later refresh advances lastSeenAt for observed peers but keeps firstSeenAt.
  now = BASE_MS + 5_000;
  const second = await dir.refresh();
  assert.equal(second.refreshedAt, now);
  assert.deepEqual(
    second.discovered.map((entry) => [entry.peerId, entry.firstSeenAt, entry.lastSeenAt]),
    [
      ['node-c', BASE_MS, now],
      ['node-e', BASE_MS, now],
    ],
  );
});

test('peer directory retains the last successful listing of a failing seed', async () => {
  let now = BASE_MS;
  let bFails = false;
  const dir = directory(
    [
      seed({ peerId: 'node-b', baseUrl: 'http://peer-b.test' }),
      seed({ peerId: 'node-d', baseUrl: 'http://peer-d.test' }),
    ],
    scriptedFetch((url) => {
      if (url.startsWith('http://peer-b.test')) {
        if (bFails) return new Response('boom', { status: 503 });
        return jsonResponse(
          directoryBody('node-b', [], [peerEntry('node-c', 'http://peer-c.test')]),
        );
      }
      return jsonResponse(
        directoryBody('node-d', [], [
          peerEntry('node-c', 'http://peer-c.test'),
          peerEntry('node-e', 'http://peer-e.test'),
        ]),
      );
    }),
    () => now,
  );
  await dir.refresh();

  now = BASE_MS + 10_000;
  bFails = true;
  const degraded = await dir.refresh();
  assert.equal(degraded.refreshedAt, now);
  assert.deepEqual(
    degraded.sources.map((source) => [source.peerId, source.ok, source.peers, source.error]),
    [
      ['node-b', false, 0, 'HTTP 503'],
      ['node-d', true, 2, null],
    ],
  );
  assert.deepEqual(
    degraded.discovered.map((entry) => ({
      peerId: entry.peerId,
      via: [...entry.via],
      firstSeenAt: entry.firstSeenAt,
      lastSeenAt: entry.lastSeenAt,
    })),
    [
      {
        peerId: 'node-c',
        via: ['node-b', 'node-d'],
        firstSeenAt: BASE_MS,
        lastSeenAt: now,
      },
      {
        peerId: 'node-e',
        via: ['node-d'],
        firstSeenAt: BASE_MS,
        lastSeenAt: now,
      },
    ],
  );

  // When both seeds stop advertising a peer it disappears and loses its history.
  now = BASE_MS + 20_000;
  const empty = directory(
    [
      seed({ peerId: 'node-b', baseUrl: 'http://peer-b.test' }),
      seed({ peerId: 'node-d', baseUrl: 'http://peer-d.test' }),
    ],
    scriptedFetch((url) =>
      jsonResponse(
        directoryBody(
          url.startsWith('http://peer-b.test') ? 'node-b' : 'node-d',
          [],
          [],
        ),
      ),
    ),
    () => now,
  );
  await empty.refresh();
  assert.deepEqual(empty.status().discovered, []);
  assert.equal(empty.status().refreshedAt, now);

  // A socket-level rejection is reported like an HTTP failure, including
  // non-Error rejections.
  const unreachable = directory(
    [seed()],
    scriptedFetch(() => Promise.reject(new Error('connect ECONNREFUSED'))),
  );
  const failed = await unreachable.refresh();
  assert.equal(failed.sources[0]!.ok, false);
  assert.equal(failed.sources[0]!.error, 'connect ECONNREFUSED');
  assert.deepEqual(failed.discovered, []);

  const stringFailure = directory(
    [seed()],
    scriptedFetch(() => Promise.reject('socket closed')),
  );
  const rejected = await stringFailure.refresh();
  assert.equal(rejected.sources[0]!.error, 'socket closed');
});

test('peer directory sorts discovered peers by identifier across listings', async () => {
  const dir = directory(
    [seed()],
    scriptedFetch(() =>
      jsonResponse(
        directoryBody('node-b', [], [
          peerEntry('node-z', 'http://peer-z.test'),
          peerEntry('node-c', 'http://peer-c.test'),
        ]),
      ),
    ),
  );
  const status = await dir.refresh();
  assert.deepEqual(
    status.discovered.map((entry) => entry.peerId),
    ['node-c', 'node-z'],
  );
});

test('peer directory drops peers that are no longer advertised and resets their history', async () => {
  let now = BASE_MS;
  let advertise = true;
  const dir = directory(
    [seed({ peerId: 'node-b', baseUrl: 'http://peer-b.test' })],
    scriptedFetch(() =>
      jsonResponse(
        directoryBody(
          'node-b',
          [],
          advertise ? [peerEntry('node-c', 'http://peer-c.test')] : [],
        ),
      ),
    ),
    () => now,
  );
  const first = await dir.refresh();
  assert.equal(first.discovered.length, 1);

  now = BASE_MS + 1_000;
  advertise = false;
  const dropped = await dir.refresh();
  assert.deepEqual(dropped.discovered, []);

  now = BASE_MS + 2_000;
  advertise = true;
  const reappeared = await dir.refresh();
  assert.equal(reappeared.discovered.length, 1);
  assert.equal(reappeared.discovered[0]!.firstSeenAt, BASE_MS + 2_000);
  assert.equal(reappeared.discovered[0]!.lastSeenAt, BASE_MS + 2_000);
});

test('peer directory rejects malformed advertised peer listings', async () => {
  const invalidBodies: { name: string; body: unknown; error: RegExp | string }[] = [
    { name: 'non-object', body: null, error: /peer directory response is invalid/ },
    { name: 'missing results', body: { status: 200 }, error: /peer directory response is invalid/ },
    {
      name: 'invalid node id',
      body: { results: { nodeId: 'bad node', configured: [], discovered: [] } },
      error: /peer directory response is invalid/,
    },
    {
      name: 'node mismatch',
      body: { results: { nodeId: 'node-z', configured: [], discovered: [] } },
      error: 'remote node id node-z does not match peer node-b',
    },
    {
      name: 'configured not array',
      body: { results: { nodeId: 'node-b', configured: {}, discovered: [] } },
      error: /peer directory response is invalid/,
    },
    {
      name: 'discovered not array',
      body: { results: { nodeId: 'node-b', configured: [], discovered: null } },
      error: /peer directory response is invalid/,
    },
    {
      name: 'too many entries',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: Array.from(
            { length: MAX_CLUSTER_REPLICATION_DIRECTORY_ENTRIES + 1 },
            (_unused, index) => peerEntry(`node-${index}`, `http://peer-${index}.test`),
          ),
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'duplicate peer id',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [peerEntry('node-c', 'http://peer-c.test')],
          discovered: [peerEntry('node-c', 'http://peer-c.test')],
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry not object',
      body: { results: { nodeId: 'node-b', configured: [null], discovered: [] } },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry unknown key',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: [{ ...peerEntry('node-c', 'http://peer-c.test'), extra: 1 }],
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry invalid peer id',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: [peerEntry('bad peer', 'http://peer-c.test')],
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry empty base url',
      body: {
        results: { nodeId: 'node-b', configured: [], discovered: [peerEntry('node-c', '')] },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry non-http base url',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: [peerEntry('node-c', 'ftp://peer-c.test')],
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry malformed base url',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: [peerEntry('node-c', 'http://[bad')],
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry credentials base url',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: [peerEntry('node-c', 'http://user:pass@peer-c.test')],
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry oversized base url',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: [
            peerEntry('node-c', `http://peer-c.test/${'x'.repeat(MAX_CLUSTER_REPLICATION_PEER_URL_LENGTH)}`),
          ],
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry invalid mode type',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: [peerEntry('node-c', 'http://peer-c.test', 7)],
        },
      },
      error: /peer directory response is invalid/,
    },
    {
      name: 'entry invalid mode value',
      body: {
        results: {
          nodeId: 'node-b',
          configured: [],
          discovered: [peerEntry('node-c', 'http://peer-c.test', 'sideways')],
        },
      },
      error: /peer directory response is invalid/,
    },
  ];
  for (const invalid of invalidBodies) {
    const dir = directory(
      [seed()],
      scriptedFetch(() => jsonResponse(invalid.body)),
    );
    const status = await dir.refresh();
    assert.equal(status.sources[0]!.ok, false, invalid.name);
    if (typeof invalid.error === 'string') {
      assert.equal(status.sources[0]!.error, invalid.error, invalid.name);
    } else {
      assert.match(status.sources[0]!.error ?? '', invalid.error, invalid.name);
    }
    assert.deepEqual(status.discovered, [], invalid.name);
  }
});

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

async function startNode(
  dataDir: string,
  options: {
    readonly nodeId: string;
    readonly now: () => number;
    readonly clusterReplication?: ClusterReplicationOptions;
    readonly clusterReplicationSync?: ClusterReplicationSyncOptions;
  },
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    clusterClock: { nodeId: options.nodeId, now: options.now },
    ...(options.clusterReplication === undefined
      ? {}
      : { clusterReplication: options.clusterReplication }),
    ...(options.clusterReplicationSync === undefined
      ? {}
      : { clusterReplicationSync: options.clusterReplicationSync }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

interface HttpResult {
  readonly status: number;
  readonly json: Record<string, unknown> | null;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  const results = result.json['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results));
  return results as Record<string, unknown>;
}

test('peer discovery routes require configured synchronization and an empty body', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-peers-unconfigured-'));
  const node = await startNode(join(root, 'a'), {
    nodeId: 'node-a',
    now: () => BASE_MS,
    clusterReplication: { capacity: 4, conflictCapacity: 2 },
  });
  try {
    assert.equal((await call(node.base, 'GET', '/cluster/replication/peers')).status, 404);
    assert.equal(
      (await call(node.base, 'POST', '/cluster/replication/peers/refresh')).status,
      404,
    );
    assert.equal(
      (await call(node.base, 'GET', '/cluster/replication/changes?since=0')).status,
      200,
    );
  } finally {
    await node.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('peer directory serves configured peers and discovers peers through a real seed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-peers-http-'));
  let now = BASE_MS;
  const nodeC = await startNode(join(root, 'c'), {
    nodeId: 'node-c',
    now: () => BASE_MS,
    clusterReplication: { capacity: 8, conflictCapacity: 4 },
  });
  const nodeB = await startNode(join(root, 'b'), {
    nodeId: 'node-b',
    now: () => BASE_MS,
    clusterReplication: { capacity: 8, conflictCapacity: 4 },
    clusterReplicationSync: {
      peers: [
        { peerId: 'node-a', baseUrl: 'http://node-a.invalid', mode: 'both' },
        { peerId: 'node-c', baseUrl: nodeC.base, mode: 'both' },
      ],
      intervalMs: null,
      now: () => BASE_MS,
    },
  });
  const nodeA = await startNode(join(root, 'a'), {
    nodeId: 'node-a',
    now: () => BASE_MS,
    clusterReplication: { capacity: 8, conflictCapacity: 4 },
    clusterReplicationSync: {
      peers: [{ peerId: 'node-b', baseUrl: nodeB.base, mode: 'pull' }],
      intervalMs: null,
      now: () => now,
    },
  });
  try {
    assert.equal(
      (await call(nodeA.base, 'GET', '/cluster/replication/peers?extra=1')).status,
      400,
    );
    assert.equal(
      (await call(nodeA.base, 'POST', '/cluster/replication/peers/refresh?extra=1')).status,
      400,
    );
    const withBody = await fetch(`${nodeA.base}/cluster/replication/peers/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unexpected: true }),
    });
    assert.equal(withBody.status, 400);

    const initial = resultsOf(await call(nodeA.base, 'GET', '/cluster/replication/peers'));
    assert.equal(initial['nodeId'], 'node-a');
    assert.equal(initial['refreshedAt'], null);
    assert.deepEqual(initial['discovered'], []);
    assert.deepEqual(
      (initial['configured'] as Record<string, unknown>[]).map((entry) => ({
        peerId: entry['peerId'],
        mode: entry['mode'],
      })),
      [{ peerId: 'node-b', mode: 'pull' }],
    );

    const refreshed = resultsOf(
      await call(nodeA.base, 'POST', '/cluster/replication/peers/refresh'),
    );
    assert.equal(refreshed['refreshedAt'], BASE_MS);
    const discovered = refreshed['discovered'] as Record<string, unknown>[];
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!['peerId'], 'node-c');
    assert.equal(discovered[0]!['baseUrl'], nodeC.base);
    assert.deepEqual(discovered[0]!['via'], ['node-b']);
    assert.equal(discovered[0]!['firstSeenAt'], BASE_MS);
    assert.equal(discovered[0]!['lastSeenAt'], BASE_MS);
    const sources = refreshed['sources'] as Record<string, unknown>[];
    assert.equal(sources.length, 1);
    assert.equal(sources[0]!['peerId'], 'node-b');
    assert.equal(sources[0]!['ok'], true);
    assert.equal(sources[0]!['peers'], 2);

    now = BASE_MS + 1_000;
    // A stopped seed is reported as a failed source while the previously
    // discovered listing is retained without advancing its last-seen time.
    await nodeB.close();
    const failed = resultsOf(
      await call(nodeA.base, 'POST', '/cluster/replication/peers/refresh'),
    );
    assert.equal(failed['refreshedAt'], now);
    const failedSources = failed['sources'] as Record<string, unknown>[];
    assert.equal(failedSources[0]!['ok'], false);
    assert.match(String(failedSources[0]!['error']), /fetch failed|HTTP/);
    const retained = failed['discovered'] as Record<string, unknown>[];
    assert.equal(retained.length, 1);
    assert.equal(retained[0]!['firstSeenAt'], BASE_MS);
    assert.equal(retained[0]!['lastSeenAt'], BASE_MS);
  } finally {
    await nodeA.close();
    await nodeB.close();
    await nodeC.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('peer directory validates its background refresh interval', () => {
  const valid = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => BASE_MS,
    refreshIntervalMs: 50,
    fetch: scriptedFetch(() => jsonResponse(directoryBody('node-b', [], []))),
  });
  assert.equal(valid.disposed, false);
  valid.dispose();

  for (const rejected of [0, -5, 1.5, Number.NaN]) {
    assert.throws(
      () =>
        new ClusterReplicationPeerDirectory({
          nodeId: 'node-a',
          peers: [seed()],
          timeoutMs: 1_000,
          now: () => BASE_MS,
          refreshIntervalMs: rejected,
          fetch: scriptedFetch(() => jsonResponse(directoryBody('node-b', [], []))),
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(
          error.message,
          'clusterReplicationSync.intervalMs: must be a positive integer or null',
        );
        return true;
      },
    );
  }
});

test('peer directory coalesces concurrent refreshes into one seed round', async () => {
  let calls = 0;
  let release: (() => void) | null = null;
  const dir = directory(
    [seed()],
    scriptedFetch(() => {
      calls += 1;
      return new Promise<Response>((resolve) => {
        release = () => {
          resolve(
            jsonResponse(
              directoryBody('node-b', [], [peerEntry('node-c', 'http://peer-c.test')]),
            ),
          );
        };
      });
    }),
  );
  const first = dir.refresh();
  const second = dir.refresh();
  const background = dir.refresh({ force: false });
  assert.equal(calls, 1);
  assert.ok(release !== null);
  (release as () => void)();
  const [a, b, c] = await Promise.all([first, second, background]);
  assert.equal(calls, 1);
  assert.deepEqual(
    a.discovered.map((entry) => entry.peerId),
    ['node-c'],
  );
  assert.deepEqual(
    b.discovered.map((entry) => entry.peerId),
    ['node-c'],
  );
  assert.deepEqual(
    c.discovered.map((entry) => entry.peerId),
    ['node-c'],
  );

  // A later refresh starts a fresh round once the shared one settled.
  release = null;
  const third = dir.refresh();
  assert.equal(calls, 2);
  await Promise.resolve();
  (release as unknown as () => void)();
  const settled = await third;
  assert.equal(settled.discovered[0]!.peerId, 'node-c');
});

test('peer directory refreshes on a background interval and stops on dispose', async () => {
  let calls = 0;
  let now = BASE_MS;
  const dir = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => now,
    refreshIntervalMs: 10,
    fetch: scriptedFetch(() => {
      calls += 1;
      now += 5;
      return jsonResponse(
        directoryBody('node-b', [], [peerEntry('node-c', 'http://peer-c.test')]),
      );
    }),
  });
  try {
    const deadline = Date.now() + 2_000;
    while (calls < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(calls >= 2, `expected repeated background refreshes, saw ${calls}`);
    assert.ok(dir.status().refreshedAt !== null);
    assert.equal(dir.status().discovered[0]!.peerId, 'node-c');
    dir.dispose();
    assert.equal(dir.disposed, true);
    const stoppedAt = calls;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls, stoppedAt);
  } finally {
    dir.dispose();
  }

  // Disposed before its first tick never contacts a seed.
  let idleCalls = 0;
  const idle = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => BASE_MS,
    refreshIntervalMs: 10,
    fetch: scriptedFetch(() => {
      idleCalls += 1;
      return jsonResponse(directoryBody('node-b', [], []));
    }),
  });
  idle.dispose();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(idleCalls, 0);

  // Disposing while a round is in flight does not schedule another one.
  let inflightCalls = 0;
  let release: (() => void) | null = null;
  const inflight = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => BASE_MS,
    refreshIntervalMs: 10,
    fetch: scriptedFetch(() => {
      inflightCalls += 1;
      return new Promise<Response>((resolve) => {
        release = () => {
          resolve(jsonResponse(directoryBody('node-b', [], [])));
        };
      });
    }),
  });
  const deadline = Date.now() + 2_000;
  while (release === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(release !== null, 'background refresh never started');
  inflight.dispose();
  (release as unknown as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(inflightCalls, 1);
});

test('peer directory validates jitter, staleness and backoff options', () => {
  const valid = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => BASE_MS,
    refreshIntervalMs: null,
    jitterRatio: 0,
    staleAfterMs: null,
    maxBackoffMs: 1,
    fetch: scriptedFetch(() => jsonResponse(directoryBody('node-b', [], []))),
  });
  assert.equal(valid.status().stale, false);
  valid.dispose();

  const cases: readonly [Record<string, unknown>, string][] = [
    [
      { jitterRatio: -0.1 },
      'clusterReplicationSync.jitterRatio: must be a number between 0 and 1',
    ],
    [
      { jitterRatio: 1.1 },
      'clusterReplicationSync.jitterRatio: must be a number between 0 and 1',
    ],
    [
      { jitterRatio: Number.NaN },
      'clusterReplicationSync.jitterRatio: must be a number between 0 and 1',
    ],
    [
      { staleAfterMs: 0 },
      'clusterReplicationSync.staleAfterMs: must be a positive integer or null',
    ],
    [
      { staleAfterMs: 1.5 },
      'clusterReplicationSync.staleAfterMs: must be a positive integer or null',
    ],
    [
      { maxBackoffMs: 0 },
      'clusterReplicationSync.maxBackoffMs: must be a positive integer',
    ],
    [
      { maxBackoffMs: 2.5 },
      'clusterReplicationSync.maxBackoffMs: must be a positive integer',
    ],
  ];
  for (const [override, message] of cases) {
    assert.throws(
      () =>
        new ClusterReplicationPeerDirectory({
          nodeId: 'node-a',
          peers: [seed()],
          timeoutMs: 1_000,
          now: () => BASE_MS,
          fetch: scriptedFetch(() => jsonResponse(directoryBody('node-b', [], []))),
          ...override,
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.message, message);
        return true;
      },
    );
  }
});

test('peer directory reports staleness and age from the injected clock', async () => {
  let now = BASE_MS;
  const dir = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => now,
    refreshIntervalMs: null,
    staleAfterMs: 100,
    fetch: scriptedFetch(() => jsonResponse(directoryBody('node-b', [], []))),
  });
  try {
    // Before any refresh the view is stale and has no age.
    assert.equal(dir.status().stale, true);
    assert.equal(dir.status().ageMs, null);
    await dir.refresh();
    assert.equal(dir.status().stale, false);
    assert.equal(dir.status().ageMs, 0);
    now += 100;
    assert.equal(dir.status().stale, false);
    assert.equal(dir.status().ageMs, 100);
    now += 1;
    assert.equal(dir.status().stale, true);
    assert.equal(dir.status().ageMs, 101);
    // The injected clock moving backwards never yields a negative age.
    now -= 500;
    assert.equal(dir.status().ageMs, 0);
  } finally {
    dir.dispose();
  }

  // A configured refresh interval defaults the staleness bound to twice it.
  const derived = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => BASE_MS,
    refreshIntervalMs: 50,
    fetch: scriptedFetch(() => jsonResponse(directoryBody('node-b', [], []))),
  });
  try {
    // Scheduled background refresh exposes the next tick instant.
    assert.notEqual(derived.status().nextRefreshAt, null);
    await derived.refresh();
    assert.equal(derived.status().stale, false);
  } finally {
    derived.dispose();
  }
  assert.equal(derived.status().nextRefreshAt, null);
});

test('peer directory merges jitter and exponential backoff with a capped delay', async () => {
  let now = BASE_MS;
  let fail = true;
  const dir = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => now,
    refreshIntervalMs: 15,
    jitterRatio: 0,
    staleAfterMs: 1_000,
    maxBackoffMs: 30,
    random: () => 0.5,
    fetch: scriptedFetch(() => {
      now += 100;
      return fail
        ? jsonResponse({ detail: 'down' }, 503)
        : jsonResponse(directoryBody('node-b', [], []));
    }),
  });
  const waitFor = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 2_000;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.ok(predicate(), 'condition was not reached in time');
  };
  try {
    assert.equal(dir.status().nextRefreshAt, BASE_MS + 15);
    await waitFor(
      () =>
        dir.status().consecutiveFailures === 1 &&
        dir.status().seeds[0]!.consecutiveFailures === 1 &&
        dir.status().seeds[0]!.nextAttemptAt === BASE_MS + 30 &&
        dir.status().nextRefreshAt === BASE_MS + 130,
    );
    await waitFor(
      () =>
        dir.status().consecutiveFailures === 2 &&
        dir.status().seeds[0]!.consecutiveFailures === 2 &&
        dir.status().seeds[0]!.nextAttemptAt === BASE_MS + 130 &&
        dir.status().nextRefreshAt === BASE_MS + 230,
    );
    fail = false;
    await waitFor(
      () =>
        dir.status().consecutiveFailures === 0 &&
        dir.status().seeds[0]!.consecutiveFailures === 0 &&
        dir.status().seeds[0]!.nextAttemptAt === null &&
        dir.status().nextRefreshAt === BASE_MS + 315,
    );
    assert.equal(dir.status().stale, false);
    assert.equal(dir.status().seeds[0]!.skipped, false);
  } finally {
    dir.dispose();
  }

  // Jitter is deterministic with an injected random source and never below 1 ms.
  const low = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => BASE_MS,
    refreshIntervalMs: 1_000,
    jitterRatio: 1,
    random: () => 0,
    fetch: scriptedFetch(() => jsonResponse(directoryBody('node-b', [], []))),
  });
  assert.equal(low.status().nextRefreshAt, BASE_MS + 1);
  low.dispose();
  const high = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => BASE_MS,
    refreshIntervalMs: 1_000,
    jitterRatio: 1,
    random: () => 1,
    fetch: scriptedFetch(() => jsonResponse(directoryBody('node-b', [], []))),
  });
  assert.equal(high.status().nextRefreshAt, BASE_MS + 2_000);
  high.dispose();

  // A seedless directory is never considered failed, and successes reset the streak.
  const empty = directory([], scriptedFetch(() => jsonResponse({})));
  try {
    await empty.refresh();
    assert.equal(empty.status().consecutiveFailures, 0);
  } finally {
    empty.dispose();
  }
  let broken = true;
  const manual = directory(
    [seed()],
    scriptedFetch(() =>
      broken ? jsonResponse({}, 503) : jsonResponse(directoryBody('node-b', [], [])),
    ),
  );
  try {
    await manual.refresh();
    await manual.refresh();
    assert.equal(manual.status().consecutiveFailures, 2);
    broken = false;
    await manual.refresh();
    assert.equal(manual.status().consecutiveFailures, 0);
  } finally {
    manual.dispose();
  }
});

test('peer directory backs off failing seeds individually and skips them in background rounds', async () => {
  let now = BASE_MS;
  let bFails = true;
  const calls: string[] = [];
  const dir = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [
      seed({ peerId: 'node-b', baseUrl: 'http://peer-b.test' }),
      seed({ peerId: 'node-d', baseUrl: 'http://peer-d.test' }),
    ],
    timeoutMs: 1_000,
    now: () => now,
    refreshIntervalMs: 100,
    jitterRatio: 0,
    maxBackoffMs: 300,
    random: () => 0.5,
    fetch: scriptedFetch((url) => {
      calls.push(url);
      if (url.startsWith('http://peer-b.test')) {
        return bFails
          ? jsonResponse({ detail: 'down' }, 503)
          : jsonResponse(directoryBody('node-b', [], []));
      }
      return jsonResponse(directoryBody('node-d', [], []));
    }),
  });
  try {
    // Forced rounds contact every seed; a failure opens that seed's backoff window.
    const first = await dir.refresh({ force: true });
    assert.deepEqual(
      first.sources.map((source) => [source.peerId, source.ok]),
      [
        ['node-b', false],
        ['node-d', true],
      ],
    );
    assert.equal(first.seeds[0]!.consecutiveFailures, 1);
    assert.equal(first.seeds[0]!.nextAttemptAt, BASE_MS + 200);
    assert.equal(first.seeds[0]!.lastAttemptAt, BASE_MS);
    assert.equal(first.seeds[0]!.lastSuccessAt, null);
    assert.equal(first.seeds[1]!.consecutiveFailures, 0);
    assert.equal(first.seeds[1]!.nextAttemptAt, null);
    assert.equal(first.seeds[0]!.skipped, false);
    assert.equal(first.consecutiveFailures, 0);
    assert.ok(Object.isFrozen(first.seeds));
    assert.ok(Object.isFrozen(first.seeds[0]));

    // A background round inside the window skips only the backed-off seed.
    now = BASE_MS + 100;
    calls.length = 0;
    const second = await dir.refresh({ force: false });
    assert.deepEqual(calls, ['http://peer-d.test/cluster/replication/peers']);
    assert.deepEqual(second.sources.map((source) => source.peerId), ['node-d']);
    assert.equal(second.seeds[0]!.skipped, true);
    assert.equal(second.seeds[0]!.lastAttemptAt, BASE_MS);
    assert.equal(second.seeds[1]!.skipped, false);
    assert.equal(second.refreshedAt, BASE_MS + 100);
    assert.equal(second.consecutiveFailures, 0);

    // The seed stays skipped until its window expires.
    now = BASE_MS + 150;
    const third = await dir.refresh({ force: false });
    assert.deepEqual(third.sources.map((source) => source.peerId), ['node-d']);
    assert.equal(third.seeds[0]!.nextAttemptAt, BASE_MS + 200);

    // At expiry the seed is retried; a second failure doubles its backoff (capped).
    now = BASE_MS + 200;
    calls.length = 0;
    const fourth = await dir.refresh({ force: false });
    assert.deepEqual(calls, [
      'http://peer-b.test/cluster/replication/peers',
      'http://peer-d.test/cluster/replication/peers',
    ]);
    assert.equal(fourth.seeds[0]!.consecutiveFailures, 2);
    assert.equal(fourth.seeds[0]!.nextAttemptAt, BASE_MS + 200 + 300);
    assert.equal(fourth.seeds[0]!.skipped, false);
    assert.equal(fourth.consecutiveFailures, 0);

    // An explicit refresh ignores the backoff window and recovers the seed.
    now = BASE_MS + 250;
    bFails = false;
    calls.length = 0;
    const forced = await dir.refresh();
    assert.deepEqual(calls, [
      'http://peer-b.test/cluster/replication/peers',
      'http://peer-d.test/cluster/replication/peers',
    ]);
    assert.equal(forced.seeds[0]!.consecutiveFailures, 0);
    assert.equal(forced.seeds[0]!.nextAttemptAt, null);
    assert.equal(forced.seeds[0]!.lastSuccessAt, BASE_MS + 250);
    assert.equal(forced.seeds[0]!.skipped, false);
  } finally {
    dir.dispose();
  }
});

test('peer directory coalesces background rounds and leaves the view untouched when every seed is skipped', async () => {
  let now = BASE_MS;
  let calls = 0;
  const releases: (() => void)[] = [];
  const dir = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [seed()],
    timeoutMs: 1_000,
    now: () => now,
    refreshIntervalMs: 100,
    jitterRatio: 0,
    maxBackoffMs: 300,
    random: () => 0.5,
    fetch: scriptedFetch(() => {
      calls += 1;
      return new Promise<Response>((resolve) => {
        releases.push(() => {
          resolve(jsonResponse({ detail: 'down' }, 503));
        });
      });
    }),
  });
  try {
    const background = dir.refresh({ force: false });
    const coalesced = dir.refresh({ force: false });
    const forced = dir.refresh({ force: true });
    assert.equal(calls, 1);
    assert.equal(releases.length, 1);
    releases[0]!();
    const first = await background;
    assert.equal(first.seeds[0]!.consecutiveFailures, 1);
    assert.equal(first.seeds[0]!.nextAttemptAt, BASE_MS + 200);
    assert.equal((await coalesced).seeds[0]!.consecutiveFailures, 1);
    // The forced caller runs one forced round after the background round settles.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(releases.length, 2);
    releases[1]!();
    const forcedResult = await forced;
    assert.equal(forcedResult.seeds[0]!.consecutiveFailures, 2);
    assert.equal(forcedResult.seeds[0]!.skipped, false);
    assert.equal(forcedResult.consecutiveFailures, 2);

    // A background round before the window expires contacts nobody and keeps
    // the previous view, sources and failure counters unchanged.
    now = BASE_MS + 50;
    const skipped = await dir.refresh({ force: false });
    assert.equal(calls, 2);
    assert.equal(skipped.refreshedAt, BASE_MS);
    assert.deepEqual(skipped.sources.map((source) => source.ok), [false]);
    assert.equal(skipped.seeds[0]!.skipped, true);
    assert.equal(skipped.seeds[0]!.consecutiveFailures, 2);
    assert.equal(skipped.consecutiveFailures, 2);
  } finally {
    dir.dispose();
  }
});
