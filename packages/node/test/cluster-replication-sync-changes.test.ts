import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { ClusterClock } from '../src/http/cluster-clock.ts';
import {
  CLUSTER_REPLICATION_FILE,
  ClusterReplicationLedger,
  type ClusterReplicationLedgerOptions,
  type ClusterReplicationOptions,
} from '../src/http/cluster-replication.ts';
import {
  CLUSTER_REPLICATION_SYNC_FILE,
  ClusterReplicationSync,
  MAX_CLUSTER_REPLICATION_SYNC_PULL_PAGES,
  parseClusterReplicationSyncOptions,
  type ClusterReplicationSyncOptions,
  type ClusterReplicationSyncStatus,
} from '../src/http/cluster-replication-sync.ts';

const BASE_MS = Date.parse('2026-12-31T00:00:00.000Z');
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);
const H4 = 'd'.repeat(64);
const EPOCH = '11111111-1111-4111-8111-111111111111';
const EPOCH_TWO = '22222222-2222-4222-8222-222222222222';
const EPOCH_THREE = '33333333-3333-4333-8333-333333333333';

function makeLedger(root: string | null, nodeId = 'node-a'): ClusterReplicationLedger {
  const clock = new ClusterClock({ nodeId, stateFile: null, now: (): number => BASE_MS });
  const options: ClusterReplicationLedgerOptions = {
    clock,
    stateFile: root === null ? null : join(root, CLUSTER_REPLICATION_FILE),
  };
  return new ClusterReplicationLedger(options);
}

function parseOptions(overrides: Record<string, unknown> = {}): NonNullable<
  ReturnType<typeof parseClusterReplicationSyncOptions>
> {
  const parsed = parseClusterReplicationSyncOptions({
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test' }],
    intervalMs: null,
    ...overrides,
  });
  assert.ok(parsed !== null);
  return parsed;
}

function makeSync(
  ledger: ClusterReplicationLedger,
  overrides: Record<string, unknown> = {},
): ClusterReplicationSync {
  return new ClusterReplicationSync({ ...parseOptions(overrides), ledger });
}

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

function remoteRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    target: 'bucket',
    key: 'obj',
    sha256: H2,
    size: 20,
    deleted: false,
    origin: 'node-b',
    stamp: `${BASE_MS}-1-node-b`,
    floor: `${BASE_MS}-0-node-b`,
    ...overrides,
  };
}

function changeRecord(
  overrides: Record<string, unknown> = {},
  revision = 1,
): Record<string, unknown> {
  return { ...remoteRecord(), revision, ...overrides };
}

function changesBody(
  records: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const cursor = (overrides['cursor'] as number | undefined) ?? 1;
  return {
    results: {
      nodeId: 'node-b',
      epoch: EPOCH,
      since: 0,
      cursor,
      nextSince: cursor,
      hasMore: false,
      total: records.length,
      records,
      ...overrides,
    },
  };
}

function expiredEnvelope(
  context: Record<string, unknown>,
  status = 410,
): Response {
  return jsonResponse(
    {
      type: 'urn:novadb:error:E_CLUSTER_REPLICATION_CURSOR_EXPIRED',
      title: 'Cluster replication change cursor has expired',
      status,
      code: 'E_CLUSTER_REPLICATION_CURSOR_EXPIRED',
      detail: 'query since predates the oldest retained revision',
      retryable: false,
      context,
    },
    status,
  );
}

function exportEnvelope(records: readonly Record<string, unknown>[], nodeId = 'node-b'): Response {
  return jsonResponse({ status: 200, results: { nodeId, records } });
}

function mergeEnvelope(applied: number, conflicts: readonly string[] = []): Response {
  return jsonResponse({
    status: 200,
    results: {
      peerId: 'node-a',
      accepted: 1,
      applied,
      unchanged: 1 - applied,
      conflicts,
      records: applied,
      totalConflicts: conflicts.length,
    },
  });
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

interface NodeHandle {
  readonly base: string;
  readonly dataDir: string;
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
    dataDir,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

test('cluster replication sync pulls incrementally, persists cursors and resumes after restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-incremental-'));
  const fixedNow = (): number => BASE_MS;
  let nodeB = await startNode(join(root, 'b'), {
    nodeId: 'node-b',
    now: fixedNow,
    clusterReplication: { capacity: 16, conflictCapacity: 4, now: () => BASE_MS + 1 },
  });
  const nodeA = await startNode(join(root, 'a'), {
    nodeId: 'node-a',
    now: fixedNow,
    clusterReplication: { capacity: 16, conflictCapacity: 4, now: () => BASE_MS + 1 },
    clusterReplicationSync: {
      peers: [{ peerId: 'node-b', baseUrl: nodeB.base, mode: 'pull' }],
      intervalMs: null,
      now: fixedNow,
    },
  });
  try {
    for (const [key, sha, size] of [
      ['k0', H1, 1],
      ['k1', H2, 2],
      ['k2', H3, 3],
    ] as const) {
      assert.equal(
        (
          await call(nodeB.base, 'POST', '/cluster/replication/records', {
            target: 'bucket',
            key,
            sha256: sha,
            size,
          })
        ).status,
        201,
      );
    }
    const first = resultsOf(await call(nodeA.base, 'POST', '/cluster/replication/sync/tick'));
    const firstPull = (first['peers'] as Record<string, unknown>[])[0]!['pull'] as Record<
      string,
      unknown
    >;
    assert.equal(firstPull['ok'], true);
    assert.equal(firstPull['records'], 3);
    assert.equal(firstPull['applied'], 3);
    let status = resultsOf(await call(nodeA.base, 'GET', '/cluster/replication/sync')) as unknown as ClusterReplicationSyncStatus;
    assert.equal(status.peers[0]!.pullCursor, 3);
    const persisted = JSON.parse(
      readFileSync(join(nodeA.dataDir, CLUSTER_REPLICATION_SYNC_FILE), 'utf8'),
    ) as { peers: Record<string, Record<string, unknown>> };
    assert.equal(persisted.peers['node-b']!['pullCursor'], 3);
    assert.match(String(persisted.peers['node-b']!['pullEpoch']), /^[0-9a-f-]{36}$/);

    // A single remote change transfers only the changed record.
    assert.equal(
      (
        await call(nodeB.base, 'POST', '/cluster/replication/records', {
          target: 'bucket',
          key: 'k1',
          sha256: H4,
          size: 4,
        })
      ).status,
      201,
    );
    const second = resultsOf(await call(nodeA.base, 'POST', '/cluster/replication/sync/tick'));
    const secondPull = (second['peers'] as Record<string, unknown>[])[0]!['pull'] as Record<
      string,
      unknown
    >;
    assert.equal(secondPull['ok'], true);
    assert.equal(secondPull['records'], 1);
    assert.equal(secondPull['applied'], 1);
    const recordsA = resultsOf(await call(nodeA.base, 'GET', '/cluster/replication/records'));
    const updated = (recordsA['records'] as Record<string, unknown>[]).find(
      (entry) => entry['key'] === 'k1',
    );
    assert.equal(updated?.['sha256'], H4);
    assert.equal(recordsA['total'], 3);

    // The cursor survives a restart of the pulling node.
    await nodeA.close();
    const restartedA = await startNode(join(root, 'a'), {
      nodeId: 'node-a',
      now: fixedNow,
      clusterReplication: { capacity: 16, conflictCapacity: 4, now: () => BASE_MS + 1 },
      clusterReplicationSync: {
        peers: [{ peerId: 'node-b', baseUrl: nodeB.base, mode: 'pull' }],
        intervalMs: null,
        now: fixedNow,
      },
    });
    try {
      status = resultsOf(
        await call(restartedA.base, 'GET', '/cluster/replication/sync'),
      ) as unknown as ClusterReplicationSyncStatus;
      assert.equal(status.peers[0]!.pullCursor, 4);
      assert.equal(
        (
          await call(nodeB.base, 'POST', '/cluster/replication/records', {
            target: 'bucket',
            key: 'k2',
            sha256: H4,
            size: 5,
          })
        ).status,
        201,
      );
      const third = resultsOf(
        await call(restartedA.base, 'POST', '/cluster/replication/sync/tick'),
      );
      const thirdPull = (third['peers'] as Record<string, unknown>[])[0]!['pull'] as Record<
        string,
        unknown
      >;
      assert.equal(thirdPull['ok'], true);
      assert.equal(thirdPull['records'], 1);
      assert.equal(thirdPull['applied'], 1);
      status = resultsOf(
        await call(restartedA.base, 'GET', '/cluster/replication/sync'),
      ) as unknown as ClusterReplicationSyncStatus;
      assert.equal(status.peers[0]!.pullCursor, 5);
    } finally {
      await restartedA.close();
    }
    await nodeB.close();
  } finally {
    await nodeA.close();
    await nodeB.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication sync re-pulls from zero when the peer ledger epoch changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-epoch-'));
  const fixedNow = (): number => BASE_MS;
  let nodeB = await startNode(join(root, 'b'), {
    nodeId: 'node-b',
    now: fixedNow,
    clusterReplication: { capacity: 16, conflictCapacity: 4, now: () => BASE_MS + 2 },
  });
  const nodeA = await startNode(join(root, 'a'), {
    nodeId: 'node-a',
    now: fixedNow,
    clusterReplication: { capacity: 16, conflictCapacity: 4, now: () => BASE_MS + 2 },
    clusterReplicationSync: {
      peers: [{ peerId: 'node-b', baseUrl: nodeB.base, mode: 'pull' }],
      intervalMs: null,
      now: fixedNow,
    },
  });
  try {
    for (const [key, sha] of [
      ['k1', H1],
      ['k2', H2],
    ] as const) {
      await call(nodeB.base, 'POST', '/cluster/replication/records', {
        target: 'bucket',
        key,
        sha256: sha,
        size: 1,
      });
    }
    await call(nodeA.base, 'POST', '/cluster/replication/sync/tick');
    let status = resultsOf(await call(nodeA.base, 'GET', '/cluster/replication/sync')) as unknown as ClusterReplicationSyncStatus;
    assert.equal(status.peers[0]!.pullCursor, 2);

    // Wipe the remote ledger document and restart it as a fresh epoch.
    await nodeB.close();
    rmSync(join(root, 'b', CLUSTER_REPLICATION_FILE), { force: true });
    nodeB = await startNode(join(root, 'b'), {
      nodeId: 'node-b',
      now: fixedNow,
      clusterReplication: { capacity: 16, conflictCapacity: 4, now: () => BASE_MS + 2 },
    });
    for (const [key, sha] of [
      ['m1', H1],
      ['m2', H2],
      ['m3', H3],
      ['m4', H4],
    ] as const) {
      await call(nodeB.base, 'POST', '/cluster/replication/records', {
        target: 'bucket',
        key,
        sha256: sha,
        size: 2,
      });
    }
    // The fresh epoch has cursor 4 (> the client cursor 2), so only the epoch
    // mismatch reveals that m1 and m2 were never delivered. Restarting the
    // pulling node against the new peer origin keeps the persisted cursor.
    await nodeA.close();
    const restartedA = await startNode(join(root, 'a'), {
      nodeId: 'node-a',
      now: fixedNow,
      clusterReplication: { capacity: 16, conflictCapacity: 4, now: () => BASE_MS + 2 },
      clusterReplicationSync: {
        peers: [{ peerId: 'node-b', baseUrl: nodeB.base, mode: 'pull' }],
        intervalMs: null,
        now: fixedNow,
      },
    });
    try {
      status = resultsOf(
        await call(restartedA.base, 'GET', '/cluster/replication/sync'),
      ) as unknown as ClusterReplicationSyncStatus;
      assert.equal(status.peers[0]!.pullCursor, 2);
      const tick = resultsOf(
        await call(restartedA.base, 'POST', '/cluster/replication/sync/tick'),
      );
      const pull = (tick['peers'] as Record<string, unknown>[])[0]!['pull'] as Record<
        string,
        unknown
      >;
      assert.equal(pull['ok'], true, JSON.stringify(pull));
      assert.equal(pull['applied'], 4);
      assert.equal(pull['records'], 4);
      const recordsA = resultsOf(await call(restartedA.base, 'GET', '/cluster/replication/records'));
      const keys = (recordsA['records'] as Record<string, unknown>[])
        .map((entry) => entry['key'])
        .sort();
      assert.deepEqual(keys, ['k1', 'k2', 'm1', 'm2', 'm3', 'm4']);
      status = resultsOf(
        await call(restartedA.base, 'GET', '/cluster/replication/sync'),
      ) as unknown as ClusterReplicationSyncStatus;
      assert.equal(status.peers[0]!.pullCursor, 4);
    } finally {
      await restartedA.close();
    }
  } finally {
    await nodeA.close();
    await nodeB.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication sync restarts a rejected cursor once and fails on repeated rejection', async () => {
  let mode: 'accept' | 'always400' = 'accept';
  const sinceCalls: number[] = [];
  const ledger = makeLedger(null, 'node-a');
  const sync = makeSync(ledger, {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) => {
      const parsed = new URL(url);
      const since = Number(parsed.searchParams.get('since'));
      sinceCalls.push(since);
      if (mode === 'always400' && since > 0) {
        return new Response('stale cursor', { status: 400 });
      }
      if (mode === 'always400') {
        return new Response('stale cursor', { status: 400 });
      }
      return jsonResponse(
        changesBody(since === 0 ? [changeRecord({}, 1)] : [], {
          since,
          cursor: 1,
          nextSince: 1,
          total: since === 0 ? 1 : 0,
        }),
      );
    }),
  });
  try {
    const first = await sync.syncOnce();
    assert.equal(first.peers[0]!.ok, true);
    assert.equal(first.peers[0]!.pull?.applied, 1);
    assert.deepEqual(sinceCalls, [0]);

    // A 400 on the stored cursor resets the pull to zero and succeeds once.
    mode = 'always400';
    // Allow exactly one zero retry to succeed: emulate a peer that only
    // rejects the stale cursor.
    let allowZero = true;
    const retrying = makeSync(makeLedger(null, 'node-a'), {
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
      fetch: scriptedFetch((url) => {
        const since = Number(new URL(url).searchParams.get('since'));
        sinceCalls.push(since);
        if (since > 0) return new Response('stale cursor', { status: 400 });
        if (!allowZero) return new Response('down', { status: 400 });
        allowZero = false;
        return jsonResponse(
          changesBody([changeRecord({}, 1)], {
            since: 0,
            cursor: 1,
            nextSince: 1,
            total: 1,
          }),
        );
      }),
    });
    try {
      const recovered = await retrying.syncOnce();
      assert.equal(recovered.peers[0]!.ok, true);
      assert.equal(recovered.peers[0]!.pull?.applied, 1);
      // A repeated 400 after the single reset fails the pull.
      const failed = await retrying.syncOnce();
      assert.equal(failed.peers[0]!.ok, false);
      assert.match(failed.peers[0]!.error ?? '', /HTTP 400/);
      assert.equal(retrying.status().peers[0]!.pullCursor, 1);
    } finally {
      retrying.dispose();
    }

    const alwaysFailing = makeSync(makeLedger(null, 'node-a'), {
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
      fetch: scriptedFetch(() => new Response('down', { status: 400 })),
    });
    try {
      const failed = await alwaysFailing.syncOnce();
      assert.equal(failed.peers[0]!.ok, false);
      assert.match(failed.peers[0]!.error ?? '', /HTTP 400/);
    } finally {
      alwaysFailing.dispose();
    }
  } finally {
    sync.dispose();
  }
});

test('cluster replication sync falls back to full export for peers without a change feed', async () => {
  const paths: string[] = [];
  const ledger = makeLedger(null, 'node-a');
  const sync = makeSync(ledger, {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) => {
      const parsed = new URL(url);
      paths.push(parsed.pathname);
      if (parsed.pathname.endsWith('/changes')) {
        return new Response('not found', { status: 404 });
      }
      if (parsed.pathname.endsWith('/export')) return exportEnvelope([remoteRecord()]);
      return mergeEnvelope(1);
    }),
  });
  try {
    const first = await sync.syncOnce();
    assert.equal(first.peers[0]!.ok, true);
    assert.equal(first.peers[0]!.pull?.applied, 1);
    assert.equal(first.peers[0]!.pull?.records, 1);
    const second = await sync.syncOnce();
    assert.equal(second.peers[0]!.ok, true);
    assert.equal(second.peers[0]!.pull?.applied, 0);
    assert.equal(second.peers[0]!.pull?.records, 1);
    assert.equal(paths.filter((path) => path.endsWith('/changes')).length, 1);
    assert.equal(paths.filter((path) => path.endsWith('/export')).length, 2);
    assert.equal(sync.status().peers[0]!.pullCursor, null);
  } finally {
    sync.dispose();
  }

  // A 404 after a first page is a failure rather than a silent full fallback.
  let calls = 0;
  const midPage = makeSync(makeLedger(null, 'node-a'), {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch(() => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(
          changesBody([changeRecord({}, 1)], {
            hasMore: true,
            cursor: 1,
            nextSince: 1,
          }),
        );
      }
      return new Response('not found', { status: 404 });
    }),
  });
  try {
    const round = await midPage.syncOnce();
    assert.equal(round.peers[0]!.ok, false);
    assert.match(round.peers[0]!.error ?? '', /HTTP 404/);
    assert.equal(round.peers[0]!.pull?.applied, 1);
  } finally {
    midPage.dispose();
  }

  // A failing legacy export endpoint is reported instead of silently passing.
  const brokenExport = makeSync(makeLedger(null, 'node-a'), {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) => {
      if (url.includes('/changes')) return new Response('not found', { status: 404 });
      return new Response('down', { status: 503 });
    }),
  });
  try {
    const round = await brokenExport.syncOnce();
    assert.equal(round.peers[0]!.ok, false);
    assert.match(round.peers[0]!.error ?? '', /HTTP 503/);
    assert.equal(round.peers[0]!.pull?.applied, 0);
  } finally {
    brokenExport.dispose();
  }
});

test('cluster replication sync rejects malformed change responses and contract violations', async () => {
  const invalidCases: { name: string; body: unknown; pattern: RegExp }[] = [
    { name: 'non-object', body: null, pattern: /changes response is invalid/ },
    { name: 'missing results', body: { status: 200 }, pattern: /changes response is invalid/ },
    {
      name: 'invalid node id',
      body: { results: { ...changesBody([])['results'] as object, nodeId: 'bad node' } },
      pattern: /changes response is invalid/,
    },
    {
      name: 'node mismatch',
      body: { results: { ...changesBody([])['results'] as object, nodeId: 'node-c' } },
      pattern: /remote node id node-c does not match peer node-b/,
    },
    {
      name: 'invalid epoch',
      body: { results: { ...changesBody([])['results'] as object, epoch: 'not-a-uuid' } },
      pattern: /changes response is invalid/,
    },
    {
      name: 'since mismatch',
      body: { results: { ...changesBody([])['results'] as object, since: 5 } },
      pattern: /changes response is invalid/,
    },
    {
      name: 'invalid cursor',
      body: { results: { ...changesBody([])['results'] as object, cursor: -1 } },
      pattern: /changes response is invalid/,
    },
    {
      name: 'invalid nextSince',
      body: { results: { ...changesBody([])['results'] as object, nextSince: '1' } },
      pattern: /changes response is invalid/,
    },
    {
      name: 'hasMore not boolean',
      body: { results: { ...changesBody([])['results'] as object, hasMore: 'yes' } },
      pattern: /changes response is invalid/,
    },
    {
      name: 'invalid total',
      body: { results: { ...changesBody([])['results'] as object, total: -3 } },
      pattern: /changes response is invalid/,
    },
    {
      name: 'records not array',
      body: { results: { ...changesBody([])['results'] as object, records: {} } },
      pattern: /changes response is invalid/,
    },
    {
      name: 'too many records',
      body: {
        results: changesBody(Array.from({ length: 501 }, () => changeRecord()))['results'],
      },
      pattern: /changes response is invalid/,
    },
    {
      name: 'nextSince beyond cursor',
      body: {
        results: changesBody([changeRecord()], { cursor: 1, nextSince: 2 })['results'],
      },
      pattern: /changes response is invalid/,
    },
    {
      name: 'record revision beyond cursor',
      body: { results: changesBody([changeRecord({}, 2)], { cursor: 1 })['results'] },
      pattern: /changes response is invalid/,
    },
    {
      name: 'invalid record revision',
      body: {
        results: changesBody([changeRecord({}, 0)], { cursor: 1, nextSince: 1 })['results'],
      },
      pattern: /revision must be a positive safe integer/,
    },
    {
      name: 'invalid record field',
      body: {
        results: changesBody([changeRecord({ sha256: 'not-a-digest' }, 1)], { cursor: 1 })['results'],
      },
      pattern: /sha256/,
    },
    {
      name: 'hasMore without records',
      body: {
        results: changesBody([], { cursor: 1, nextSince: 1, hasMore: true })['results'],
      },
      pattern: /changes response is invalid/,
    },
    {
      name: 'hasMore without progress',
      body: {
        results: changesBody([changeRecord({}, 1)], {
          cursor: 1,
          nextSince: 0,
          hasMore: true,
        })['results'],
      },
      pattern: /changes response is invalid/,
    },
    {
      name: 'hasMore nextSince mismatch',
      body: {
        results: changesBody([changeRecord({}, 1)], {
          cursor: 2,
          nextSince: 2,
          hasMore: true,
        })['results'],
      },
      pattern: /changes response is invalid/,
    },
    {
      name: 'final page cursor mismatch',
      body: {
        results: changesBody([changeRecord({}, 1)], {
          cursor: 2,
          nextSince: 1,
          hasMore: false,
        })['results'],
      },
      pattern: /changes response is invalid/,
    },
  ];
  for (const invalid of invalidCases) {
    const sync = makeSync(makeLedger(null, 'node-a'), {
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
      fetch: scriptedFetch(() => jsonResponse(invalid.body)),
    });
    try {
      const round = await sync.syncOnce();
      assert.equal(round.peers[0]!.ok, false, invalid.name);
      assert.match(round.peers[0]!.error ?? '', invalid.pattern, invalid.name);
    } finally {
      sync.dispose();
    }
  }

  // Cursor regressions and stale records are rejected on follow-up pages.
  const primedCases: {
    name: string;
    build: (since: number) => unknown;
    pattern: RegExp;
  }[] = [
    {
      name: 'nextSince below since',
      build: (since) => ({
        results: changesBody([], { since, cursor: since + 1, nextSince: 0 })['results'],
      }),
      pattern: /changes response is invalid/,
    },
    {
      name: 'record revision not above since',
      build: (since) => ({
        results: changesBody([changeRecord({}, since)], {
          since,
          cursor: since + 1,
          nextSince: since + 1,
        })['results'],
      }),
      pattern: /changes response is invalid/,
    },
  ];
  for (const entry of primedCases) {
    let callCount = 0;
    const sync = makeSync(makeLedger(null, 'node-a'), {
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
      fetch: scriptedFetch((url) => {
        const since = Number(new URL(url).searchParams.get('since'));
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse(
            changesBody([changeRecord({}, 1)], {
              since: 0,
              cursor: 1,
              nextSince: 1,
            }),
          );
        }
        return jsonResponse(entry.build(since));
      }),
    });
    try {
      assert.equal((await sync.syncOnce()).peers[0]!.ok, true);
      const round = await sync.syncOnce();
      assert.equal(round.peers[0]!.ok, false, entry.name);
      assert.match(round.peers[0]!.error ?? '', entry.pattern, entry.name);
    } finally {
      sync.dispose();
    }
  }

  // Repeated epoch churn after a restart is rejected.
  let epochCalls = 0;
  const epochSync = makeSync(makeLedger(null, 'node-a'), {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) => {
      const since = Number(new URL(url).searchParams.get('since'));
      epochCalls += 1;
      if (epochCalls === 1) {
        return jsonResponse(
          changesBody([changeRecord({}, 1)], {
            epoch: EPOCH,
            since: 0,
            cursor: 1,
            nextSince: 1,
            hasMore: true,
          }),
        );
      }
      if (epochCalls === 2) {
        return jsonResponse(
          changesBody([changeRecord({}, 2)], {
            epoch: EPOCH_TWO,
            since,
            cursor: 2,
            nextSince: 2,
            hasMore: false,
          }),
        );
      }
      if (epochCalls === 3) {
        return jsonResponse(
          changesBody([changeRecord({}, 1)], {
            epoch: EPOCH_TWO,
            since: 0,
            cursor: 1,
            nextSince: 1,
            hasMore: true,
          }),
        );
      }
      return jsonResponse(
        changesBody([changeRecord({}, 2)], {
          epoch: EPOCH_THREE,
          since,
          cursor: 2,
          nextSince: 2,
          hasMore: false,
        }),
      );
    }),
  });
  try {
    const round = await epochSync.syncOnce();
    assert.equal(round.peers[0]!.ok, false);
    assert.match(round.peers[0]!.error ?? '', /epoch changed repeatedly/);
  } finally {
    epochSync.dispose();
  }

  // Endless progress exhausts the bounded page budget.
  const endless = makeSync(makeLedger(null, 'node-a'), {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) => {
      const since = Number(new URL(url).searchParams.get('since'));
      const revision = since + 1;
      return jsonResponse(
        changesBody([changeRecord({}, revision)], {
          since,
          cursor: revision,
          nextSince: revision,
          hasMore: true,
          total: 1,
        }),
      );
    }),
  });
  try {
    const round = await endless.syncOnce();
    assert.equal(round.peers[0]!.ok, false);
    assert.match(round.peers[0]!.error ?? '', /page limit/);
    assert.equal(endless.status().peers[0]!.pullCursor, MAX_CLUSTER_REPLICATION_SYNC_PULL_PAGES);
  } finally {
    endless.dispose();
  }
});

test('cluster replication sync validates persisted pull cursors and epochs', () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-cursor-state-'));
  try {
    const cases: { name: string; peer: Record<string, unknown>; expected: number | null }[] = [
      { name: 'valid pair', peer: { pullCursor: 3, pullEpoch: EPOCH }, expected: 3 },
      { name: 'both null', peer: { pullCursor: null, pullEpoch: null }, expected: null },
      { name: 'missing fields', peer: {}, expected: null },
      { name: 'cursor without epoch', peer: { pullCursor: 3, pullEpoch: null }, expected: null },
      { name: 'epoch without cursor', peer: { pullCursor: null, pullEpoch: EPOCH }, expected: null },
      { name: 'invalid cursor', peer: { pullCursor: -1, pullEpoch: EPOCH }, expected: null },
      { name: 'invalid epoch text', peer: { pullCursor: 3, pullEpoch: 'bad' }, expected: null },
      { name: 'invalid epoch type', peer: { pullCursor: 3, pullEpoch: 7 }, expected: null },
    ];
    for (const [index, entry] of cases.entries()) {
      const file = join(root, `state-${index}.json`);
      writeFileSync(
        file,
        JSON.stringify({
          schema: 1,
          nodeId: 'node-a',
          peers: { 'node-b': entry.peer },
        }),
      );
      const sync = makeSync(makeLedger(null, 'node-a'), {
        stateFile: file,
        fetch: scriptedFetch(() => jsonResponse({})),
      });
      try {
        assert.equal(sync.status().peers[0]!.pullCursor, entry.expected, entry.name);
        assert.equal(sync.status().peers[0]!.pullResets, 0, entry.name);
      } finally {
        sync.dispose();
      }
    }

    const resetsFile = join(root, 'state-resets.json');
    writeFileSync(
      resetsFile,
      JSON.stringify({
        schema: 1,
        nodeId: 'node-a',
        peers: { 'node-b': { pullResets: 2 } },
      }),
    );
    const resetsSync = makeSync(makeLedger(null, 'node-a'), {
      stateFile: resetsFile,
      fetch: scriptedFetch(() => jsonResponse({})),
    });
    try {
      assert.equal(resetsSync.status().peers[0]!.pullResets, 2);
    } finally {
      resetsSync.dispose();
    }
    const invalidResetsFile = join(root, 'state-resets-invalid.json');
    writeFileSync(
      invalidResetsFile,
      JSON.stringify({
        schema: 1,
        nodeId: 'node-a',
        peers: { 'node-b': { pullResets: -1 } },
      }),
    );
    const invalidResetsSync = makeSync(makeLedger(null, 'node-a'), {
      stateFile: invalidResetsFile,
      fetch: scriptedFetch(() => jsonResponse({})),
    });
    try {
      assert.equal(invalidResetsSync.status().peers[0]!.pullResets, 0);
    } finally {
      invalidResetsSync.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication sync reconciles expired cursors from the full export and counts resets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-expired-'));
  const stateFile = join(root, CLUSTER_REPLICATION_SYNC_FILE);
  const requests: string[] = [];
  const ledger = makeLedger(null, 'node-a');
  const sync = makeSync(ledger, {
    stateFile,
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) => {
      const parsed = new URL(url);
      requests.push(`${parsed.pathname}${parsed.search}`);
      if (parsed.pathname === '/cluster/replication/changes') {
        const since = Number(parsed.searchParams.get('since'));
        if (since === 0) return expiredEnvelope({ retainedFrom: 3, cursor: 5, epoch: EPOCH_TWO });
        assert.equal(since, 5);
        return jsonResponse(
          changesBody([], {
            epoch: EPOCH_TWO,
            since: 5,
            cursor: 5,
            nextSince: 5,
            total: 0,
          }),
        );
      }
      if (parsed.pathname === '/cluster/replication/export') {
        return exportEnvelope([
          remoteRecord({ key: 'e1', sha256: H3 }),
          remoteRecord({ key: 'e2', sha256: H4 }),
        ]);
      }
      return jsonResponse({}, 404);
    }),
  });
  try {
    const round = await sync.syncOnce();
    const peer = round.peers[0]!;
    assert.equal(peer.ok, true, JSON.stringify(peer));
    assert.equal(peer.pull?.applied, 2);
    assert.equal(peer.pull?.records, 2);
    assert.deepEqual(requests, [
      '/cluster/replication/changes?since=0&limit=500',
      '/cluster/replication/export',
      '/cluster/replication/changes?since=5&limit=500',
    ]);
    const status = sync.status();
    assert.equal(status.peers[0]!.pullCursor, 5);
    assert.equal(status.peers[0]!.pullResets, 1);
    assert.deepEqual(
      ledger.export().records.map((record) => record.key).sort(),
      ['e1', 'e2'],
    );
    const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      peers: Record<string, Record<string, unknown>>;
    };
    assert.equal(persisted.peers['node-b']!['pullCursor'], 5);
    assert.equal(persisted.peers['node-b']!['pullEpoch'], EPOCH_TWO);
    assert.equal(persisted.peers['node-b']!['pullResets'], 1);

    // The reset counter survives a restart of the synchronizer.
    const restarted = makeSync(makeLedger(null, 'node-a'), {
      stateFile,
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
      fetch: scriptedFetch(() => jsonResponse({})),
    });
    try {
      assert.equal(restarted.status().peers[0]!.pullResets, 1);
      assert.equal(restarted.status().peers[0]!.pullCursor, 5);
    } finally {
      restarted.dispose();
    }
  } finally {
    sync.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication sync fails expired cursors with missing hints, repeats or broken exports', async () => {
  const twoRecords = (): Response =>
    exportEnvelope([
      remoteRecord({ key: 'e1', sha256: H3 }),
      remoteRecord({ key: 'e2', sha256: H4 }),
    ]);

  // A 410 without a parseable resumable cursor reconciles the export, then fails.
  for (const [name, expired] of [
    ['plain text', new Response('cursor expired', { status: 410 })],
    [
      'malformed context',
      jsonResponse({ status: 410, context: { cursor: '5', epoch: EPOCH } }, 410),
    ],
    [
      'malformed epoch',
      jsonResponse({ status: 410, context: { cursor: 5, epoch: 'bad' } }, 410),
    ],
    ['non-object document', jsonResponse([], 410)],
    ['non-object context', jsonResponse({ status: 410, context: 'expired' }, 410)],
    ['missing context', jsonResponse({ status: 410 }, 410)],
  ] as const) {
    const ledger = makeLedger(null, 'node-a');
    const sync = makeSync(ledger, {
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
      fetch: scriptedFetch((url) => {
        if (url.includes('/cluster/replication/changes')) return expired.clone();
        if (url.includes('/cluster/replication/export')) return twoRecords();
        return jsonResponse({}, 404);
      }),
    });
    try {
      const round = await sync.syncOnce();
      const peer = round.peers[0]!;
      assert.equal(peer.ok, false, name);
      assert.match(
        peer.error ?? '',
        /remote cluster replication expired cursor response is missing a resumable cursor/,
        name,
      );
      assert.equal(peer.pull?.applied, 2, name);
      assert.equal(sync.status().peers[0]!.pullResets, 0, name);
      assert.equal(sync.status().peers[0]!.pullCursor, null, name);
    } finally {
      sync.dispose();
    }
  }

  // A repeated 410 after the single recovery fails the pull.
  const repeatedLedger = makeLedger(null, 'node-a');
  const repeated = makeSync(repeatedLedger, {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) => {
      if (url.includes('/cluster/replication/changes')) {
        return expiredEnvelope({ retainedFrom: 1, cursor: 2, epoch: EPOCH });
      }
      if (url.includes('/cluster/replication/export')) return twoRecords();
      return jsonResponse({}, 404);
    }),
  });
  try {
    const round = await repeated.syncOnce();
    const peer = round.peers[0]!;
    assert.equal(peer.ok, false);
    assert.match(peer.error ?? '', /HTTP 410/);
    assert.equal(repeated.status().peers[0]!.pullResets, 1);
    assert.equal(repeated.status().peers[0]!.pullCursor, 2);
  } finally {
    repeated.dispose();
  }

  // A failed export reconciliation keeps the cursor and the reset counter unchanged.
  const failedExportLedger = makeLedger(null, 'node-a');
  const failedExport = makeSync(failedExportLedger, {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) => {
      if (url.includes('/cluster/replication/changes')) {
        return expiredEnvelope({ retainedFrom: 1, cursor: 2, epoch: EPOCH });
      }
      return new Response('down', { status: 503 });
    }),
  });
  try {
    const round = await failedExport.syncOnce();
    const peer = round.peers[0]!;
    assert.equal(peer.ok, false);
    assert.match(peer.error ?? '', /HTTP 503/);
    assert.equal(peer.pull?.applied, 0);
    assert.equal(failedExport.status().peers[0]!.pullResets, 0);
    assert.equal(failedExport.status().peers[0]!.pullCursor, null);
  } finally {
    failedExport.dispose();
  }
});

test('cluster replication sync reconciles when the peer evicted the pull cursor window', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-window-'));
  const fixedNow = (): number => BASE_MS;
  const nodeB = await startNode(join(root, 'b'), {
    nodeId: 'node-b',
    now: fixedNow,
    clusterReplication: { capacity: 2, conflictCapacity: 4, now: () => BASE_MS + 3 },
  });
  const nodeA = await startNode(join(root, 'a'), {
    nodeId: 'node-a',
    now: fixedNow,
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: () => BASE_MS + 3 },
    clusterReplicationSync: {
      peers: [{ peerId: 'node-b', baseUrl: nodeB.base, mode: 'pull' }],
      intervalMs: null,
      now: fixedNow,
    },
  });
  try {
    for (const [key, sha] of [
      ['k1', H1],
      ['k2', H2],
    ] as const) {
      assert.equal(
        (
          await call(nodeB.base, 'POST', '/cluster/replication/records', {
            target: 'bucket',
            key,
            sha256: sha,
            size: 1,
          })
        ).status,
        201,
      );
    }
    const first = resultsOf(await call(nodeA.base, 'POST', '/cluster/replication/sync/tick'));
    const firstPull = (first['peers'] as Record<string, unknown>[])[0]!['pull'] as Record<
      string,
      unknown
    >;
    assert.equal(firstPull['ok'], true);
    assert.equal(firstPull['applied'], 2);
    let status = resultsOf(
      await call(nodeA.base, 'GET', '/cluster/replication/sync'),
    ) as unknown as ClusterReplicationSyncStatus;
    assert.equal(status.peers[0]!.pullCursor, 2);
    assert.equal(status.peers[0]!.pullResets, 0);

    // Three more writes on the capacity-two peer reach revision 5 and evict
    // revisions 1..3, so the cursor 2 is older than the retained floor 3.
    for (const [key, sha] of [
      ['k3', H3],
      ['k4', H4],
      ['k5', H1],
    ] as const) {
      assert.equal(
        (
          await call(nodeB.base, 'POST', '/cluster/replication/records', {
            target: 'bucket',
            key,
            sha256: sha,
            size: 2,
          })
        ).status,
        201,
      );
    }
    const expired = await call(nodeB.base, 'GET', '/cluster/replication/changes?since=2');
    assert.equal(expired.status, 410);

    const reconciled = resultsOf(await call(nodeA.base, 'POST', '/cluster/replication/sync/tick'));
    const reconciledPull = (reconciled['peers'] as Record<string, unknown>[])[0]!['pull'] as Record<
      string,
      unknown
    >;
    assert.equal(reconciledPull['ok'], true, JSON.stringify(reconciledPull));
    assert.equal(reconciledPull['applied'], 2);
    assert.equal(reconciledPull['records'], 2);
    status = resultsOf(
      await call(nodeA.base, 'GET', '/cluster/replication/sync'),
    ) as unknown as ClusterReplicationSyncStatus;
    assert.equal(status.peers[0]!.pullCursor, 5);
    assert.equal(status.peers[0]!.pullResets, 1);
    const recordsA = resultsOf(await call(nodeA.base, 'GET', '/cluster/replication/records'));
    assert.deepEqual(
      (recordsA['records'] as Record<string, unknown>[])
        .map((entry) => entry['key'])
        .sort(),
      ['k1', 'k2', 'k4', 'k5'],
    );
    const persisted = JSON.parse(
      readFileSync(join(nodeA.dataDir, CLUSTER_REPLICATION_SYNC_FILE), 'utf8'),
    ) as { peers: Record<string, Record<string, unknown>> };
    assert.equal(persisted.peers['node-b']!['pullResets'], 1);

    // A follow-up round has nothing new to pull and keeps the reset counter.
    const quiet = resultsOf(await call(nodeA.base, 'POST', '/cluster/replication/sync/tick'));
    const quietPull = (quiet['peers'] as Record<string, unknown>[])[0]!['pull'] as Record<
      string,
      unknown
    >;
    assert.equal(quietPull['ok'], true);
    assert.equal(quietPull['records'], 0);
    status = resultsOf(
      await call(nodeA.base, 'GET', '/cluster/replication/sync'),
    ) as unknown as ClusterReplicationSyncStatus;
    assert.equal(status.peers[0]!.pullResets, 1);
  } finally {
    await nodeA.close();
    await nodeB.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication sync counts exchanged bytes and records exchange latency histograms', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-bytes-'));
  const stateFile = join(root, CLUSTER_REPLICATION_SYNC_FILE);
  const ledger = makeLedger(null, 'node-a');
  ledger.write({ target: 'bucket', key: 'local', sha256: H1, size: 5, deleted: false });
  let now = BASE_MS;
  const mergeBodies: string[] = [];
  let changesRequests = 0;
  const changesPayload = changesBody([changeRecord()], { cursor: 1, nextSince: 1, total: 1 });
  const changesText = JSON.stringify(changesPayload);
  const sync = makeSync(ledger, {
    stateFile,
    now: () => now,
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'both' }],
    fetch: scriptedFetch((url, init) => {
      now += 25;
      const parsed = new URL(url);
      if (parsed.pathname === '/cluster/replication/merge') {
        mergeBodies.push(String(init?.body ?? ''));
        return jsonResponse({ results: { applied: 1, conflicts: [] } });
      }
      if (parsed.pathname === '/cluster/replication/changes') {
        changesRequests += 1;
        return new Response(changesText, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return jsonResponse({}, 404);
    }),
  });
  try {
    const round = await sync.syncOnce();
    const peer = round.peers[0]!;
    assert.equal(peer.ok, true, JSON.stringify(peer));
    assert.equal(changesRequests, 1);
    const pushBytes = Buffer.byteLength(mergeBodies[0]!, 'utf8');
    const pullBytes = Buffer.byteLength(changesText, 'utf8');
    assert.equal(peer.push?.bytes, pushBytes);
    assert.equal(peer.pull?.bytes, pullBytes);
    const status = sync.status();
    assert.equal(status.peers[0]!.pushedBytes, pushBytes);
    assert.equal(status.peers[0]!.pulledBytes, pullBytes);
    const exchanges = sync.exchangeDurations();
    assert.equal(Object.isFrozen(exchanges), true);
    assert.equal(Object.isFrozen(exchanges[0]), true);
    assert.deepEqual(
      exchanges.map((entry) => ({
        peerId: entry.peerId,
        mode: entry.mode,
        direction: entry.direction,
        count: entry.count,
        sumSeconds: entry.sumSeconds,
        buckets: [...entry.buckets],
      })),
      [
        {
          peerId: 'node-b',
          mode: 'both',
          direction: 'pull',
          count: 1,
          sumSeconds: 0.025,
          buckets: [0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1],
        },
        {
          peerId: 'node-b',
          mode: 'both',
          direction: 'push',
          count: 1,
          sumSeconds: 0.025,
          buckets: [0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1],
        },
      ],
    );

    // The byte counters survive a restart while the latency histograms start empty.
    const restarted = makeSync(makeLedger(null, 'node-a'), {
      stateFile,
      now: () => BASE_MS,
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'both' }],
      fetch: scriptedFetch(() => jsonResponse({}, 500)),
    });
    try {
      assert.equal(restarted.status().peers[0]!.pushedBytes, pushBytes);
      assert.equal(restarted.status().peers[0]!.pulledBytes, pullBytes);
      assert.deepEqual(restarted.exchangeDurations(), []);
    } finally {
      restarted.dispose();
    }
  } finally {
    sync.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
