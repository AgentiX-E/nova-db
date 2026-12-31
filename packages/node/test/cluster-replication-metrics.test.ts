import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { ClusterClock } from '../src/http/cluster-clock.ts';
import {
  ClusterReplicationLedger,
  type ClusterReplicationOptions,
} from '../src/http/cluster-replication.ts';
import {
  CLUSTER_REPLICATION_METRICS_QUERY_KEYS,
  collectClusterReplicationMetrics,
  formatClusterReplicationMetricsPrometheus,
  parseClusterReplicationMetricsFormat,
} from '../src/http/cluster-replication-metrics.ts';
import {
  ClusterReplicationPeerDirectory,
  type ClusterReplicationPeerDirectoryStatus,
} from '../src/http/cluster-replication-peers.ts';
import {
  ClusterReplicationSync,
  parseClusterReplicationSyncOptions,
  type ClusterReplicationSyncOptions,
  type ClusterReplicationSyncStatus,
} from '../src/http/cluster-replication-sync.ts';

const BASE_MS = Date.parse('2026-12-31T00:00:00.000Z');
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const EPOCH = '11111111-1111-4111-8111-111111111111';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

function makeLedger(capacity = 8): ClusterReplicationLedger {
  const clock = new ClusterClock({ nodeId: 'node-a', stateFile: null, now: (): number => BASE_MS });
  return new ClusterReplicationLedger({ clock, stateFile: null, capacity });
}

function parseSyncOptions(overrides: Record<string, unknown> = {}): NonNullable<
  ReturnType<typeof parseClusterReplicationSyncOptions>
> {
  const parsed = parseClusterReplicationSyncOptions({
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test' }],
    intervalMs: null,
    now: () => BASE_MS,
    ...overrides,
  });
  assert.ok(parsed !== null);
  return parsed;
}

function makeSync(
  ledger: ClusterReplicationLedger,
  overrides: Record<string, unknown> = {},
): ClusterReplicationSync {
  return new ClusterReplicationSync({ ...parseSyncOptions(overrides), ledger });
}

function changesEnvelope(): Response {
  return jsonResponse({
    status: 200,
    results: {
      nodeId: 'node-b',
      epoch: EPOCH,
      since: 0,
      cursor: 2,
      nextSince: 2,
      hasMore: false,
      total: 1,
      records: [
        {
          target: 'bucket',
          key: 'obj',
          sha256: H2,
          size: 20,
          deleted: false,
          origin: 'node-b',
          stamp: `${BASE_MS}-1-node-b`,
          floor: `${BASE_MS}-0-node-b`,
          revision: 2,
        },
      ],
    },
  });
}

test('cluster replication metrics parser accepts json and prometheus only', () => {
  assert.deepEqual([...CLUSTER_REPLICATION_METRICS_QUERY_KEYS], ['format']);
  assert.equal(parseClusterReplicationMetricsFormat(null), 'json');
  assert.equal(parseClusterReplicationMetricsFormat('json'), 'json');
  assert.equal(parseClusterReplicationMetricsFormat('prometheus'), 'prometheus');
  assert.throws(
    () => parseClusterReplicationMetricsFormat('text'),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_VALIDATION_FAILED');
      assert.equal(error.message, 'query format must be "json" or "prometheus"');
      return true;
    },
  );
});

test('cluster replication ledger stats report committed counters without disclosing entries', () => {
  const ledger = makeLedger(6);
  const initial = ledger.stats();
  assert.deepEqual(initial, {
    nodeId: 'node-a',
    records: 0,
    bytes: 0,
    capacity: 6,
    conflicts: 0,
    resolutions: 0,
    revision: 0,
    retainedFrom: 0,
    epoch: initial.epoch,
  });
  assert.match(initial.epoch, UUID_PATTERN);
  assert.equal(Object.isFrozen(initial), true);

  ledger.write({ target: 'bucket', key: 'obj', sha256: H1, size: 10, deleted: false });
  ledger.write({ target: 'bucket', key: 'obj2', sha256: H1, size: 10, deleted: false });
  ledger.write({ target: 'archive', key: 'obj3', sha256: H1, size: 7, deleted: false });
  const stats = ledger.stats();
  assert.equal(stats.records, 3);
  assert.equal(stats.bytes, 27);
  assert.equal(stats.capacity, 6);
  assert.equal(stats.revision, 3);
  assert.equal(stats.epoch, initial.epoch);
  assert.equal('records' in stats, true);
  // Per-target breakdown is sorted by target name and frozen.
  const targets = ledger.targetStats();
  assert.deepEqual(targets, [
    { target: 'archive', records: 1, bytes: 7 },
    { target: 'bucket', records: 2, bytes: 20 },
  ]);
  assert.equal(Object.isFrozen(targets), true);
  assert.equal(Object.isFrozen(targets[0]), true);
  assert.deepEqual(makeLedger(4).targetStats(), []);
});

test('cluster replication metrics snapshot gathers ledger, sync and directory state', async () => {
  const ledger = makeLedger();
  ledger.write({ target: 'bucket', key: 'obj', sha256: H1, size: 10, deleted: false });

  const withoutSections = collectClusterReplicationMetrics({
    ledger,
    sync: null,
    directory: null,
  });
  assert.equal(withoutSections.nodeId, 'node-a');
  assert.equal(withoutSections.replication.records, 1);
  assert.equal(withoutSections.replication.revision, 1);
  assert.equal(withoutSections.sync, null);
  assert.equal(withoutSections.directory, null);
  assert.equal(Object.isFrozen(withoutSections), true);

  const sync = makeSync(ledger, {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) =>
      url.includes('/cluster/replication/changes') ? changesEnvelope() : jsonResponse({}, 503),
    ),
  });
  const directory = new ClusterReplicationPeerDirectory({
    nodeId: 'node-a',
    peers: [
      { peerId: 'node-b', baseUrl: 'http://peer-b.test', mode: 'pull' },
      { peerId: 'node-c', baseUrl: 'http://peer-c.test', mode: 'both' },
    ],
    timeoutMs: 1_000,
    now: () => BASE_MS,
    fetch: scriptedFetch((url) => {
      if (url.startsWith('http://peer-b.test')) {
        return jsonResponse({
          status: 200,
          results: {
            nodeId: 'node-b',
            configured: [],
            discovered: [{ peerId: 'node-d', baseUrl: 'http://peer-d.test', mode: 'pull' }],
          },
        });
      }
      return jsonResponse({ detail: 'boom' }, 503);
    }),
  });
  try {
    await directory.refresh();
    const round = await sync.syncOnce();
    assert.equal(round.peers[0]!.ok, true);

    const snapshot = collectClusterReplicationMetrics({ ledger, sync, directory });
    assert.equal(snapshot.sync?.intervalMs, null);
    assert.equal(snapshot.sync?.peers.length, 1);
    assert.equal(snapshot.sync?.peers[0]!.pullCursor, 2);
    assert.equal(snapshot.sync?.lastRound?.peers[0]!.pull?.applied, 1);
    assert.deepEqual(snapshot.directory, {
      configured: 2,
      discovered: 1,
      failedSources: 1,
      refreshedAt: BASE_MS,
      stale: false,
      ageMs: 0,
      consecutiveFailures: 0,
      seeds: [
        { peerId: 'node-b', consecutiveFailures: 0, nextAttemptAt: null, skipped: false },
        { peerId: 'node-c', consecutiveFailures: 1, nextAttemptAt: null, skipped: false },
      ],
    });
    assert.deepEqual(snapshot.sync?.exchanges, [
      {
        peerId: 'node-b',
        mode: 'pull',
        direction: 'pull',
        count: 1,
        sumSeconds: 0,
        buckets: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      },
    ]);
    assert.deepEqual(snapshot.targets, [
      { target: 'bucket', records: 1, bytes: 20 },
    ]);

    const text = formatClusterReplicationMetricsPrometheus(snapshot);
    assert.equal(text.endsWith('\n'), true);
    for (const expected of [
      '# HELP novadb_cluster_replication_records_retained Retained replicated register entries.',
      '# TYPE novadb_cluster_replication_records_retained gauge',
      'novadb_cluster_replication_records_retained 1',
      'novadb_cluster_replication_records_bytes 20',
      'novadb_cluster_replication_target_records{target="bucket"} 1',
      'novadb_cluster_replication_target_bytes{target="bucket"} 20',
      'novadb_cluster_replication_records_capacity 8',
      'novadb_cluster_replication_conflicts_retained 1',
      'novadb_cluster_replication_resolutions_retained 0',
      'novadb_cluster_replication_revision 2',
      'novadb_cluster_replication_retained_from 0',
      'novadb_cluster_replication_sync_peer_state{peer="node-b",mode="pull",state="healthy"} 1',
      'novadb_cluster_replication_sync_peer_consecutive_failures{peer="node-b",mode="pull"} 0',
      'novadb_cluster_replication_sync_peer_pulled{peer="node-b",mode="pull"} 1',
      'novadb_cluster_replication_sync_peer_pushed{peer="node-b",mode="pull"} 0',
      'novadb_cluster_replication_sync_peer_pushed_bytes{peer="node-b",mode="pull"} 0',
      'novadb_cluster_replication_sync_exchange_duration_seconds_bucket{peer="node-b",mode="pull",direction="pull",le="0.005"} 1',
      'novadb_cluster_replication_sync_exchange_duration_seconds_bucket{peer="node-b",mode="pull",direction="pull",le="+Inf"} 1',
      'novadb_cluster_replication_sync_exchange_duration_seconds_sum{peer="node-b",mode="pull",direction="pull"} 0',
      'novadb_cluster_replication_sync_exchange_duration_seconds_count{peer="node-b",mode="pull",direction="pull"} 1',
      'novadb_cluster_replication_sync_peer_conflicts{peer="node-b",mode="pull"} 1',
      'novadb_cluster_replication_sync_peer_pull_cursor{peer="node-b",mode="pull"} 2',
      'novadb_cluster_replication_sync_peer_pull_resets{peer="node-b",mode="pull"} 0',
      `novadb_cluster_replication_sync_peer_last_success_timestamp_seconds{peer="node-b",mode="pull"} ${Math.floor(BASE_MS / 1000)}`,
      'novadb_cluster_replication_directory_configured 2',
      'novadb_cluster_replication_directory_discovered 1',
      'novadb_cluster_replication_directory_failed_sources 1',
      `novadb_cluster_replication_directory_last_refresh_timestamp_seconds ${Math.floor(BASE_MS / 1000)}`,
      'novadb_cluster_replication_directory_stale 0',
      'novadb_cluster_replication_directory_age_seconds 0',
      'novadb_cluster_replication_directory_consecutive_failures 0',
      'novadb_cluster_replication_directory_seed_consecutive_failures{peer="node-b"} 0',
      'novadb_cluster_replication_directory_seed_consecutive_failures{peer="node-c"} 1',
      'novadb_cluster_replication_directory_seed_skipped{peer="node-b"} 0',
      'novadb_cluster_replication_directory_seed_next_attempt_timestamp_seconds{peer="node-b"} 0',
    ]) {
      assert.equal(text.includes(expected), true, `missing line: ${expected}`);
    }
    const pulledBytesLine = text
      .split('\n')
      .find((line) =>
        line.startsWith(
          'novadb_cluster_replication_sync_peer_pulled_bytes{peer="node-b",mode="pull"} ',
        ),
      );
    assert.ok(pulledBytesLine !== undefined);
    assert.ok(Number(pulledBytesLine.split(' ')[1]) > 0);
  } finally {
    sync.dispose();
    directory.dispose();
  }
});

test('cluster replication metrics render unset cursors, timestamps and escaped labels', () => {
  const ledger = makeLedger();
  const syncStatus: ClusterReplicationSyncStatus = {
    nodeId: 'node-a',
    intervalMs: 5_000,
    peers: [
      {
        peerId: 'node-"b"\\c\nd',
        mode: 'pull',
        state: 'down',
        consecutiveFailures: 3,
        lastAttemptAt: null,
        lastSuccessAt: null,
        nextAttemptAt: null,
        lastError: 'HTTP 503',
        pulled: 0,
        pushed: 1,
        pulledBytes: 0,
        pushedBytes: 7,
        conflicts: 2,
        pullCursor: null,
        pullResets: 4,
      },
    ],
    lastRound: null,
  };
  const directoryStatus: ClusterReplicationPeerDirectoryStatus = {
    nodeId: 'node-a',
    configured: [],
    discovered: [],
    refreshedAt: null,
    sources: [
      { peerId: 'node-b', ok: false, peers: 0, error: 'HTTP 503' },
      { peerId: 'node-c', ok: true, peers: 0, error: null },
    ],
    stale: true,
    ageMs: null,
    consecutiveFailures: 3,
    nextRefreshAt: null,
    seeds: [
      {
        peerId: 'node-b',
        consecutiveFailures: 2,
        nextAttemptAt: BASE_MS + 5_000,
        lastAttemptAt: BASE_MS,
        lastSuccessAt: null,
        skipped: true,
      },
    ],
  };
  const exchanges = [
    {
      peerId: 'node-"b"\\c\nd',
      mode: 'pull',
      direction: 'pull',
      count: 2,
      sumSeconds: 0.5,
      buckets: [0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    },
  ];
  const snapshot = collectClusterReplicationMetrics({
    ledger,
    sync: {
      status: () => syncStatus,
      exchangeDurations: () => exchanges,
    } as unknown as ClusterReplicationSync,
    directory: {
      status: () => directoryStatus,
    } as unknown as ClusterReplicationPeerDirectory,
  });
  assert.equal(snapshot.sync?.peers[0]!.pullCursor, null);
  assert.deepEqual(snapshot.directory, {
    configured: 0,
    discovered: 0,
    failedSources: 1,
    refreshedAt: null,
    stale: true,
    ageMs: null,
    consecutiveFailures: 3,
    seeds: [
      {
        peerId: 'node-b',
        consecutiveFailures: 2,
        nextAttemptAt: BASE_MS + 5_000,
        skipped: true,
      },
    ],
  });

  const text = formatClusterReplicationMetricsPrometheus(snapshot);
  assert.equal(
    text.includes(
      'novadb_cluster_replication_sync_peer_state{peer="node-\\"b\\"\\\\c\\nd",mode="pull",state="down"} 1',
    ),
    true,
  );
  assert.equal(
    text.includes('novadb_cluster_replication_sync_peer_pull_cursor{peer="node-\\"b\\"\\\\c\\nd",mode="pull"} 0'),
    true,
  );
  assert.equal(
    text.includes(
      'novadb_cluster_replication_sync_peer_pull_resets{peer="node-\\"b\\"\\\\c\\nd",mode="pull"} 4',
    ),
    true,
  );
  // A peer that has not succeeded yet contributes no success timestamp series.
  assert.equal(text.includes('novadb_cluster_replication_sync_peer_last_success_timestamp_seconds'), false);
  assert.equal(
    text.includes(
      'novadb_cluster_replication_sync_peer_pushed_bytes{peer="node-\\"b\\"\\\\c\\nd",mode="pull"} 7',
    ),
    true,
  );
  assert.equal(
    text.includes(
      'novadb_cluster_replication_sync_exchange_duration_seconds_count{peer="node-\\"b\\"\\\\c\\nd",mode="pull",direction="pull"} 2',
    ),
    true,
  );
  assert.equal(
    text.includes(
      'novadb_cluster_replication_sync_exchange_duration_seconds_bucket{peer="node-\\"b\\"\\\\c\\nd",mode="pull",direction="pull",le="0.01"} 1',
    ),
    true,
  );
  // A directory that has never been refreshed reports timestamp zero.
  assert.equal(
    text.includes('novadb_cluster_replication_directory_last_refresh_timestamp_seconds 0'),
    true,
  );
  assert.equal(text.includes('novadb_cluster_replication_directory_failed_sources 1'), true);
  assert.equal(text.includes('novadb_cluster_replication_directory_stale 1'), true);
  assert.equal(text.includes('novadb_cluster_replication_directory_age_seconds 0'), true);
  assert.equal(text.includes('novadb_cluster_replication_directory_consecutive_failures 3'), true);
  assert.equal(
    text.includes('novadb_cluster_replication_directory_seed_consecutive_failures{peer="node-b"} 2'),
    true,
  );
  assert.equal(
    text.includes('novadb_cluster_replication_directory_seed_skipped{peer="node-b"} 1'),
    true,
  );
  assert.equal(
    text.includes(
      `novadb_cluster_replication_directory_seed_next_attempt_timestamp_seconds{peer="node-b"} ${Math.floor((BASE_MS + 5_000) / 1000)}`,
    ),
    true,
  );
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

test('cluster replication metrics route serves json and prometheus with gating', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-metrics-'));
  const disabled = await startNode(join(root, 'd'), {
    nodeId: 'node-d',
    now: () => BASE_MS,
  });
  const nodeB = await startNode(join(root, 'b'), {
    nodeId: 'node-b',
    now: () => BASE_MS,
    clusterReplication: { capacity: 8, conflictCapacity: 4 },
  });
  const nodeA = await startNode(join(root, 'a'), {
    nodeId: 'node-a',
    now: () => BASE_MS,
    clusterReplication: { capacity: 8, conflictCapacity: 4 },
    clusterReplicationSync: {
      peers: [{ peerId: 'node-b', baseUrl: nodeB.base, mode: 'both' }],
      intervalMs: null,
      now: () => BASE_MS,
    },
  });
  try {
    const missing = await fetch(`${disabled.base}/cluster/replication/metrics`);
    assert.equal(missing.status, 404);

    const write = await fetch(`${nodeB.base}/cluster/replication/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'bucket', key: 'obj', sha256: H2, size: 20, deleted: false }),
    });
    assert.equal(write.status, 201);

    const beforeTick = await fetch(`${nodeA.base}/cluster/replication/metrics`);
    assert.equal(beforeTick.status, 200);
    const beforeBody = (await beforeTick.json()) as {
      results: {
        replication: { records: number; revision: number; epoch: string };
        sync: { peers: Array<{ pullCursor: number | null }> } | null;
        directory: { configured: number; refreshedAt: number | null } | null;
      };
    };
    assert.equal(beforeBody.results.replication.records, 0);
    assert.equal(beforeBody.results.replication.revision, 0);
    assert.match(beforeBody.results.replication.epoch, UUID_PATTERN);
    assert.equal(beforeBody.results.sync?.peers[0]!.pullCursor, null);
    assert.equal(beforeBody.results.directory?.configured, 1);
    assert.equal(beforeBody.results.directory?.refreshedAt, null);

    const tick = await fetch(`${nodeA.base}/cluster/replication/sync/tick`, { method: 'POST' });
    assert.equal(tick.status, 200);
    const refresh = await fetch(`${nodeA.base}/cluster/replication/peers/refresh`, {
      method: 'POST',
    });
    assert.equal(refresh.status, 200);

    const after = await fetch(`${nodeA.base}/cluster/replication/metrics`);
    assert.equal(after.status, 200);
    const afterBody = (await after.json()) as {
      results: {
        replication: { records: number; revision: number };
        sync: { peers: Array<{ pullCursor: number | null }> } | null;
        directory: { configured: number; failedSources: number; refreshedAt: number | null } | null;
      };
    };
    assert.equal(afterBody.results.replication.records, 1);
    assert.equal(afterBody.results.replication.revision, 1);
    assert.equal(afterBody.results.sync?.peers[0]!.pullCursor, 1);
    // The seed has replication but no peer directory configured, so its
    // directory probe answers 404 and the source is reported as failed.
    assert.equal(afterBody.results.directory?.failedSources, 1);
    assert.equal(afterBody.results.directory?.refreshedAt, BASE_MS);

    const prometheus = await fetch(`${nodeA.base}/cluster/replication/metrics?format=prometheus`);
    assert.equal(prometheus.status, 200);
    assert.equal(
      prometheus.headers.get('content-type'),
      'text/plain; version=0.0.4; charset=utf-8',
    );
    const text = await prometheus.text();
    assert.equal(text.includes('novadb_cluster_replication_records_retained 1'), true);
    assert.equal(text.includes('novadb_cluster_replication_revision 1'), true);
    assert.equal(
      text.includes('novadb_cluster_replication_sync_peer_pull_cursor{peer="node-b",mode="both"} 1'),
      true,
    );
    assert.equal(text.includes('novadb_cluster_replication_directory_failed_sources 1'), true);

    const badFormat = await fetch(`${nodeA.base}/cluster/replication/metrics?format=xml`);
    assert.equal(badFormat.status, 400);
    const badQuery = await fetch(`${nodeA.base}/cluster/replication/metrics?since=1`);
    assert.equal(badQuery.status, 400);
  } finally {
    await disabled.close();
    await nodeA.close();
    await nodeB.close();
    rmSync(root, { recursive: true, force: true });
  }
});
