import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ClusterClock,
  type ClusterClockOptions,
} from '../src/http/cluster-clock.ts';
import {
  CLUSTER_REPLICATION_FILE,
  CLUSTER_REPLICATION_SCHEMA,
  ClusterReplicationLedger,
  MAX_CLUSTER_REPLICATION_MERGE_RECORDS,
  type ClusterReplicationOptions,
  type ClusterReplicationRecord,
} from '../src/http/cluster-replication.ts';
import {
  CLUSTER_REPLICATION_SYNC_DOWN_FAILURES,
  CLUSTER_REPLICATION_SYNC_FILE,
  CLUSTER_REPLICATION_SYNC_HEALTH_STATES,
  CLUSTER_REPLICATION_SYNC_MODES,
  CLUSTER_REPLICATION_SYNC_OPTION_KEYS,
  CLUSTER_REPLICATION_SYNC_PEER_OPTION_KEYS,
  CLUSTER_REPLICATION_SYNC_SCHEMA,
  CLUSTER_REPLICATION_SYNC_TICK_QUERY_KEYS,
  ClusterReplicationSync,
  DEFAULT_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS,
  DEFAULT_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS,
  DEFAULT_CLUSTER_REPLICATION_SYNC_INTERVAL_MS,
  DEFAULT_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS,
  MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS,
  MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS,
  MAX_CLUSTER_REPLICATION_SYNC_INTERVAL_MS,
  MAX_CLUSTER_REPLICATION_SYNC_PEERS,
  MAX_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS,
  MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS,
  MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS,
  MIN_CLUSTER_REPLICATION_SYNC_INTERVAL_MS,
  MIN_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS,
  parseClusterReplicationSyncOptions,
  parseClusterReplicationSyncTickQuery,
  type ClusterReplicationSyncOptions,
  type ClusterReplicationSyncStatus,
} from '../src/http/cluster-replication-sync.ts';

const BASE_MS = Date.parse('2026-12-31T00:00:00.000Z');
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);

function expectConfigError(fn: () => unknown, path: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.path, path, error.message);
    return true;
  });
}

function assertValidation(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_VALIDATION_FAILED');
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function makeLedger(
  nodeId: string,
  options: ClusterReplicationOptions = {},
): ClusterReplicationLedger {
  const clock = new ClusterClock({
    nodeId,
    stateFile: null,
    now: () => BASE_MS,
  });
  return new ClusterReplicationLedger({
    clock,
    stateFile: null,
    ...options,
  });
}

function basePeer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    peerId: 'node-b',
    baseUrl: 'http://127.0.0.1:9/',
    ...overrides,
  };
}

function parseOptions(
  overrides: Record<string, unknown> = {},
): NonNullable<ReturnType<typeof parseClusterReplicationSyncOptions>> {
  const parsed = parseClusterReplicationSyncOptions({
    peers: [basePeer()],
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
  return new ClusterReplicationSync({
    ...parseOptions(overrides),
    ledger,
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function exportEnvelope(
  records: readonly Record<string, unknown>[],
  nodeId = 'node-b',
): Response {
  return jsonResponse({ status: 200, results: { nodeId, records } });
}

function changesEnvelope(
  records: readonly Record<string, unknown>[],
  options: {
    readonly nodeId?: string;
    readonly epoch?: string;
    readonly revisionBase?: number;
  } = {},
): Response {
  const nodeId = options.nodeId ?? 'node-b';
  const epoch = options.epoch ?? '00000000-0000-4000-8000-000000000001';
  const base = options.revisionBase ?? 0;
  const changed = records.map((record, index) => ({ ...record, revision: base + index + 1 }));
  const cursor = base + changed.length;
  return jsonResponse({
    status: 200,
    results: {
      nodeId,
      epoch,
      since: 0,
      cursor,
      nextSince: cursor,
      hasMore: false,
      total: changed.length,
      records: changed,
    },
  });
}

function idleFetch(records: readonly Record<string, unknown>[] = []): typeof fetch {
  return scriptedFetch((url) => {
    if (url.includes('/cluster/replication/changes')) return changesEnvelope(records);
    if (url.endsWith('/export')) return exportEnvelope(records);
    return mergeEnvelope(0);
  });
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
    readonly clusterClock?: ClusterClockOptions;
    readonly clusterReplication?: ClusterReplicationOptions;
    readonly clusterReplicationSync?: ClusterReplicationSyncOptions;
  } = {},
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    ...(options.clusterClock === undefined ? {} : { clusterClock: options.clusterClock }),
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

test('cluster replication sync parsers enforce closed contracts and defaults', () => {
  assert.equal(CLUSTER_REPLICATION_SYNC_FILE, 'cluster-replication-sync.json');
  assert.equal(CLUSTER_REPLICATION_SYNC_SCHEMA, 1);
  assert.equal(CLUSTER_REPLICATION_SYNC_DOWN_FAILURES, 3);
  assert.deepEqual(CLUSTER_REPLICATION_SYNC_HEALTH_STATES, ['healthy', 'degraded', 'down']);
  assert.deepEqual(CLUSTER_REPLICATION_SYNC_MODES, ['pull', 'push', 'both']);
  assert.deepEqual(
    [...CLUSTER_REPLICATION_SYNC_OPTION_KEYS].sort(),
    ['backoffBaseMs', 'backoffMaxMs', 'fetch', 'intervalMs', 'now', 'peers', 'stateFile', 'timeoutMs'],
  );
  assert.deepEqual(
    [...CLUSTER_REPLICATION_SYNC_PEER_OPTION_KEYS].sort(),
    ['baseUrl', 'headers', 'mode', 'peerId'],
  );
  assert.deepEqual([...CLUSTER_REPLICATION_SYNC_TICK_QUERY_KEYS], ['force']);

  assert.equal(parseClusterReplicationSyncOptions(undefined), null);
  assert.equal(parseClusterReplicationSyncOptions(null), null);

  const defaults = parseOptions();
  assert.equal(defaults.stateFile, null);
  assert.equal(defaults.intervalMs, null);
  assert.equal(defaults.backoffBaseMs, DEFAULT_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS);
  assert.equal(defaults.backoffMaxMs, DEFAULT_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS);
  assert.equal(defaults.timeoutMs, DEFAULT_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS);
  assert.equal(defaults.fetch, undefined);
  assert.equal(typeof defaults.now, 'function');
  assert.deepEqual(defaults.peers[0], {
    peerId: 'node-b',
    baseUrl: 'http://127.0.0.1:9',
    mode: 'both',
  });

  const defaultInterval = parseClusterReplicationSyncOptions({ peers: [basePeer()] });
  assert.ok(defaultInterval !== null);
  assert.equal(defaultInterval.intervalMs, DEFAULT_CLUSTER_REPLICATION_SYNC_INTERVAL_MS);

  const customFetch = ((() => Promise.resolve(new Response())) as unknown) as typeof fetch;
  const customNow = (): number => BASE_MS;
  const full = parseClusterReplicationSyncOptions({
    peers: [
      basePeer({ mode: 'pull', headers: { authorization: 'Bearer token' } }),
      { peerId: 'node-c', baseUrl: 'https://peer.example/path///', mode: 'push' },
    ],
    stateFile: '/tmp/sync-state.json',
    intervalMs: MIN_CLUSTER_REPLICATION_SYNC_INTERVAL_MS,
    backoffBaseMs: MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS,
    backoffMaxMs: MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS,
    timeoutMs: MIN_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS,
    fetch: customFetch,
    now: customNow,
  });
  assert.ok(full !== null);
  assert.equal(full.stateFile, '/tmp/sync-state.json');
  assert.equal(full.intervalMs, MIN_CLUSTER_REPLICATION_SYNC_INTERVAL_MS);
  assert.equal(full.backoffBaseMs, MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS);
  assert.equal(full.backoffMaxMs, MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS);
  assert.equal(full.timeoutMs, MIN_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS);
  assert.equal(full.fetch, customFetch);
  assert.equal(full.now, customNow);
  assert.deepEqual(full.peers[0], {
    peerId: 'node-b',
    baseUrl: 'http://127.0.0.1:9',
    mode: 'pull',
    headers: { authorization: 'Bearer token' },
  });
  assert.deepEqual(full.peers[1], {
    peerId: 'node-c',
    baseUrl: 'https://peer.example/path',
    mode: 'push',
  });

  const maxed = parseClusterReplicationSyncOptions({
    peers: [basePeer()],
    intervalMs: MAX_CLUSTER_REPLICATION_SYNC_INTERVAL_MS,
    backoffBaseMs: MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS,
    backoffMaxMs: MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS,
    timeoutMs: MAX_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS,
  });
  assert.ok(maxed !== null);
  assert.equal(maxed.intervalMs, MAX_CLUSTER_REPLICATION_SYNC_INTERVAL_MS);
  assert.equal(maxed.backoffBaseMs, MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS);
  assert.equal(maxed.backoffMaxMs, MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS);
  assert.equal(maxed.timeoutMs, MAX_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS);

  expectConfigError(() => parseClusterReplicationSyncOptions('bad'), 'clusterReplicationSync');
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ extra: 1 }),
    'clusterReplicationSync.extra',
  );
  expectConfigError(() => parseClusterReplicationSyncOptions({}), 'clusterReplicationSync.peers');
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: 'node-b' }),
    'clusterReplicationSync.peers',
  );
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: [] }),
    'clusterReplicationSync.peers',
  );
  expectConfigError(
    () =>
      parseClusterReplicationSyncOptions({
        peers: Array.from({ length: MAX_CLUSTER_REPLICATION_SYNC_PEERS + 1 }, (_, index) => ({
          peerId: `node-${index}`,
          baseUrl: 'http://127.0.0.1:9',
        })),
      }),
    'clusterReplicationSync.peers',
  );
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: ['node-b'] }),
    'clusterReplicationSync.peers[0]',
  );
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: [basePeer({ extra: 1 })] }),
    'clusterReplicationSync.peers[0].extra',
  );
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: [basePeer({ peerId: 'bad node' })] }),
    'clusterReplicationSync.peers[0].peerId',
  );
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: [basePeer({ peerId: 5 })] }),
    'clusterReplicationSync.peers[0].peerId',
  );
  expectConfigError(
    () =>
      parseClusterReplicationSyncOptions({
        peers: [basePeer(), basePeer()],
      }),
    'clusterReplicationSync.peers[1].peerId',
  );
  for (const baseUrl of ['', 5, 'not-a-url', 'ftp://peer.example']) {
    expectConfigError(
      () => parseClusterReplicationSyncOptions({ peers: [basePeer({ baseUrl })] }),
      'clusterReplicationSync.peers[0].baseUrl',
    );
  }
  for (const mode of ['sync', 5]) {
    expectConfigError(
      () => parseClusterReplicationSyncOptions({ peers: [basePeer({ mode })] }),
      'clusterReplicationSync.peers[0].mode',
    );
  }
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: [basePeer({ headers: [] })] }),
    'clusterReplicationSync.peers[0].headers',
  );
  expectConfigError(
    () =>
      parseClusterReplicationSyncOptions({
        peers: [basePeer({ headers: { authorization: 5 } })],
      }),
    'clusterReplicationSync.peers[0].headers.authorization',
  );
  for (const stateFile of ['', 5]) {
    expectConfigError(
      () => parseClusterReplicationSyncOptions({ peers: [basePeer()], stateFile }),
      'clusterReplicationSync.stateFile',
    );
  }
  for (const intervalMs of [0, 1.5, '100', MAX_CLUSTER_REPLICATION_SYNC_INTERVAL_MS + 1]) {
    expectConfigError(
      () => parseClusterReplicationSyncOptions({ peers: [basePeer()], intervalMs }),
      'clusterReplicationSync.intervalMs',
    );
  }
  for (const backoffBaseMs of [
    MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS - 1,
    MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_BASE_MS + 1,
    '100',
  ]) {
    expectConfigError(
      () => parseClusterReplicationSyncOptions({ peers: [basePeer()], backoffBaseMs }),
      'clusterReplicationSync.backoffBaseMs',
    );
  }
  for (const backoffMaxMs of [
    MIN_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS - 1,
    MAX_CLUSTER_REPLICATION_SYNC_BACKOFF_MAX_MS + 1,
    '1000',
  ]) {
    expectConfigError(
      () => parseClusterReplicationSyncOptions({ peers: [basePeer()], backoffMaxMs }),
      'clusterReplicationSync.backoffMaxMs',
    );
  }
  expectConfigError(
    () =>
      parseClusterReplicationSyncOptions({
        peers: [basePeer()],
        backoffBaseMs: 2000,
        backoffMaxMs: 1000,
      }),
    'clusterReplicationSync.backoffMaxMs',
  );
  for (const timeoutMs of [
    MIN_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS - 1,
    MAX_CLUSTER_REPLICATION_SYNC_TIMEOUT_MS + 1,
    '5000',
  ]) {
    expectConfigError(
      () => parseClusterReplicationSyncOptions({ peers: [basePeer()], timeoutMs }),
      'clusterReplicationSync.timeoutMs',
    );
  }
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: [basePeer()], fetch: 'fetch' }),
    'clusterReplicationSync.fetch',
  );
  expectConfigError(
    () => parseClusterReplicationSyncOptions({ peers: [basePeer()], now: 'now' }),
    'clusterReplicationSync.now',
  );

  assert.deepEqual(parseClusterReplicationSyncTickQuery(new URL('http://x/tick')), {
    force: false,
  });
  assert.deepEqual(parseClusterReplicationSyncTickQuery(new URL('http://x/tick?force=true')), {
    force: true,
  });
  assert.deepEqual(parseClusterReplicationSyncTickQuery(new URL('http://x/tick?force=false')), {
    force: false,
  });
  assertValidation(() => parseClusterReplicationSyncTickQuery(new URL('http://x/tick?force=yes')));
  assertValidation(() => parseClusterReplicationSyncTickQuery(new URL('http://x/tick?other=1')));

  const ledger = makeLedger('node-a');
  expectConfigError(
    () => makeSync(ledger, { peers: [basePeer({ peerId: 'node-a' })] }),
    'clusterReplicationSync.peers',
  );

  const root = mkdtempSync(join(tmpdir(), 'nova-sync-config-'));
  try {
    const config = parseUserConfig({
      dataDir: join(root, 'data'),
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    expectConfigError(
      () =>
        createNovaServer(config, {
          clusterClock: { nodeId: 'node-a', now: () => BASE_MS },
          clusterReplicationSync: {
            peers: [{ peerId: 'node-b', baseUrl: 'http://127.0.0.1:9' }],
          },
        }),
      'clusterReplicationSync',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication sync pushes before pulling, records conflicts once and survives restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-http-'));
  const fixedNow = (): number => BASE_MS;
  const replicationNow = (): number => BASE_MS + 50;
  let nodeA = await startNode(join(root, 'a'), {
    clusterClock: { nodeId: 'node-a', now: fixedNow },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicationNow },
  });
  const nodeB = await startNode(join(root, 'b'), {
    clusterClock: { nodeId: 'node-b', now: fixedNow },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicationNow },
  });
  try {
    const syncOptions: ClusterReplicationSyncOptions = {
      peers: [{ peerId: 'node-b', baseUrl: nodeB.base }],
      intervalMs: null,
      backoffBaseMs: 1000,
      backoffMaxMs: 4000,
      now: fixedNow,
    };
    nodeA = await restartWithSync(nodeA, syncOptions, fixedNow);

    const writeA = await call(nodeA.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'obj',
      sha256: H1,
      size: 10,
    });
    assert.equal(writeA.status, 201);
    const writeB = await call(nodeB.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'obj',
      sha256: H2,
      size: 20,
    });
    assert.equal(writeB.status, 201);

    const initial = await call(nodeA.base, 'GET', '/cluster/replication/sync');
    assert.equal(initial.status, 200);
    const initialStatus = resultsOf(initial) as unknown as ClusterReplicationSyncStatus;
    assert.equal(initialStatus.nodeId, 'node-a');
    assert.equal(initialStatus.intervalMs, null);
    assert.equal(initialStatus.lastRound, null);
    assert.equal(initialStatus.peers.length, 1);
    assert.equal(initialStatus.peers[0]!.peerId, 'node-b');
    assert.equal(initialStatus.peers[0]!.mode, 'both');
    assert.equal(initialStatus.peers[0]!.state, 'healthy');
    assert.equal(initialStatus.peers[0]!.pulled, 0);
    assert.equal(initialStatus.peers[0]!.pushed, 0);
    assert.equal(initialStatus.peers[0]!.conflicts, 0);

    const ticked = await call(nodeA.base, 'POST', '/cluster/replication/sync/tick');
    assert.equal(ticked.status, 200, JSON.stringify(ticked.json));
    const round = resultsOf(ticked) as unknown as {
      at: number;
      peers: {
        peerId: string;
        skipped: boolean;
        ok: boolean;
        error: string | null;
        push: { ok: boolean; applied: number; conflicts: number; records: number; bytes: number } | null;
        pull: { ok: boolean; applied: number; conflicts: number; records: number; bytes: number } | null;
      }[];
    };
    assert.equal(round.at, BASE_MS);
    assert.equal(round.peers[0]!.peerId, 'node-b');
    assert.equal(round.peers[0]!.skipped, false);
    assert.equal(round.peers[0]!.ok, true);
    assert.equal(round.peers[0]!.error, null);
    const { bytes: pushBytes, ...pushRest } = round.peers[0]!.push!;
    assert.ok(pushBytes > 0);
    assert.deepEqual(pushRest, {
      ok: true,
      applied: 0,
      conflicts: 1,
      records: 1,
      error: null,
    });
    const { bytes: pullBytes, ...pullRest } = round.peers[0]!.pull!;
    assert.ok(pullBytes > 0);
    assert.deepEqual(pullRest, {
      ok: true,
      applied: 1,
      conflicts: 1,
      records: 1,
      error: null,
    });

    const status = resultsOf(await call(nodeA.base, 'GET', '/cluster/replication/sync')) as unknown as ClusterReplicationSyncStatus;
    assert.equal(status.peers[0]!.state, 'healthy');
    assert.equal(status.peers[0]!.lastError, null);
    assert.equal(status.peers[0]!.pulled, 1);
    assert.equal(status.peers[0]!.pushed, 0);
    assert.equal(status.peers[0]!.pulledBytes, pullBytes);
    assert.equal(status.peers[0]!.pushedBytes, pushBytes);
    assert.equal(status.peers[0]!.conflicts, 2);
    assert.equal(status.peers[0]!.lastAttemptAt, BASE_MS);
    assert.equal(status.peers[0]!.lastSuccessAt, BASE_MS);
    assert.equal(status.peers[0]!.nextAttemptAt, null);
    assert.equal(status.lastRound?.peers.length, 1);

    const registerA = resultsOf(await call(nodeA.base, 'GET', '/cluster/replication/records'));
    const recordsA = registerA['records'] as Record<string, unknown>[];
    assert.equal(recordsA.length, 1);
    assert.equal(recordsA[0]!['sha256'], H2);
    assert.equal(recordsA[0]!['origin'], 'node-b');
    const conflictsA = resultsOf(await call(nodeA.base, 'GET', '/cluster/replication/conflicts'));
    assert.equal(conflictsA['total'], 1);
    const conflictsB = resultsOf(await call(nodeB.base, 'GET', '/cluster/replication/conflicts'));
    assert.equal(conflictsB['total'], 1);

    const persistedSync = JSON.parse(
      readFileSync(join(nodeA.dataDir, CLUSTER_REPLICATION_SYNC_FILE), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(persistedSync['schema'], CLUSTER_REPLICATION_SYNC_SCHEMA);
    assert.equal(persistedSync['nodeId'], 'node-a');
    const peers = persistedSync['peers'] as Record<string, Record<string, unknown>>;
    assert.equal(peers['node-b']!['pulled'], 1);
    assert.equal(peers['node-b']!['pushed'], 0);
    assert.equal(peers['node-b']!['pulledBytes'], pullBytes);
    assert.equal(peers['node-b']!['pushedBytes'], pushBytes);
    assert.equal(peers['node-b']!['conflicts'], 2);
    assert.equal(peers['node-b']!['lastAttemptAt'], BASE_MS);
    assert.equal(peers['node-b']!['lastSuccessAt'], BASE_MS);

    const repeat = await call(nodeA.base, 'POST', '/cluster/replication/sync/tick');
    const repeatRound = resultsOf(repeat) as unknown as typeof round;
    assert.equal(repeatRound.peers[0]!.push?.conflicts, 0);
    assert.equal(repeatRound.peers[0]!.pull?.applied, 0);
    assert.equal(repeatRound.peers[0]!.pull?.conflicts, 0);
    const afterRepeat = resultsOf(
      await call(nodeA.base, 'GET', '/cluster/replication/conflicts'),
    );
    assert.equal(afterRepeat['total'], 1);
    const afterRepeatB = resultsOf(
      await call(nodeB.base, 'GET', '/cluster/replication/conflicts'),
    );
    assert.equal(afterRepeatB['total'], 1);

    // A local write after the merge causally overwrites the peer winner.
    const localAfterMerge = await call(nodeA.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'obj',
      sha256: H3,
      size: 30,
    });
    assert.equal(localAfterMerge.status, 201);
    assert.equal(resultsOf(localAfterMerge)['conflict'], null);
    const causalTick = await call(nodeA.base, 'POST', '/cluster/replication/sync/tick');
    const causalRound = resultsOf(causalTick) as unknown as typeof round;
    assert.equal(causalRound.peers[0]!.push?.applied, 1);
    assert.equal(causalRound.peers[0]!.push?.conflicts, 0);
    assert.equal(causalRound.peers[0]!.pull?.applied, 0);
    const registerB = resultsOf(await call(nodeB.base, 'GET', '/cluster/replication/records'));
    const recordsB = registerB['records'] as Record<string, unknown>[];
    assert.equal(recordsB.length, 1);
    assert.equal(recordsB[0]!['sha256'], H3);
    assert.equal(recordsB[0]!['origin'], 'node-a');

    // A fresh process on the same data dir restores sync health counters.
    await nodeA.close();
    nodeA = await startNode(join(root, 'a'), {
      clusterClock: { nodeId: 'node-a', now: fixedNow },
      clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicationNow },
      clusterReplicationSync: syncOptions,
    });
    const restarted = resultsOf(
      await call(nodeA.base, 'GET', '/cluster/replication/sync'),
    ) as unknown as ClusterReplicationSyncStatus;
    assert.equal(restarted.peers[0]!.pulled, 1);
    assert.equal(restarted.peers[0]!.pushed, 1);
    assert.equal(restarted.peers[0]!.conflicts, 2);
    assert.equal(restarted.peers[0]!.state, 'healthy');
    assert.equal(restarted.lastRound, null);
    const restoredRecord = resultsOf(
      await call(nodeA.base, 'GET', '/cluster/replication/records'),
    );
    assert.equal((restoredRecord['records'] as Record<string, unknown>[])[0]!['sha256'], H3);

    // Missing replication keeps sync routes disabled and reports configuration errors.
    const unconfigured = await startNode(join(root, 'u'), {
      clusterClock: { nodeId: 'node-u', now: fixedNow },
    });
    try {
      const missingStatus = await call(unconfigured.base, 'GET', '/cluster/replication/sync');
      assert.equal(missingStatus.status, 404);
      assert.match(JSON.stringify(missingStatus.json), /cluster replication sync is not configured/);
      const missingTick = await call(unconfigured.base, 'POST', '/cluster/replication/sync/tick');
      assert.equal(missingTick.status, 404);
    } finally {
      await unconfigured.close();
    }

    const badQuery = await call(nodeA.base, 'POST', '/cluster/replication/sync/tick?force=yes');
    assert.equal(badQuery.status, 400);
    assert.equal(badQuery.json?.['code'], 'E_VALIDATION_FAILED');
    const unknownQuery = await call(nodeA.base, 'POST', '/cluster/replication/sync/tick?other=1');
    assert.equal(unknownQuery.status, 400);
    const bodyRejected = await call(
      nodeA.base,
      'POST',
      '/cluster/replication/sync/tick',
      { force: true },
    );
    assert.equal(bodyRejected.status, 400);
    const getBodyRejected = await call(nodeA.base, 'GET', '/cluster/replication/sync?force=true');
    assert.equal(getBodyRejected.status, 400);

    assert.ok(readFileSync(join(nodeA.dataDir, CLUSTER_REPLICATION_FILE), 'utf8').length > 0);
    assert.equal(CLUSTER_REPLICATION_SCHEMA, 1);
  } finally {
    await nodeA.close();
    await nodeB.close();
    rmSync(root, { recursive: true, force: true });
  }
});

async function restartWithSync(
  node: NodeHandle,
  syncOptions: ClusterReplicationSyncOptions,
  fixedNow: () => number,
): Promise<NodeHandle> {
  const dataDir = node.dataDir;
  // The initial server used default replication and clock state files under dataDir.
  await node.close();
  return startNode(dataDir, {
    clusterClock: { nodeId: 'node-a', now: fixedNow },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: () => BASE_MS + 50 },
    clusterReplicationSync: syncOptions,
  });
}

test('cluster replication sync chunks pushes and honors pull-only and push-only peers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-modes-'));
  const fixedNow = (): number => BASE_MS;
  const remote = await startNode(join(root, 'remote'), {
    clusterClock: { nodeId: 'node-b', now: fixedNow },
    clusterReplication: { capacity: 700, conflictCapacity: 8 },
  });
  try {
    const localLedger = makeLedger('node-a', { capacity: 700 });
    for (let index = 0; index < MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 1; index += 1) {
      localLedger.write({
        target: 'bucket',
        key: `k${String(index).padStart(4, '0')}`,
        sha256: H1,
        size: index,
        deleted: false,
      });
    }
    const pushSync = new ClusterReplicationSync({
      ...parseOptions({
        peers: [{ peerId: 'node-b', baseUrl: remote.base, mode: 'push' }],
      }),
      ledger: localLedger,
    });
    try {
      const pushed = await pushSync.syncOnce();
      assert.equal(pushed.peers[0]!.push?.ok, true);
      assert.equal(pushed.peers[0]!.push?.records, MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 1);
      assert.equal(pushed.peers[0]!.push?.applied, MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 1);
      assert.equal(pushed.peers[0]!.pull, null);
      const remoteRecords = resultsOf(await call(remote.base, 'GET', '/cluster/replication/records'));
      assert.equal(remoteRecords['total'], MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 1);
    } finally {
      pushSync.dispose();
    }

    // An empty push does not contact the peer and therefore succeeds even when the URL is dead.
    const emptySync = makeSync(makeLedger('node-a'), {
      peers: [{ peerId: 'node-b', baseUrl: 'http://127.0.0.1:1', mode: 'push' }],
    });
    try {
      const emptyRound = await emptySync.syncOnce();
      assert.equal(emptyRound.peers[0]!.ok, true);
      assert.equal(emptyRound.peers[0]!.push?.records, 0);
      assert.equal(emptyRound.peers[0]!.push?.applied, 0);
    } finally {
      emptySync.dispose();
    }

    // A pull-only peer is read locally without receiving local writes.
    const remoteWrite = await call(remote.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'remote-only',
      sha256: H2,
      size: 7,
    });
    assert.equal(remoteWrite.status, 201);
    const pullLedger = makeLedger('node-p', { capacity: 700 });
    pullLedger.write({
      target: 'bucket',
      key: 'local-only',
      sha256: H3,
      size: 3,
      deleted: false,
    });
    const pullSync = new ClusterReplicationSync({
      ...parseOptions({
        peers: [{ peerId: 'node-b', baseUrl: remote.base, mode: 'pull' }],
      }),
      ledger: pullLedger,
    });
    try {
      const pulled = await pullSync.syncOnce();
      assert.equal(pulled.peers[0]!.ok, true);
      assert.equal(pulled.peers[0]!.push, null);
      assert.equal(pulled.peers[0]!.pull?.ok, true);
      assert.equal(pulled.peers[0]!.pull?.records, MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 2);
      assert.equal(pulled.peers[0]!.pull?.applied, MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 2);
      const localRecords = pullLedger.list({
        target: null,
        prefix: null,
        limit: 500,
      });
      assert.equal(localRecords.total, MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 3);
      const remoteAfterPull = resultsOf(
        await call(remote.base, 'GET', '/cluster/replication/records?prefix=local'),
      );
      assert.equal(remoteAfterPull['total'], 0);
    } finally {
      pullSync.dispose();
    }
  } finally {
    await remote.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication sync validates remote responses, backs off and recovers', async () => {
  let mode: 'ok' | 'fail' = 'fail';
  let failCount = 0;
  let calls = 0;
  let nowMs = BASE_MS;
  const ledger = makeLedger('node-a');
  ledger.write({
    target: 'bucket',
    key: 'obj',
    sha256: H1,
    size: 10,
    deleted: false,
  });
  const sync = makeSync(ledger, {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'both' }],
    now: () => nowMs,
    backoffBaseMs: 1000,
    backoffMaxMs: 4000,
    timeoutMs: 1000,
    fetch: scriptedFetch((url) => {
      calls += 1;
      if (mode === 'fail') {
        failCount += 1;
        return modeFail(failCount);
      }
      if (url.includes('/cluster/replication/changes')) return changesEnvelope([remoteRecord()]);
      if (url.endsWith('/export')) return exportEnvelope([remoteRecord()]);
      return mergeEnvelope(1, ['c1']);
    }),
  });
  try {
    const first = await sync.syncOnce();
    assert.equal(first.peers[0]!.ok, false);
    assert.match(first.peers[0]!.error ?? '', /HTTP 503/);
    assert.equal(first.peers[0]!.push?.ok, false);
    assert.equal(first.peers[0]!.pull?.ok, false);
    let status = sync.status();
    assert.equal(status.peers[0]!.state, 'degraded');
    assert.equal(status.peers[0]!.consecutiveFailures, 1);
    assert.equal(status.peers[0]!.nextAttemptAt, BASE_MS + 1000);
    assert.equal(status.peers[0]!.lastError?.includes('HTTP 503'), true);

    const skipped = await sync.syncOnce();
    assert.equal(skipped.peers[0]!.skipped, true);
    assert.equal(skipped.peers[0]!.ok, true);
    assert.equal(skipped.peers[0]!.push, null);
    assert.equal(skipped.peers[0]!.pull, null);
    assert.equal(calls, 2);

    nowMs = BASE_MS + 1000;
    const forcedSecond = await sync.syncOnce({ force: true });
    assert.equal(forcedSecond.peers[0]!.skipped, false);
    assert.equal(forcedSecond.peers[0]!.ok, false);
    status = sync.status();
    assert.equal(status.peers[0]!.consecutiveFailures, 2);
    assert.equal(status.peers[0]!.nextAttemptAt, nowMs + 2000);

    const forcedThird = await sync.syncOnce({ force: true });
    assert.equal(forcedThird.peers[0]!.ok, false);
    status = sync.status();
    assert.equal(status.peers[0]!.state, 'down');
    assert.equal(status.peers[0]!.consecutiveFailures, CLUSTER_REPLICATION_SYNC_DOWN_FAILURES);
    assert.equal(status.peers[0]!.nextAttemptAt, nowMs + 4000);

    mode = 'ok';
    const recovered = await sync.syncOnce({ force: true });
    assert.equal(recovered.peers[0]!.ok, true);
    assert.equal(recovered.peers[0]!.push?.applied, 1);
    assert.equal(recovered.peers[0]!.push?.conflicts, 1);
    assert.equal(recovered.peers[0]!.pull?.applied, 1);
    assert.equal(recovered.peers[0]!.pull?.conflicts, 1);
    status = sync.status();
    assert.equal(status.peers[0]!.state, 'healthy');
    assert.equal(status.peers[0]!.consecutiveFailures, 0);
    assert.equal(status.peers[0]!.nextAttemptAt, null);
    assert.equal(status.peers[0]!.lastError, null);
    assert.equal(status.peers[0]!.pulled, 1);
    assert.equal(status.peers[0]!.pushed, 1);
    assert.equal(status.peers[0]!.conflicts, 2);
    assert.equal(status.lastRound?.peers[0]!.ok, true);
    assert.equal(sync.disposed, false);
  } finally {
    sync.dispose();
  }

  // Cover malformed responses for both directions without touching a network.
  const invalidCases: { name: string; handler: (url: string, init?: RequestInit) => Response }[] =
    [
      {
        name: 'merge non-object',
        handler: () => jsonResponse(null),
      },
      {
        name: 'merge missing results',
        handler: () => jsonResponse({ status: 200 }),
      },
      {
        name: 'merge invalid applied',
        handler: () => jsonResponse({ results: { applied: -1, conflicts: [] } }),
      },
      {
        name: 'merge conflicts non-array',
        handler: () => jsonResponse({ results: { applied: 1, conflicts: 'c1' } }),
      },
      {
        name: 'merge conflict element',
        handler: () => jsonResponse({ results: { applied: 1, conflicts: [1] } }),
      },
    ];
  for (const invalid of invalidCases) {
    const invalidLedger = makeLedger('node-a');
    invalidLedger.write({
      target: 'bucket',
      key: 'obj',
      sha256: H1,
      size: 1,
      deleted: false,
    });
    const invalidSync = makeSync(invalidLedger, {
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'both' }],
      fetch: scriptedFetch((url, init) => {
        if (url.includes('/cluster/replication/changes')) return changesEnvelope([]);
        if (url.endsWith('/export')) return exportEnvelope([]);
        return invalid.handler(url, init);
      }),
    });
    try {
      const round = await invalidSync.syncOnce();
      assert.equal(round.peers[0]!.push?.ok, false, invalid.name);
      assert.match(round.peers[0]!.push?.error ?? '', /merge response is invalid/, invalid.name);
      assert.equal(round.peers[0]!.pull?.ok, true, invalid.name);
    } finally {
      invalidSync.dispose();
    }
  }

  const invalidExportCases: { name: string; body: unknown; pattern: RegExp; raw?: boolean }[] = [
    {
      name: 'export non-object',
      body: null,
      pattern: /export response is invalid/,
    },
    {
      name: 'export missing results',
      body: { status: 200 },
      pattern: /export response is invalid/,
    },
    {
      name: 'export invalid node id',
      body: { results: { nodeId: 'bad node', records: [] } },
      pattern: /export response is invalid/,
    },
    {
      name: 'export node mismatch',
      body: { results: { nodeId: 'node-c', records: [] } },
      pattern: /remote node id node-c does not match peer node-b/,
    },
    {
      name: 'export records non-array',
      body: { results: { nodeId: 'node-b', records: {} } },
      pattern: /export response is invalid/,
    },
    {
      name: 'export too many records',
      body: {
        results: {
          nodeId: 'node-b',
          records: Array.from({ length: 4097 }, () => ({})),
        },
      },
      pattern: /export response is invalid/,
    },
  ];
  for (const invalid of invalidExportCases) {
    const invalidSync = makeSync(makeLedger('node-a'), {
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
      fetch: scriptedFetch((url) =>
        url.includes('/cluster/replication/changes')
          ? new Response('not found', { status: 404 })
          : jsonResponse(invalid.body),
      ),
    });
    try {
      const round = await invalidSync.syncOnce();
      assert.equal(round.peers[0]!.pull?.ok, false, invalid.name);
      assert.match(round.peers[0]!.pull?.error ?? '', invalid.pattern, invalid.name);
    } finally {
      invalidSync.dispose();
    }
  }

  const badRecordSync = makeSync(makeLedger('node-a'), {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch((url) =>
      url.includes('/cluster/replication/changes')
        ? new Response('not found', { status: 404 })
        : exportEnvelope([remoteRecord({ sha256: 'not-a-digest' })]),
    ),
  });
  try {
    const round = await badRecordSync.syncOnce();
    assert.equal(round.peers[0]!.pull?.ok, false);
    assert.match(round.peers[0]!.pull?.error ?? '', /record\.sha256/);
  } finally {
    badRecordSync.dispose();
  }

  const invalidJsonSync = makeSync(makeLedger('node-a'), {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch(
      () => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
    ),
  });
  try {
    const round = await invalidJsonSync.syncOnce();
    assert.equal(round.peers[0]!.pull?.ok, false);
  } finally {
    invalidJsonSync.dispose();
  }

  const pullErrorSync = makeSync(makeLedger('node-a'), {
    peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'pull' }],
    fetch: scriptedFetch(() => new Response('down', { status: 502 })),
  });
  try {
    const round = await pullErrorSync.syncOnce();
    assert.equal(round.peers[0]!.pull?.ok, false);
    assert.match(round.peers[0]!.pull?.error ?? '', /HTTP 502/);
  } finally {
    pullErrorSync.dispose();
  }

  // A non-Error rejection is reported by string value.
  const ledgerWithRecord = makeLedger('node-x');
  ledgerWithRecord.write({
    target: 'bucket',
    key: 'obj',
    sha256: H1,
    size: 1,
    deleted: false,
  });
  const rejecting = new ClusterReplicationSync({
    ...parseOptions({
      peers: [{ peerId: 'node-b', baseUrl: 'http://peer.test', mode: 'push' }],
    }),
    ledger: ledgerWithRecord,
    fetch: scriptedFetch(() => {
      throw 'boom';
    }),
  });
  try {
    const round = await rejecting.syncOnce();
    assert.equal(round.peers[0]!.push?.ok, false);
    assert.equal(round.peers[0]!.push?.error, 'boom');
  } finally {
    rejecting.dispose();
  }

  assert.equal(CLUSTER_REPLICATION_SYNC_MODES.length, 3);
  assert.equal(CLUSTER_REPLICATION_SYNC_OPTION_KEYS.size, 8);
  assert.equal(CLUSTER_REPLICATION_SYNC_PEER_OPTION_KEYS.size, 4);
});

function modeFail(_failCount: number): Response {
  return new Response('unavailable', { status: 503 });
}

test('cluster replication sync persists health, tolerates damaged documents and survives write failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-sync-state-'));
  const ledger = makeLedger('node-a');
  const stateFile = join(root, 'nested', CLUSTER_REPLICATION_SYNC_FILE);
  const now = (): number => BASE_MS;
  let failFetch = true;
  const fetchImpl = scriptedFetch((url) => {
    if (failFetch) return new Response('down', { status: 503 });
    if (url.includes('/cluster/replication/changes')) return changesEnvelope([remoteRecord()]);
    if (url.endsWith('/export')) return exportEnvelope([remoteRecord()]);
    return mergeEnvelope(0);
  });
  const sync = makeSync(ledger, {
    stateFile,
    now,
    fetch: fetchImpl,
  });
  try {
    const failed = await sync.syncOnce();
    assert.equal(failed.peers[0]!.ok, false);
    const document = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      schema: number;
      nodeId: string;
      peers: Record<string, Record<string, unknown>>;
    };
    assert.equal(document.schema, CLUSTER_REPLICATION_SYNC_SCHEMA);
    assert.equal(document.nodeId, 'node-a');
    assert.equal(document.peers['node-b']!['consecutiveFailures'], 1);
    assert.equal(document.peers['node-b']!['lastError'], 'HTTP 503');
    assert.equal(document.peers['node-b']!['nextAttemptAt'], BASE_MS + 1000);

    const reloaded = makeSync(ledger, {
      stateFile,
      now,
      fetch: fetchImpl,
    });
    try {
      const loaded = reloaded.status();
      assert.equal(loaded.peers[0]!.consecutiveFailures, 1);
      assert.equal(loaded.peers[0]!.lastAttemptAt, BASE_MS);
      assert.equal(loaded.peers[0]!.lastSuccessAt, null);
      assert.equal(loaded.peers[0]!.nextAttemptAt, BASE_MS + 1000);
      assert.equal(loaded.peers[0]!.lastError, 'HTTP 503');
    } finally {
      reloaded.dispose();
    }

    failFetch = false;
    const recovered = await sync.syncOnce({ force: true });
    assert.equal(recovered.peers[0]!.ok, true);
    const afterRecovery = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      peers: Record<string, Record<string, unknown>>;
    };
    assert.equal(afterRecovery.peers['node-b']!['consecutiveFailures'], 0);
    assert.equal(afterRecovery.peers['node-b']!['lastError'], null);
    assert.equal(afterRecovery.peers['node-b']!['lastSuccessAt'], BASE_MS);
    assert.equal(afterRecovery.peers['node-b']!['pulled'], 1);
  } finally {
    sync.dispose();
  }

  const damagedCases: { name: string; content: string; expectFailure?: number }[] = [
    { name: 'invalid json', content: '{' },
    { name: 'non-object', content: '[]' },
    { name: 'wrong schema', content: JSON.stringify({ schema: 2, nodeId: 'node-a', peers: {} }) },
    { name: 'string schema', content: JSON.stringify({ schema: '1', nodeId: 'node-a', peers: {} }) },
    { name: 'foreign node', content: JSON.stringify({ schema: 1, nodeId: 'node-z', peers: {} }) },
    { name: 'peers not object', content: JSON.stringify({ schema: 1, nodeId: 'node-a', peers: [] }) },
    {
      name: 'peer entry not object',
      content: JSON.stringify({
        schema: 1,
        nodeId: 'node-a',
        peers: { 'node-b': 'bad' },
      }),
    },
    {
      name: 'invalid fields',
      content: JSON.stringify({
        schema: 1,
        nodeId: 'node-a',
        peers: {
          'node-b': {
            consecutiveFailures: -1,
            lastAttemptAt: 'yesterday',
            lastSuccessAt: -5,
            nextAttemptAt: null,
            lastError: 7,
            pulled: 1.5,
            pushed: -2,
            conflicts: 'many',
          },
        },
      }),
    },
    {
      name: 'valid partial fields',
      content: JSON.stringify({
        schema: 1,
        nodeId: 'node-a',
        peers: {
          'node-b': {
            consecutiveFailures: 2,
            lastAttemptAt: BASE_MS,
            lastSuccessAt: null,
            nextAttemptAt: BASE_MS + 4000,
            lastError: null,
            pulled: 3,
            pushed: 4,
            conflicts: 5,
          },
        },
      }),
      expectFailure: 2,
    },
  ];
  for (const entry of damagedCases) {
    const file = join(root, `damaged-${entry.name.replace(/\W+/g, '-')}.json`);
    writeFileSync(file, entry.content);
    const damaged = makeSync(makeLedger('node-a'), {
      stateFile: file,
      now,
      fetch: idleFetch(),
    });
    try {
      const status = damaged.status();
      const failures = status.peers[0]!.consecutiveFailures;
      assert.equal(failures, entry.expectFailure ?? 0, entry.name);
      if (entry.expectFailure !== undefined) {
        assert.equal(status.peers[0]!.lastAttemptAt, BASE_MS, entry.name);
        assert.equal(status.peers[0]!.lastSuccessAt, null, entry.name);
        assert.equal(status.peers[0]!.nextAttemptAt, BASE_MS + 4000, entry.name);
        assert.equal(status.peers[0]!.lastError, null, entry.name);
        assert.equal(status.peers[0]!.pulled, 3, entry.name);
        assert.equal(status.peers[0]!.pushed, 4, entry.name);
        assert.equal(status.peers[0]!.conflicts, 5, entry.name);
      } else {
        assert.equal(status.peers[0]!.state, 'healthy', entry.name);
        assert.equal(status.peers[0]!.lastError, null, entry.name);
        assert.equal(status.peers[0]!.pulled, 0, entry.name);
      }
    } finally {
      damaged.dispose();
    }
  }

  // Persistence failures are swallowed and do not disturb the round result.
  const directoryTarget = join(root, 'directory-target');
  mkdirSync(directoryTarget);
  const directorySync = makeSync(makeLedger('node-a'), {
    stateFile: directoryTarget,
    now,
    fetch: idleFetch(),
  });
  try {
    const round = await directorySync.syncOnce();
    assert.equal(round.peers[0]!.ok, true);
    assert.equal(directorySync.status().peers[0]!.pulled, 0);
  } finally {
    directorySync.dispose();
  }

  const blockedTemp = join(root, 'blocked');
  mkdirSync(blockedTemp);
  const blockedFile = join(blockedTemp, 'sync.json');
  mkdirSync(`${blockedFile}.${process.pid}.1.tmp`);
  const blockedSync = makeSync(makeLedger('node-a'), {
    stateFile: blockedFile,
    now,
    fetch: idleFetch(),
  });
  try {
    const round = await blockedSync.syncOnce();
    assert.equal(round.peers[0]!.ok, true);
    assert.equal(blockedSync.status().peers[0]!.lastSuccessAt, BASE_MS);
  } finally {
    blockedSync.dispose();
  }

  // In-memory synchronization persists nothing and remains usable.
  const memorySync = makeSync(makeLedger('node-a'), {
    stateFile: null,
    now,
    fetch: idleFetch(),
  });
  try {
    const round = await memorySync.syncOnce();
    assert.equal(round.peers[0]!.ok, true);
    assert.equal(memorySync.status().peers[0]!.lastSuccessAt, BASE_MS);
  } finally {
    memorySync.dispose();
  }

  rmSync(root, { recursive: true, force: true });
});

test('cluster replication sync schedules background rounds and stops cleanly', async () => {
  let calls = 0;
  const ledger = makeLedger('node-a');
  const background = makeSync(ledger, {
    intervalMs: 100,
    stateFile: null,
    fetch: scriptedFetch((url) => {
      calls += 1;
      return url.includes('/cluster/replication/changes') ? changesEnvelope([]) : mergeEnvelope(0);
    }),
  });
  try {
    const deadline = Date.now() + 2000;
    while (calls < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(calls >= 2, `expected repeated scheduled rounds, saw ${calls}`);
    assert.ok(background.status().lastRound !== null);
    background.dispose();
    assert.equal(background.disposed, true);
    const stoppedAt = calls;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls, stoppedAt);
  } finally {
    background.dispose();
  }

  // Dispose during an in-flight round suppresses rescheduling.
  let releaseFetch: (() => void) | null = null;
  let inFlightCalls = 0;
  const delayed = makeSync(makeLedger('node-a'), {
    intervalMs: 100,
    stateFile: null,
    fetch: scriptedFetch(() => {
      inFlightCalls += 1;
      return new Promise<Response>((resolve) => {
        releaseFetch = () => {
          resolve(exportEnvelope([]));
        };
      });
    }),
  });
  try {
    const deadline = Date.now() + 2000;
    while (releaseFetch === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(releaseFetch !== null, 'scheduled round never reached the peer');
    delayed.dispose();
    releaseFetch!();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(inFlightCalls, 1);
  } finally {
    delayed.dispose();
  }

  const disposedImmediately = makeSync(makeLedger('node-a'), {
    intervalMs: 1000,
    stateFile: null,
    fetch: idleFetch(),
  });
  disposedImmediately.dispose();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(disposedImmediately.status().lastRound, null);
});
