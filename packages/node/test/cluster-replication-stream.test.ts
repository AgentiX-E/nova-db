import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServerOptions } from '../src/http/server.ts';
import {
  CLUSTER_REPLICATION_STREAM_CLOSE_REASONS,
  CLUSTER_REPLICATION_STREAM_QUERY_KEYS,
  DEFAULT_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS,
  DEFAULT_CLUSTER_REPLICATION_STREAM_INTERVAL_MS,
  DEFAULT_CLUSTER_REPLICATION_STREAM_LIMIT,
  DEFAULT_CLUSTER_REPLICATION_STREAM_MAX_EVENTS,
  DEFAULT_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS,
  MAX_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS,
  MAX_CLUSTER_REPLICATION_STREAM_INTERVAL_MS,
  MAX_CLUSTER_REPLICATION_STREAM_MAX_EVENTS,
  MAX_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS,
  MIN_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS,
  MIN_CLUSTER_REPLICATION_STREAM_INTERVAL_MS,
  MIN_CLUSTER_REPLICATION_STREAM_MAX_EVENTS,
  MIN_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS,
  canonicalClusterReplicationJson,
  clusterReplicationStreamDigest,
  formatClusterReplicationClosedFrame,
  formatClusterReplicationSnapshotFrame,
  parseClusterReplicationStreamRequest,
  pipeClusterReplicationStream,
  type ClusterReplicationStreamOverview,
  type ClusterReplicationStreamRequest,
  type ClusterReplicationStreamResponse,
  type ClusterReplicationStreamSnapshot,
} from '../src/http/cluster-replication-stream.ts';

const BASE_MS = Date.parse('2026-12-31T00:00:00.000Z');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(5);
  }
  throw new Error('timed out waiting for condition');
}

function streamRequest(
  overrides: Partial<ClusterReplicationStreamRequest> = {},
): ClusterReplicationStreamRequest {
  return Object.freeze({
    limit: 50,
    intervalMs: 15,
    timeoutMs: 1_000,
    maxEvents: 10,
    heartbeatMs: 10_000,
    lastEventId: null,
    ...overrides,
  });
}

function overviewOf(nodeId: string, total: number): ClusterReplicationStreamOverview {
  return Object.freeze({
    nodeId,
    records: Object.freeze({ records: Object.freeze([]), total }),
    conflicts: Object.freeze({ conflicts: Object.freeze([]), total: 0 }),
    resolutions: Object.freeze({ resolutions: Object.freeze([]), total: 0 }),
    sync: null,
  });
}

function snapshotOf(nodeId: string, total: number): ClusterReplicationStreamSnapshot {
  const overview = overviewOf(nodeId, total);
  return Object.freeze({ digest: clusterReplicationStreamDigest(overview), overview });
}

interface FakeStreamResponse extends ClusterReplicationStreamResponse {
  readonly status: number | null;
  readonly headers: Readonly<Record<string, string>> | null;
  readonly chunks: string[];
  readonly flushed: boolean;
  readonly ended: boolean;
  readonly closeListeners: number;
  emitClose(): void;
}

function fakeResponse(options: { flush?: boolean } = {}): FakeStreamResponse {
  let status: number | null = null;
  let headers: Readonly<Record<string, string>> | null = null;
  let flushed = false;
  let ended = false;
  const chunks: string[] = [];
  const closeListeners: Array<() => void> = [];
  const response: FakeStreamResponse = {
    get status() {
      return status;
    },
    get headers() {
      return headers;
    },
    get chunks() {
      return chunks;
    },
    get flushed() {
      return flushed;
    },
    get ended() {
      return ended;
    },
    get closeListeners() {
      return closeListeners.length;
    },
    writeHead(nextStatus: number, nextHeaders: Readonly<Record<string, string>>) {
      status = nextStatus;
      headers = nextHeaders;
    },
    write(chunk: string): boolean {
      chunks.push(chunk);
      return true;
    },
    end() {
      ended = true;
    },
    on(event: 'close', listener: () => void) {
      assert.equal(event, 'close');
      closeListeners.push(listener);
    },
    emitClose() {
      for (const listener of closeListeners.splice(0)) listener();
    },
  };
  if (options.flush !== false) {
    response.flushHeaders = () => {
      flushed = true;
    };
  }
  return response;
}

interface StubSource {
  readonly source: { snapshot(): ClusterReplicationStreamSnapshot };
  readonly calls: () => number;
  set(next: ClusterReplicationStreamSnapshot): void;
  fail(error: Error): void;
}

function stubSource(initial: ClusterReplicationStreamSnapshot): StubSource {
  let current = initial;
  let failure: Error | null = null;
  let calls = 0;
  return {
    source: {
      snapshot() {
        calls += 1;
        if (failure !== null) throw failure;
        return current;
      },
    },
    calls: () => calls,
    set(next: ClusterReplicationStreamSnapshot) {
      current = next;
    },
    fail(error: Error) {
      failure = error;
    },
  };
}

test('cluster replication stream parsers enforce closed contracts and defaults', () => {
  assert.deepEqual(
    [...CLUSTER_REPLICATION_STREAM_QUERY_KEYS].sort(),
    ['heartbeatMs', 'intervalMs', 'limit', 'maxEvents', 'timeoutMs'],
  );
  assert.deepEqual([...CLUSTER_REPLICATION_STREAM_CLOSE_REASONS], [
    'max_events',
    'timeout',
    'source_error',
  ]);
  assert.equal(DEFAULT_CLUSTER_REPLICATION_STREAM_LIMIT, 100);
  assert.equal(DEFAULT_CLUSTER_REPLICATION_STREAM_INTERVAL_MS, 1_000);
  assert.equal(MIN_CLUSTER_REPLICATION_STREAM_INTERVAL_MS, 100);
  assert.equal(MAX_CLUSTER_REPLICATION_STREAM_INTERVAL_MS, 60_000);
  assert.equal(DEFAULT_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS, 30_000);
  assert.equal(MIN_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS, 1);
  assert.equal(MAX_CLUSTER_REPLICATION_STREAM_TIMEOUT_MS, 120_000);
  assert.equal(DEFAULT_CLUSTER_REPLICATION_STREAM_MAX_EVENTS, 10);
  assert.equal(MIN_CLUSTER_REPLICATION_STREAM_MAX_EVENTS, 1);
  assert.equal(MAX_CLUSTER_REPLICATION_STREAM_MAX_EVENTS, 100);
  assert.equal(DEFAULT_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS, 15_000);
  assert.equal(MIN_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS, 100);
  assert.equal(MAX_CLUSTER_REPLICATION_STREAM_HEARTBEAT_MS, 600_000);

  const defaults = parseClusterReplicationStreamRequest(
    new URL('http://localhost/cluster/replication/stream'),
  );
  assert.deepEqual(defaults, {
    limit: 100,
    intervalMs: 1_000,
    timeoutMs: 30_000,
    maxEvents: 10,
    heartbeatMs: 15_000,
    lastEventId: null,
  });
  assert.equal(Object.isFrozen(defaults), true);

  const explicit = parseClusterReplicationStreamRequest(
    new URL(
      'http://localhost/cluster/replication/stream?limit=50&intervalMs=250&timeoutMs=2000&maxEvents=5&heartbeatMs=300',
    ),
    'a'.repeat(64),
  );
  assert.deepEqual(explicit, {
    limit: 50,
    intervalMs: 250,
    timeoutMs: 2_000,
    maxEvents: 5,
    heartbeatMs: 300,
    lastEventId: 'a'.repeat(64),
  });

  const minimums = parseClusterReplicationStreamRequest(
    new URL(
      'http://localhost/cluster/replication/stream?limit=1&intervalMs=100&timeoutMs=1&maxEvents=1&heartbeatMs=100',
    ),
  );
  assert.equal(minimums.limit, 1);
  assert.equal(minimums.intervalMs, 100);
  assert.equal(minimums.timeoutMs, 1);
  assert.equal(minimums.maxEvents, 1);
  assert.equal(minimums.heartbeatMs, 100);

  const maximums = parseClusterReplicationStreamRequest(
    new URL(
      'http://localhost/cluster/replication/stream?limit=500&intervalMs=60000&timeoutMs=120000&maxEvents=100&heartbeatMs=600000',
    ),
  );
  assert.equal(maximums.limit, 500);
  assert.equal(maximums.intervalMs, 60_000);
  assert.equal(maximums.timeoutMs, 120_000);
  assert.equal(maximums.maxEvents, 100);
  assert.equal(maximums.heartbeatMs, 600_000);

  for (const [query, pattern, lastEventId] of [
    ['?delta=true', /query parameter delta is not supported here/, undefined],
    ['?limit=0', /query limit must be an integer/, undefined],
    ['?limit=501', /query limit must be an integer/, undefined],
    ['?limit=1.5', /query limit must be an integer/, undefined],
    ['?intervalMs=99', /query intervalMs must be an integer/, undefined],
    ['?intervalMs=60001', /query intervalMs must be an integer/, undefined],
    ['?timeoutMs=0', /query timeoutMs must be an integer/, undefined],
    ['?timeoutMs=120001', /query timeoutMs must be an integer/, undefined],
    ['?maxEvents=0', /query maxEvents must be an integer/, undefined],
    ['?maxEvents=101', /query maxEvents must be an integer/, undefined],
    ['?heartbeatMs=99', /query heartbeatMs must be an integer/, undefined],
    ['?heartbeatMs=600001', /query heartbeatMs must be an integer/, undefined],
    ['', /Last-Event-ID .* is not a replication stream digest/, 'abc'],
    ['', /Last-Event-ID .* is not a replication stream digest/, 'A'.repeat(64)],
    ['', /Last-Event-ID .* is not a replication stream digest/, 'a'.repeat(63)],
  ] as const) {
    assert.throws(
      () =>
        parseClusterReplicationStreamRequest(
          new URL(`http://localhost/cluster/replication/stream${query}`),
          lastEventId,
        ),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VALIDATION_FAILED');
        assert.match(error.message, pattern);
        return true;
      },
    );
  }
});

test('cluster replication stream canonical JSON and digest are order independent', () => {
  assert.equal(
    canonicalClusterReplicationJson({ b: 1, a: [2, { d: null, c: 'x' }] }),
    '{"a":[2,{"c":"x","d":null}],"b":1}',
  );
  assert.equal(canonicalClusterReplicationJson(undefined), 'null');
  assert.equal(canonicalClusterReplicationJson('value'), '"value"');
  assert.equal(canonicalClusterReplicationJson(true), 'true');
  assert.equal(canonicalClusterReplicationJson([]), '[]');
  assert.equal(canonicalClusterReplicationJson({}), '{}');

  const left = { nodeId: 'node-a', total: 1 } as unknown as ClusterReplicationStreamOverview;
  const right = { total: 1, nodeId: 'node-a' } as unknown as ClusterReplicationStreamOverview;
  assert.equal(
    clusterReplicationStreamDigest(left),
    clusterReplicationStreamDigest(right),
  );
  assert.notEqual(
    clusterReplicationStreamDigest(overviewOf('node-a', 0)),
    clusterReplicationStreamDigest(overviewOf('node-a', 1)),
  );
  assert.match(clusterReplicationStreamDigest(overviewOf('node-a', 0)), /^[0-9a-f]{64}$/);

  const snapshot = snapshotOf('node-a', 2);
  assert.equal(
    formatClusterReplicationSnapshotFrame(snapshot),
    `id: ${snapshot.digest}\nevent: snapshot\ndata: ${JSON.stringify({ digest: snapshot.digest, overview: snapshot.overview })}\n\n`,
  );
  assert.equal(
    formatClusterReplicationClosedFrame('max_events'),
    'event: closed\ndata: {"reason":"max_events"}\n\n',
  );
  assert.equal(
    formatClusterReplicationClosedFrame('timeout'),
    'event: closed\ndata: {"reason":"timeout"}\n\n',
  );
  assert.equal(
    formatClusterReplicationClosedFrame('source_error'),
    'event: closed\ndata: {"reason":"source_error"}\n\n',
  );
});

test('pipeClusterReplicationStream emits snapshots, heartbeats and terminal frames', async () => {
  const initial = snapshotOf('node-a', 0);
  const source = stubSource(initial);
  const response = fakeResponse();
  pipeClusterReplicationStream(
    source.source,
    streamRequest({ intervalMs: 15, heartbeatMs: 10_000, timeoutMs: 1_000, maxEvents: 10 }),
    response,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-nova-cluster-replication-stream': 'sse',
    'x-accel-buffering': 'no',
  });
  assert.equal(response.flushed, true);
  assert.equal(response.chunks.length, 1);
  assert.equal(response.chunks[0], formatClusterReplicationSnapshotFrame(initial));

  await delay(60);
  assert.equal(response.chunks.length, 1);
  assert.ok(source.calls() > 1);
  assert.equal(response.ended, false);
  response.emitClose();
  assert.equal(response.ended, true);

  const heartbeatSource = stubSource(initial);
  const heartbeat = fakeResponse();
  pipeClusterReplicationStream(
    heartbeatSource.source,
    streamRequest({ intervalMs: 1_000, heartbeatMs: 20, timeoutMs: 1_000, maxEvents: 10 }),
    heartbeat,
  );
  await waitUntil(() => heartbeat.chunks.includes(': heartbeat\n\n'), 1_000);

  const timeoutSource = stubSource(initial);
  const timeout = fakeResponse();
  pipeClusterReplicationStream(
    timeoutSource.source,
    streamRequest({ intervalMs: 15, heartbeatMs: 10_000, timeoutMs: 45, maxEvents: 10 }),
    timeout,
  );
  await waitUntil(() => timeout.ended, 1_000);
  assert.equal(timeout.chunks[timeout.chunks.length - 1], formatClusterReplicationClosedFrame('timeout'));
  const frozen = timeout.chunks.length;
  const callsAtClose = timeoutSource.calls();
  timeout.emitClose();
  await delay(30);
  assert.equal(timeout.chunks.length, frozen);
  assert.equal(timeoutSource.calls(), callsAtClose);
});

test('pipeClusterReplicationStream follows digest changes, resumes and stops on budgets', async () => {
  const first = snapshotOf('node-a', 0);
  const second = snapshotOf('node-a', 1);
  const changed = stubSource(first);
  const response = fakeResponse();
  pipeClusterReplicationStream(
    changed.source,
    streamRequest({ intervalMs: 15, heartbeatMs: 10_000, timeoutMs: 1_000, maxEvents: 2 }),
    response,
  );
  assert.equal(response.chunks.length, 1);
  changed.set(second);
  await waitUntil(() => response.ended, 1_000);
  assert.equal(response.chunks.length, 3);
  assert.equal(response.chunks[1], formatClusterReplicationSnapshotFrame(second));
  assert.equal(response.chunks[2], formatClusterReplicationClosedFrame('max_events'));
  const frozen = response.chunks.length;
  await delay(40);
  assert.equal(response.chunks.length, frozen);

  const resumedSource = stubSource(first);
  const resumed = fakeResponse();
  pipeClusterReplicationStream(
    resumedSource.source,
    streamRequest({
      intervalMs: 15,
      heartbeatMs: 10_000,
      timeoutMs: 1_000,
      maxEvents: 5,
      lastEventId: first.digest,
    }),
    resumed,
  );
  await delay(45);
  assert.equal(resumed.chunks.length, 0);
  resumedSource.set(second);
  await waitUntil(() => resumed.chunks.length === 1, 1_000);
  assert.equal(resumed.chunks[0], formatClusterReplicationSnapshotFrame(second));
  resumed.emitClose();
  assert.equal(resumed.ended, true);
  await delay(30);
  assert.equal(resumed.chunks.length, 1);

  const singleSource = stubSource(first);
  const single = fakeResponse();
  pipeClusterReplicationStream(
    singleSource.source,
    streamRequest({ intervalMs: 15, heartbeatMs: 10_000, timeoutMs: 1_000, maxEvents: 1 }),
    single,
  );
  assert.equal(single.chunks.length, 2);
  assert.equal(single.chunks[1], formatClusterReplicationClosedFrame('max_events'));
  assert.equal(single.ended, true);
  assert.equal(singleSource.calls(), 1);
});

test('pipeClusterReplicationStream closes with source_error at open and on poll', async () => {
  const broken = stubSource(snapshotOf('node-a', 0));
  broken.fail(new Error('ledger unavailable'));
  const atOpen = fakeResponse({ flush: false });
  pipeClusterReplicationStream(broken.source, streamRequest(), atOpen);
  assert.equal(atOpen.flushed, false);
  assert.equal(atOpen.chunks.length, 1);
  assert.equal(atOpen.chunks[0], formatClusterReplicationClosedFrame('source_error'));
  assert.equal(atOpen.ended, true);

  const failing = stubSource(snapshotOf('node-a', 0));
  const onPoll = fakeResponse();
  pipeClusterReplicationStream(
    failing.source,
    streamRequest({ intervalMs: 15, heartbeatMs: 10_000, timeoutMs: 1_000, maxEvents: 10 }),
    onPoll,
  );
  assert.equal(onPoll.chunks.length, 1);
  failing.fail(new Error('ledger unavailable'));
  await waitUntil(() => onPoll.ended, 1_000);
  assert.equal(onPoll.chunks.length, 2);
  assert.equal(onPoll.chunks[1], formatClusterReplicationClosedFrame('source_error'));
});

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

interface SnapshotPayload {
  readonly digest: string;
  readonly overview: {
    readonly nodeId: string;
    readonly records: { readonly records: Array<Record<string, unknown>>; readonly total: number };
    readonly conflicts: {
      readonly conflicts: Array<Record<string, unknown>>;
      readonly total: number;
    };
    readonly resolutions: {
      readonly resolutions: Array<Record<string, unknown>>;
      readonly total: number;
    };
    readonly sync: Record<string, unknown> | null;
  };
}

function extractSnapshots(text: string): SnapshotPayload[] {
  const snapshots: SnapshotPayload[] = [];
  for (const match of text.matchAll(/\n?event: snapshot\ndata: ([^\n]+)\n/g)) {
    const payload = JSON.parse(match[1]!) as SnapshotPayload;
    snapshots.push(payload);
  }
  return snapshots;
}

async function startNode(
  dataDir: string,
  configured: 'none' | 'ledger' | 'sync',
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const options: NovaServerOptions = {
    ...(configured === 'none'
      ? {}
      : {
          clusterClock: { nodeId: 'node-a', now: () => BASE_MS },
          clusterReplication: { capacity: 8, conflictCapacity: 4, now: () => BASE_MS + 5 },
        }),
    ...(configured === 'sync'
      ? {
          clusterReplicationSync: {
            peers: [{ peerId: 'node-b', baseUrl: 'http://127.0.0.1:9' }],
            intervalMs: null,
            timeoutMs: 200,
            now: () => BASE_MS,
          },
        }
      : {}),
  };
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

async function postJson(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('cluster replication stream HTTP route observes register, conflicts, resolutions and sync', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-replication-stream-'));
  const unconfigured = await startNode(join(root, 'unconfigured'), 'none');
  try {
    const missing = await fetch(`${unconfigured.base}/cluster/replication/stream`);
    assert.equal(missing.status, 404);
    const problem = (await missing.json()) as Record<string, unknown>;
    assert.equal(problem['code'], 'E_NOT_FOUND');
    assert.ok(JSON.stringify(problem).includes('cluster replication is not configured'));
  } finally {
    await unconfigured.close();
  }

  const node = await startNode(join(root, 'ledger'), 'ledger');
  try {
    const badQuery = await fetch(
      `${node.base}/cluster/replication/stream?intervalMs=99`,
    );
    assert.equal(badQuery.status, 400);
    assert.equal(
      ((await badQuery.json()) as Record<string, unknown>)['code'],
      'E_VALIDATION_FAILED',
    );
    const badMarker = await fetch(`${node.base}/cluster/replication/stream`, {
      headers: { 'last-event-id': 'not-a-digest' },
    });
    assert.equal(badMarker.status, 400);

    const controller = new AbortController();
    const stream = await fetch(
      `${node.base}/cluster/replication/stream?intervalMs=100&timeoutMs=5000&maxEvents=8&limit=50&heartbeatMs=100`,
      { signal: controller.signal },
    );
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(stream.headers.get('cache-control'), 'no-store');
    assert.equal(stream.headers.get('x-nova-cluster-replication-stream'), 'sse');
    assert.equal(stream.headers.get('x-accel-buffering'), 'no');
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (predicate: () => boolean): Promise<void> => {
      while (!predicate()) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        text += decoder.decode(chunk.value, { stream: true });
      }
    };
    const snapshotCount = (): number => extractSnapshots(text).length;

    await readUntil(() => snapshotCount() >= 1);
    const initial = extractSnapshots(text)[0]!;
    assert.equal(initial.overview.nodeId, 'node-a');
    assert.equal(initial.overview.records.total, 0);
    assert.equal(initial.overview.conflicts.total, 0);
    assert.equal(initial.overview.resolutions.total, 0);
    assert.equal(initial.overview.sync, null);
    assert.equal(initial.digest.length, 64);

    const written = await postJson(node.base, '/cluster/replication/records', {
      target: 'bucket',
      key: 'obj',
      sha256: 'a'.repeat(64),
      size: 10,
    });
    assert.equal(written.status, 201);
    await readUntil(() => {
      const list = extractSnapshots(text);
      return list.length >= 2 && list[list.length - 1]!.overview.records.total === 1;
    });
    const afterWrite = extractSnapshots(text);
    assert.notEqual(afterWrite[afterWrite.length - 1]!.digest, initial.digest);
    assert.equal(
      afterWrite[afterWrite.length - 1]!.overview.records.records[0]!['key'],
      'obj',
    );

    const merged = await postJson(node.base, '/cluster/replication/merge', {
      peerId: 'node-b',
      records: [
        {
          target: 'bucket',
          key: 'obj',
          sha256: 'b'.repeat(64),
          size: 20,
          deleted: false,
          origin: 'node-b',
          stamp: `${BASE_MS}-1-node-b`,
          floor: `${BASE_MS}-0-node-b`,
        },
      ],
    });
    assert.equal(merged.status, 200);
    await readUntil(() => {
      const list = extractSnapshots(text);
      return list.length >= 3 && list[list.length - 1]!.overview.conflicts.total === 1;
    });
    const conflict = extractSnapshots(text)[extractSnapshots(text).length - 1]!.overview
      .conflicts.conflicts[0]!;
    const resolved = await postJson(
      node.base,
      `/cluster/replication/conflicts/${String(conflict['id'])}/resolve`,
      { decision: 'winner' },
    );
    assert.equal(resolved.status, 200);
    await readUntil(() => {
      const list = extractSnapshots(text);
      const latest = list[list.length - 1]!;
      return list.length >= 4 && latest.overview.resolutions.total === 1;
    });
    const latest = extractSnapshots(text)[extractSnapshots(text).length - 1]!;
    assert.equal(latest.overview.conflicts.total, 0);
    assert.equal(latest.overview.resolutions.resolutions[0]!['decision'], 'winner');
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const resumed = await fetch(
      `${node.base}/cluster/replication/stream?intervalMs=100&timeoutMs=300&maxEvents=5&heartbeatMs=100`,
      { headers: { 'last-event-id': latest.digest } },
    );
    assert.equal(resumed.status, 200);
    const resumedText = await resumed.text();
    assert.equal(resumedText.includes('event: snapshot'), false);
    assert.ok(resumedText.includes(': heartbeat'));
    assert.ok(resumedText.includes('"reason":"timeout"'));

    const changedMarker = await fetch(
      `${node.base}/cluster/replication/stream?intervalMs=100&timeoutMs=2000&maxEvents=1`,
      { headers: { 'last-event-id': '0'.repeat(64) } },
    );
    assert.equal(changedMarker.status, 200);
    const changedText = await changedMarker.text();
    assert.equal(extractSnapshots(changedText).length, 1);
    assert.ok(changedText.includes('"reason":"max_events"'));

    const timed = await fetch(
      `${node.base}/cluster/replication/stream?intervalMs=100&timeoutMs=250&heartbeatMs=100&maxEvents=10`,
    );
    const timedText = await timed.text();
    assert.ok(timedText.includes('event: snapshot'));
    assert.ok(timedText.includes(': heartbeat'));
    assert.ok(timedText.includes('"reason":"timeout"'));

    const disconnect = new AbortController();
    const disconnecting = await fetch(
      `${node.base}/cluster/replication/stream?intervalMs=100&timeoutMs=5000&maxEvents=10`,
      { signal: disconnect.signal },
    );
    const disconnectReader = disconnecting.body!.getReader();
    const firstChunk = await disconnectReader.read();
    assert.equal(firstChunk.done, false);
    disconnect.abort();
    await disconnectReader.cancel().catch(() => undefined);
    const alive = await fetch(`${node.base}/cluster/replication/records`);
    assert.equal(alive.status, 200);
  } finally {
    await node.close();
  }

  const synced = await startNode(join(root, 'sync'), 'sync');
  try {
    const controller = new AbortController();
    const stream = await fetch(
      `${synced.base}/cluster/replication/stream?intervalMs=100&timeoutMs=3000&maxEvents=2&limit=10`,
      { signal: controller.signal },
    );
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (extractSnapshots(text).length === 0) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      text += decoder.decode(chunk.value, { stream: true });
    }
    const snapshot = extractSnapshots(text)[0]!;
    assert.equal(snapshot.overview.sync?.['nodeId'], 'node-a');
    assert.equal(snapshot.overview.sync?.['intervalMs'], null);
    const peers = snapshot.overview.sync?.['peers'] as Array<Record<string, unknown>>;
    assert.equal(peers.length, 1);
    assert.equal(peers[0]!['peerId'], 'node-b');
    assert.equal(peers[0]!['state'], 'healthy');
    controller.abort();
    await reader.cancel().catch(() => undefined);
  } finally {
    await synced.close();
    rmSync(root, { recursive: true, force: true });
  }
});
