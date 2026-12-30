import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  CLUSTER_CLOCK_FILE,
  CLUSTER_CLOCK_NODE_ID_PATTERN,
  CLUSTER_CLOCK_OBSERVE_BODY_KEYS,
  CLUSTER_CLOCK_OPTION_KEYS,
  CLUSTER_CLOCK_SCHEMA,
  CLUSTER_CLOCK_STAMP_PATTERN,
  CLUSTER_WATERMARK_FILE,
  CLUSTER_WATERMARK_MAX_PEERS,
  CLUSTER_WATERMARK_SCHEMA,
  CLUSTER_WATERMARK_WAIT_BODY_KEYS,
  CLUSTER_WATERMARK_WAIT_POLL_MS,
  DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  MAX_CLUSTER_CLOCK_COUNTER,
  MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  CausalWatermark,
  ClusterClock,
  compareClusterClockStamps,
  formatClusterClockStamp,
  parseClusterClockObserveBody,
  parseClusterClockOptions,
  parseClusterClockStamp,
  parseClusterWatermarkWaitBody,
  type ClusterClockOptions,
  type ClusterClockStamp,
} from '../src/http/cluster-clock.ts';
import {
  parseStorageFleetIngestBody,
  parseStorageFleetReplicationOptions,
  StorageFleetReplicator,
  type StorageFleetReplicationOptions,
} from '../src/http/storage-fleet-replication.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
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
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  const results = result.json['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results));
  return results as Record<string, unknown>;
}

function assertOk(result: HttpResult): void {
  assert.equal(result.status, 200, JSON.stringify(result.json));
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
}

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stamp(text: string): ClusterClockStamp {
  const parsed = parseClusterClockStamp(text);
  assert.ok(parsed !== null, `expected a valid stamp ${text}`);
  return parsed;
}

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

async function startNode(
  dataDir: string,
  options: {
    readonly clusterClock?: ClusterClockOptions;
    readonly replication?: StorageFleetReplicationOptions;
  } = {},
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    snapshotSchedules: { now: () => BASE_MS, autoTickMs: null },
    ...(options.clusterClock === undefined ? {} : { clusterClock: options.clusterClock }),
    ...(options.replication === undefined ? {} : { storageFleetReplication: options.replication }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

test('cluster clock stamps parse, format and order by wall, counter and node id', () => {
  assert.equal(CLUSTER_CLOCK_FILE, 'cluster-clock.json');
  assert.equal(CLUSTER_WATERMARK_FILE, 'cluster-watermark.json');
  assert.equal(CLUSTER_CLOCK_SCHEMA, 1);
  assert.equal(CLUSTER_WATERMARK_SCHEMA, 1);
  assert.equal(MAX_CLUSTER_CLOCK_COUNTER, 999_999);
  assert.equal(CLUSTER_WATERMARK_MAX_PEERS, 64);
  assert.deepEqual(
    [...CLUSTER_CLOCK_OPTION_KEYS].sort(),
    ['nodeId', 'now', 'stateFile', 'watermarkStateFile'],
  );
  assert.deepEqual([...CLUSTER_CLOCK_OBSERVE_BODY_KEYS], ['clock']);
  assert.deepEqual([...CLUSTER_WATERMARK_WAIT_BODY_KEYS].sort(), ['minStamp', 'timeoutMs']);
  assert.equal(DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS, 5_000);
  assert.equal(MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS, 0);
  assert.equal(MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS, 60_000);
  assert.ok(CLUSTER_WATERMARK_WAIT_POLL_MS > 0 && CLUSTER_WATERMARK_WAIT_POLL_MS < 100);
  assert.ok(CLUSTER_CLOCK_NODE_ID_PATTERN.test('node-a'));
  assert.ok(CLUSTER_CLOCK_STAMP_PATTERN.test('1000-0-node-a'));

  for (const text of ['0-0-n', '1000-0-node-a', '1735603200000-999999-node_1.local-2']) {
    const parsed = parseClusterClockStamp(text);
    assert.ok(parsed !== null, text);
    assert.equal(formatClusterClockStamp(parsed), text);
    assert.ok(Object.isFrozen(parsed));
  }
  assert.deepEqual(parseClusterClockStamp('1000-3-node-a'), {
    wallMs: 1000,
    counter: 3,
    nodeId: 'node-a',
  });
  for (const bad of [
    '',
    '1000-0',
    '1000-node-a',
    '-1-0-node-a',
    '01-0-node-a',
    '1000-01-node-a',
    '1000-0-',
    '1000-0-bad node',
    '1000-0--node',
    '12345678901234567-0-node-a',
    '1000-1000000-node-a',
    '1000-0-node-a-extra-long-more-than-sixty-four-characters-0000000000000000',
    ' 1000-0-node-a',
  ]) {
    assert.equal(parseClusterClockStamp(bad), null, bad);
  }

  const ordered = [
    { wallMs: 1, counter: 0, nodeId: 'a' },
    { wallMs: 1, counter: 0, nodeId: 'b' },
    { wallMs: 1, counter: 1, nodeId: 'a' },
    { wallMs: 2, counter: 0, nodeId: 'a' },
  ];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = 0; j < ordered.length; j += 1) {
      const expected = Math.sign(i - j);
      assert.equal(compareClusterClockStamps(ordered[i]!, ordered[j]!), expected);
    }
  }
  assert.equal(
    compareClusterClockStamps({ wallMs: 1, counter: 1, nodeId: 'a' }, { wallMs: 1, counter: 1, nodeId: 'a' }),
    0,
  );
});

test('parseClusterClockOptions resolves defaults and validates every field', () => {
  assert.equal(parseClusterClockOptions(undefined), null);
  assert.equal(parseClusterClockOptions(null), null);

  const defaults = parseClusterClockOptions({ nodeId: 'node-a' });
  assert.ok(defaults !== null);
  assert.ok(Object.isFrozen(defaults));
  assert.equal(defaults.nodeId, 'node-a');
  assert.equal(defaults.stateFile, null);
  assert.equal(defaults.watermarkStateFile, null);
  assert.equal(defaults.now, null);

  const now = (): number => 42;
  const custom = parseClusterClockOptions({
    nodeId: 'node-b',
    stateFile: '/tmp/clock.json',
    watermarkStateFile: '/tmp/watermark.json',
    now,
  });
  assert.ok(custom !== null);
  assert.equal(custom.nodeId, 'node-b');
  assert.equal(custom.stateFile, '/tmp/clock.json');
  assert.equal(custom.watermarkStateFile, '/tmp/watermark.json');
  assert.equal(custom.now, now);

  expectConfigError(() => parseClusterClockOptions([]), 'clusterClock');
  expectConfigError(() => parseClusterClockOptions('config'), 'clusterClock');
  expectConfigError(() => parseClusterClockOptions({ nodeId: 'node-a', extra: 1 }), 'clusterClock.extra');
  expectConfigError(() => parseClusterClockOptions({}), 'clusterClock.nodeId');
  expectConfigError(() => parseClusterClockOptions({ nodeId: 7 }), 'clusterClock.nodeId');
  expectConfigError(() => parseClusterClockOptions({ nodeId: 'bad id' }), 'clusterClock.nodeId');
  expectConfigError(
    () => parseClusterClockOptions({ nodeId: 'node-a', stateFile: '' }),
    'clusterClock.stateFile',
  );
  expectConfigError(
    () => parseClusterClockOptions({ nodeId: 'node-a', stateFile: 7 }),
    'clusterClock.stateFile',
  );
  expectConfigError(
    () => parseClusterClockOptions({ nodeId: 'node-a', watermarkStateFile: 7 }),
    'clusterClock.watermarkStateFile',
  );
  expectConfigError(
    () => parseClusterClockOptions({ nodeId: 'node-a', now: 7 }),
    'clusterClock.now',
  );
  expectConfigError(
    () =>
      new ClusterClock({
        nodeId: 'node-a',
        stateFile: null,
        now: 7 as unknown as () => number,
      }),
    'clusterClock.now',
  );
});

test('ClusterClock advances the hybrid logical clock across regressions and overflow', () => {
  let physical = 1000;
  const clock = new ClusterClock({ nodeId: 'node-a', stateFile: null, now: () => physical });
  assert.deepEqual(clock.read(), { wallMs: 1000, counter: 0, nodeId: 'node-a' });
  assert.deepEqual(clock.now(), { wallMs: 1000, counter: 1, nodeId: 'node-a' });
  assert.deepEqual(clock.read(), { wallMs: 1000, counter: 1, nodeId: 'node-a' });
  physical = 1500;
  assert.deepEqual(clock.now(), { wallMs: 1500, counter: 0, nodeId: 'node-a' });
  physical = 1400;
  assert.deepEqual(clock.now(), { wallMs: 1500, counter: 1, nodeId: 'node-a' });

  const peerAhead = clock.observe({ wallMs: 2000, counter: 5, nodeId: 'node-b' });
  assert.deepEqual(peerAhead, { wallMs: 2000, counter: 6, nodeId: 'node-a' });
  const peerBehind = clock.observe({ wallMs: 1500, counter: 0, nodeId: 'node-b' });
  assert.deepEqual(peerBehind, { wallMs: 2000, counter: 7, nodeId: 'node-a' });
  physical = 1000;
  assert.equal(clock.now().wallMs, 2000);

  // Observe raises the wall and counter to MAX, then a local tick carries into the wall.
  const nearLimit = new ClusterClock({ nodeId: 'node-c', stateFile: null, now: () => 1000 });
  const saturated = nearLimit.observe({
    wallMs: 1000,
    counter: MAX_CLUSTER_CLOCK_COUNTER - 1,
    nodeId: 'node-d',
  });
  assert.deepEqual(saturated, { wallMs: 1000, counter: MAX_CLUSTER_CLOCK_COUNTER, nodeId: 'node-c' });
  assert.deepEqual(nearLimit.now(), { wallMs: 1001, counter: 0, nodeId: 'node-c' });
  const carried = nearLimit.observe({
    wallMs: 1001,
    counter: MAX_CLUSTER_CLOCK_COUNTER,
    nodeId: 'node-d',
  });
  assert.deepEqual(carried, { wallMs: 1002, counter: 0, nodeId: 'node-c' });

  let drifting = 1000;
  const watched = new ClusterClock({ nodeId: 'node-a', stateFile: null, now: () => drifting });
  drifting = Number.NaN;
  assertValidation(() => watched.now(), /finite/);
  drifting = -5;
  assertValidation(() => watched.now(), /finite/);
  assertValidation(() => new ClusterClock({ nodeId: 'node-a', stateFile: null, now: () => Number.NaN }), /finite/);
  for (const bad of [
    { wallMs: Number.NaN, counter: 0, nodeId: 'node-b' },
    { wallMs: -1, counter: 0, nodeId: 'node-b' },
    { wallMs: 1.5, counter: 0, nodeId: 'node-b' },
    { wallMs: 1, counter: MAX_CLUSTER_CLOCK_COUNTER + 1, nodeId: 'node-b' },
    { wallMs: 1, counter: -1, nodeId: 'node-b' },
    { wallMs: 1, counter: 0, nodeId: 'bad node' },
    { wallMs: 1, counter: 0, nodeId: '' },
  ]) {
    assertValidation(() => clock.observe(bad as ClusterClockStamp), /stamp/);
  }
  expectConfigError(
    () => new ClusterClock({ nodeId: 'bad node', stateFile: null }),
    'clusterClock.nodeId',
  );
});

test('ClusterClock persists stamps, reloads after restart and ignores foreign or damaged files', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-clock-'));
  try {
    const file = join(root, 'state', CLUSTER_CLOCK_FILE);
    const clock = new ClusterClock({ nodeId: 'node-a', stateFile: file, now: () => 1000 });
    assert.equal(clock.now().counter, 1);
    const document = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(document['schema'], CLUSTER_CLOCK_SCHEMA);
    assert.equal(document['nodeId'], 'node-a');
    assert.equal(document['wallMs'], 1000);
    assert.equal(document['counter'], 1);

    const reopened = new ClusterClock({ nodeId: 'node-a', stateFile: file, now: () => 500 });
    assert.deepEqual(reopened.read(), { wallMs: 1000, counter: 1, nodeId: 'node-a' });
    assert.deepEqual(reopened.now(), { wallMs: 1000, counter: 2, nodeId: 'node-a' });

    const fresh = new ClusterClock({ nodeId: 'node-a', stateFile: file, now: () => 2000 });
    assert.deepEqual(fresh.now(), { wallMs: 2000, counter: 0, nodeId: 'node-a' });

    writeFileSync(
      file,
      JSON.stringify({ schema: 1, nodeId: 'node-b', wallMs: 9000, counter: 3 }),
      'utf8',
    );
    const foreign = new ClusterClock({ nodeId: 'node-a', stateFile: file, now: () => 1000 });
    assert.deepEqual(foreign.read(), { wallMs: 1000, counter: 0, nodeId: 'node-a' });

    for (const damaged of [
      '{not json',
      '[]',
      JSON.stringify({ schema: 2, nodeId: 'node-a', wallMs: 9000, counter: 0 }),
      JSON.stringify({ schema: 1, nodeId: 'node-a', wallMs: 9000, counter: -1 }),
      JSON.stringify({ schema: 1, nodeId: 'node-a', wallMs: 1.5, counter: 0 }),
      JSON.stringify({ schema: 1, nodeId: 'node-a', wallMs: 9000, counter: MAX_CLUSTER_CLOCK_COUNTER + 1 }),
    ]) {
      writeFileSync(file, damaged, 'utf8');
      const ignored = new ClusterClock({ nodeId: 'node-a', stateFile: file, now: () => 1000 });
      assert.deepEqual(ignored.read(), { wallMs: 1000, counter: 0, nodeId: 'node-a' }, damaged);
    }

    const blocked = join(root, 'blocked');
    mkdirSync(blocked, { recursive: true });
    const broken = new ClusterClock({ nodeId: 'node-a', stateFile: blocked, now: () => 1000 });
    assert.throws(
      () => broken.now(),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_CLUSTER_CLOCK_STATE_FAILED');
        return true;
      },
    );
    assert.deepEqual(broken.read(), { wallMs: 1000, counter: 0, nodeId: 'node-a' });

    const occupiedFile = join(root, 'occupied-clock.json');
    const occupiedTemporary = `${occupiedFile}.${process.pid}.1.tmp`;
    mkdirSync(occupiedTemporary, { recursive: true });
    const occupied = new ClusterClock({ nodeId: 'node-a', stateFile: occupiedFile, now: () => 1000 });
    assert.throws(
      () => occupied.now(),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_CLUSTER_CLOCK_STATE_FAILED');
        return true;
      },
    );
    assert.deepEqual(occupied.read(), { wallMs: 1000, counter: 0, nodeId: 'node-a' });
    assert.ok(existsSync(occupiedTemporary));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CausalWatermark tracks peer watermarks monotonically and persists them', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-watermark-'));
  try {
    const file = join(root, CLUSTER_WATERMARK_FILE);
    const clock = new ClusterClock({ nodeId: 'node-a', stateFile: null, now: () => 1000 });
    const watermark = new CausalWatermark({ clock, stateFile: file });

    const initial = watermark.snapshot();
    assert.deepEqual(initial, {
      nodeId: 'node-a',
      clock: '1000-0-node-a',
      watermark: '1000-0-node-a',
      peers: [],
    });
    assert.ok(Object.isFrozen(initial));
    assert.ok(Object.isFrozen(initial.peers));

    const observed = watermark.observePeer('node-b', stamp('2000-0-node-b'));
    assert.deepEqual(observed.peers, [{ peerId: 'node-b', clock: '2000-0-node-b' }]);
    assert.equal(observed.watermark, '2000-0-node-b');
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['schema'], CLUSTER_WATERMARK_SCHEMA);
    assert.equal(persisted['nodeId'], 'node-a');
    assert.deepEqual(persisted['peers'], { 'node-b': '2000-0-node-b' });

    const stale = watermark.observePeer('node-b', stamp('1500-0-node-b'));
    assert.deepEqual(stale.peers, [{ peerId: 'node-b', clock: '2000-0-node-b' }]);
    const newer = watermark.observePeer('node-b', stamp('2500-3-node-b'));
    assert.deepEqual(newer.peers, [{ peerId: 'node-b', clock: '2500-3-node-b' }]);
    assert.equal(newer.watermark, '2500-3-node-b');

    const self = watermark.observePeer('node-a', stamp('9000-0-node-a'));
    assert.deepEqual(self.peers, [{ peerId: 'node-b', clock: '2500-3-node-b' }]);

    const second = watermark.observePeer('node-0', stamp('1500-0-node-a'));
    assert.deepEqual(second.peers, [
      { peerId: 'node-0', clock: '1500-0-node-a' },
      { peerId: 'node-b', clock: '2500-3-node-b' },
    ]);

    clock.observe(stamp('4000-0-node-a'));
    const moved = watermark.snapshot();
    assert.equal(moved.clock, '4000-1-node-a');
    assert.equal(moved.watermark, '4000-1-node-a');

    const reopened = new CausalWatermark({ clock: new ClusterClock({ nodeId: 'node-a', stateFile: null, now: () => 4000 }), stateFile: file });
    assert.deepEqual(reopened.snapshot().peers, [
      { peerId: 'node-0', clock: '1500-0-node-a' },
      { peerId: 'node-b', clock: '2500-3-node-b' },
    ]);

    for (const peerId of ['', 'bad id', 7 as unknown as string]) {
      assertValidation(() => watermark.observePeer(peerId, stamp('1-0-node-b')));
    }
    assertValidation(() => watermark.observePeer('node-c', { wallMs: Number.NaN, counter: 0, nodeId: 'node-c' }));

    for (const damaged of [
      '{not json',
      '[]',
      JSON.stringify({ schema: 2, nodeId: 'node-a', peers: {} }),
      JSON.stringify({ schema: 1, nodeId: 'node-other', peers: { 'node-b': '1-0-node-b' } }),
      JSON.stringify({ schema: 1, nodeId: 'node-a', peers: { 'node-b': 'bad' } }),
      JSON.stringify({ schema: 1, nodeId: 'node-a', peers: { 'bad id': '1-0-node-b' } }),
      JSON.stringify({ schema: 1, nodeId: 'node-a', peers: [] }),
    ]) {
      writeFileSync(file, damaged, 'utf8');
      const ignored = new CausalWatermark({ clock, stateFile: file });
      assert.deepEqual(ignored.snapshot().peers, [], damaged);
    }

    const blocked = join(root, 'blocked-watermark');
    mkdirSync(blocked, { recursive: true });
    const broken = new CausalWatermark({ clock, stateFile: blocked });
    assert.throws(
      () => broken.observePeer('node-b', stamp('5000-0-node-b')),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_CLUSTER_WATERMARK_STATE_FAILED');
        return true;
      },
    );
    assert.deepEqual(broken.snapshot().peers, []);

    const occupiedFile = join(root, 'occupied-watermark.json');
    const occupiedTemporary = `${occupiedFile}.${process.pid}.1.tmp`;
    mkdirSync(occupiedTemporary, { recursive: true });
    const occupied = new CausalWatermark({ clock, stateFile: occupiedFile });
    assert.throws(
      () => occupied.observePeer('node-b', stamp('5000-0-node-b')),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_CLUSTER_WATERMARK_STATE_FAILED');
        return true;
      },
    );
    assert.deepEqual(occupied.snapshot().peers, []);
    assert.ok(existsSync(occupiedTemporary));

    const memoryClock = new ClusterClock({ nodeId: 'node-m', stateFile: null });
    const bounded = new CausalWatermark({ clock: memoryClock, stateFile: null });
    for (let index = 0; index < CLUSTER_WATERMARK_MAX_PEERS; index += 1) {
      bounded.observePeer(`peer-${index}`, { wallMs: 1000, counter: index, nodeId: 'node-x' });
    }
    assert.equal(bounded.snapshot().peers.length, CLUSTER_WATERMARK_MAX_PEERS);
    assertValidation(() => bounded.observePeer('peer-overflow', { wallMs: 1000, counter: 1, nodeId: 'node-x' }));
    assert.equal(
      bounded.observePeer('peer-0', { wallMs: 2000, counter: 0, nodeId: 'node-x' }).peers.length,
      CLUSTER_WATERMARK_MAX_PEERS,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CausalWatermark waitFor resolves immediately, after observation and on timeout', async () => {
  const clock = new ClusterClock({ nodeId: 'node-a', stateFile: null, now: () => 1000 });
  const watermark = new CausalWatermark({ clock, stateFile: null });

  const immediate = await watermark.waitFor(stamp('900-0-node-b'), 1000);
  assert.equal(immediate.reached, true);
  assert.equal(immediate.watermark, '1000-0-node-a');
  assert.ok(immediate.waitedMs >= 0 && immediate.waitedMs < 50);

  const zero = await watermark.waitFor(stamp('9000-0-node-b'), 0);
  assert.equal(zero.reached, false);
  assert.equal(zero.watermark, '1000-0-node-a');
  assert.ok(zero.waitedMs >= 0);

  const started = Date.now();
  const timedOut = await watermark.waitFor(stamp('9000-0-node-b'), 40);
  assert.equal(timedOut.reached, false);
  assert.ok(timedOut.waitedMs >= 40);
  assert.ok(Date.now() - started >= 35);

  const waiting = watermark.waitFor(stamp('9000-0-node-b'), 2000);
  await sleep(15);
  watermark.observePeer('node-b', stamp('9000-0-node-b'));
  const reached = await waiting;
  assert.equal(reached.reached, true);
  assert.equal(reached.watermark, '9000-0-node-b');
  assert.ok(reached.waitedMs >= 10);

  const expectWaitRejection = async (promise: Promise<unknown>): Promise<void> => {
    await assert.rejects(promise, (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_VALIDATION_FAILED');
      return true;
    });
  };
  await expectWaitRejection(
    watermark.waitFor({ wallMs: Number.NaN, counter: 0, nodeId: 'node-b' }, 10),
  );
  for (const timeout of [-1, 1.5, MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS + 1, Number.NaN]) {
    await expectWaitRejection(watermark.waitFor(stamp('1-0-node-b'), timeout));
  }
});

test('clock observe and watermark wait bodies enforce closed validation contracts', () => {
  assert.deepEqual(parseClusterClockObserveBody({ clock: '1000-2-node-b' }), {
    wallMs: 1000,
    counter: 2,
    nodeId: 'node-b',
  });
  for (const body of [
    null,
    [],
    'body',
    {},
    { clock: 7 },
    { clock: 'bad' },
    { clock: '1000-2-node-b', extra: 1 },
  ]) {
    assertValidation(() => parseClusterClockObserveBody(body), /clock|body/);
  }

  const parsed = parseClusterWatermarkWaitBody({ minStamp: '1000-2-node-b' });
  assert.deepEqual(parsed.minStamp, { wallMs: 1000, counter: 2, nodeId: 'node-b' });
  assert.equal(parsed.timeoutMs, DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS);
  const edged = parseClusterWatermarkWaitBody({ minStamp: '1000-2-node-b', timeoutMs: 0 });
  assert.equal(edged.timeoutMs, 0);
  const capped = parseClusterWatermarkWaitBody({
    minStamp: '1000-2-node-b',
    timeoutMs: MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS,
  });
  assert.equal(capped.timeoutMs, MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS);

  for (const body of [null, [], 'body', {}, { minStamp: 'bad' }, { minStamp: 7 }, { minStamp: '1000-2-node-b', extra: 1 }]) {
    assertValidation(() => parseClusterWatermarkWaitBody(body), /minStamp|timeoutMs|body/);
  }
  for (const timeoutMs of [-1, MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS + 1, 1.5, '5']) {
    assertValidation(
      () => parseClusterWatermarkWaitBody({ minStamp: '1000-2-node-b', timeoutMs }),
      /timeoutMs/,
    );
  }
});

test('cluster clock routes answer 404 until the clock is configured', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-clock-http-'));
  const node = await startNode(join(root, 'node'));
  try {
    for (const [method, path, body] of [
      ['GET', '/cluster/clock', undefined],
      ['POST', '/cluster/clock/observe', { clock: '1000-0-node-b' }],
      ['GET', '/cluster/watermark', undefined],
      ['POST', '/cluster/watermark/wait', { minStamp: '1000-0-node-b' }],
    ] as const) {
      const unconfigured = await call(node.base, method, path, body);
      assertProblem(unconfigured, 404, 'E_NOT_FOUND');
      assert.ok(JSON.stringify(unconfigured.json).includes('cluster clock is not configured'));
    }
  } finally {
    await node.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster clock and watermark endpoints tick, observe and report over HTTP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-clock-http-'));
  let physical = 1000;
  const node = await startNode(join(root, 'node'), {
    clusterClock: { nodeId: 'node-a', now: () => physical },
  });
  try {
    assertProblem(await call(node.base, 'GET', '/cluster/clock?extra=1'), 400, 'E_VALIDATION_FAILED');
    const first = await call(node.base, 'GET', '/cluster/clock');
    assertOk(first);
    assert.equal(resultsOf(first)['clock'], '1000-1-node-a');
    const second = await call(node.base, 'GET', '/cluster/clock');
    assertOk(second);
    assert.equal(resultsOf(second)['clock'], '1000-2-node-a');

    assertProblem(
      await call(node.base, 'POST', '/cluster/clock/observe?extra=1', { clock: '2000-0-node-b' }),
      400,
      'E_VALIDATION_FAILED',
    );
    for (const body of [undefined, {}, { clock: 'bad' }, { clock: '2000-0-node-b', extra: 1 }]) {
      assertProblem(
        await call(node.base, 'POST', '/cluster/clock/observe', body),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    const observed = await call(node.base, 'POST', '/cluster/clock/observe', {
      clock: '2000-5-node-b',
    });
    assertOk(observed);
    assert.equal(resultsOf(observed)['clock'], '2000-6-node-a');

    const self = await call(node.base, 'POST', '/cluster/clock/observe', {
      clock: '2000-6-node-a',
    });
    assertOk(self);
    assert.equal(resultsOf(self)['clock'], '2000-7-node-a');

    assertProblem(await call(node.base, 'GET', '/cluster/watermark?extra=1'), 400, 'E_VALIDATION_FAILED');
    const watermark = await call(node.base, 'GET', '/cluster/watermark');
    assertOk(watermark);
    assert.deepEqual(resultsOf(watermark)['watermark'], {
      nodeId: 'node-a',
      clock: '2000-7-node-a',
      watermark: '2000-7-node-a',
      peers: [{ peerId: 'node-b', clock: '2000-5-node-b' }],
    });

    physical = 2100;
    const third = await call(node.base, 'GET', '/cluster/clock');
    assertOk(third);
    assert.equal(resultsOf(third)['clock'], '2100-0-node-a');
  } finally {
    await node.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /cluster/watermark/wait blocks until observed and answers verdicts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-wait-http-'));
  const node = await startNode(join(root, 'node'), {
    clusterClock: { nodeId: 'node-a', now: () => 1000 },
  });
  try {
    const reached = await call(node.base, 'POST', '/cluster/watermark/wait', {
      minStamp: '900-0-node-b',
    });
    assertOk(reached);
    const reachedWait = resultsOf(reached)['wait'] as Record<string, unknown>;
    assert.equal(reachedWait['reached'], true);
    assert.equal(reachedWait['watermark'], '1000-0-node-a');
    assert.ok(Number(reachedWait['waitedMs']) >= 0 && Number(reachedWait['waitedMs']) < 50);

    assertProblem(await call(node.base, 'POST', '/cluster/watermark/wait?x=1', {
      minStamp: '900-0-node-b',
    }), 400, 'E_VALIDATION_FAILED');
    for (const body of [undefined, {}, { minStamp: 'bad' }, { minStamp: '900-0-node-b', timeoutMs: -1 }, { minStamp: '900-0-node-b', extra: 1 }]) {
      assertProblem(
        await call(node.base, 'POST', '/cluster/watermark/wait', body),
        400,
        'E_VALIDATION_FAILED',
      );
    }

    const expired = await call(node.base, 'POST', '/cluster/watermark/wait', {
      minStamp: '9000-0-node-b',
      timeoutMs: 0,
    });
    assertOk(expired);
    const expiredWait = resultsOf(expired)['wait'] as Record<string, unknown>;
    assert.equal(expiredWait['reached'], false);
    assert.equal(expiredWait['watermark'], '1000-0-node-a');

    const waiting = call(node.base, 'POST', '/cluster/watermark/wait', {
      minStamp: '3000-0-node-b',
      timeoutMs: 5000,
    });
    await sleep(30);
    const observe = await call(node.base, 'POST', '/cluster/clock/observe', {
      clock: '3000-0-node-b',
    });
    assertOk(observe);
    const waited = await waiting;
    assertOk(waited);
    const waitedWait = resultsOf(waited)['wait'] as Record<string, unknown>;
    assert.equal(waitedWait['reached'], true);
    assert.equal(waitedWait['watermark'], '3000-1-node-a');
    assert.ok(Number(waitedWait['waitedMs']) >= 10);
  } finally {
    await node.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('fleet replication observes the peer clock and pushed ingest clocks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-fleet-'));
  let physicalA = 1000;
  const nodeA = await startNode(join(root, 'a'), {
    clusterClock: { nodeId: 'node-a', now: () => physicalA },
  });
  const nodeB = await startNode(join(root, 'b'), {
    clusterClock: { nodeId: 'node-b', now: () => 1200 },
    replication: {
      sources: [{ id: 'node-a', baseUrl: nodeA.base }],
      intervalMs: null,
      now: () => BASE_MS,
    },
  });
  const nodeC = await startNode(join(root, 'c'));
  const nodeD = await startNode(join(root, 'd'), {
    clusterClock: { nodeId: 'node-d', now: () => 1200 },
    replication: {
      sources: [{ id: 'node-c', baseUrl: nodeC.base }],
      intervalMs: null,
      now: () => BASE_MS,
    },
  });
  try {
    const tick = await call(nodeB.base, 'POST', '/snapshots/fleet/replication/tick', {});
    assertOk(tick);
    const report = resultsOf(tick)['report'] as Record<string, unknown>;
    const sources = report['sources'] as Record<string, unknown>[];
    assert.equal(sources.length, 1);
    assert.equal((sources[0]!['activity'] as Record<string, unknown>)['ok'], true);
    assert.equal((sources[0]!['jobs'] as Record<string, unknown>)['ok'], true);

    const peerClock = resultsOf(await call(nodeA.base, 'GET', '/cluster/clock'))['clock'];
    assert.equal(typeof peerClock, 'string');
    assert.match(peerClock as string, /^1000-[0-9]+-node-a$/);
    const clockA = stamp(peerClock as string);
    assert.ok(clockA.counter >= 1);

    const watermarkB = resultsOf(await call(nodeB.base, 'GET', '/cluster/watermark'))['watermark'] as Record<string, unknown>;
    const peersB = watermarkB['peers'] as Record<string, unknown>[];
    assert.equal(peersB.length, 1);
    assert.equal(peersB[0]!['peerId'], 'node-a');
    assert.match(String(peersB[0]!['clock']), /^1000-[0-9]+-node-a$/);
    const observedA = stamp(String(peersB[0]!['clock']));
    assert.ok(compareClusterClockStamps(observedA, clockA) <= 0);
    assert.match(String(watermarkB['clock']), /^1200-[0-9]+-node-b$/);
    assert.equal(watermarkB['watermark'], watermarkB['clock']);

    const ingested = await call(nodeB.base, 'POST', '/snapshots/fleet/ingest', {
      source: 'node-a',
      activity: [],
      jobs: [],
      clock: '5000-9-node-a',
    });
    assertOk(ingested);
    const watermarkAfter = resultsOf(await call(nodeB.base, 'GET', '/cluster/watermark'))['watermark'] as Record<string, unknown>;
    assert.deepEqual(watermarkAfter, {
      nodeId: 'node-b',
      clock: '5000-10-node-b',
      watermark: '5000-10-node-b',
      peers: [{ peerId: 'node-a', clock: '5000-9-node-a' }],
    });

    assertProblem(
      await call(nodeB.base, 'POST', '/snapshots/fleet/ingest', {
        source: 'node-a',
        clock: 'bad',
      }),
      400,
      'E_VALIDATION_FAILED',
    );

    // A peer without a cluster clock answers 404 on /cluster/clock; replication still succeeds.
    const tickC = await call(nodeD.base, 'POST', '/snapshots/fleet/replication/tick', {});
    assertOk(tickC);
    const reportC = resultsOf(tickC)['report'] as Record<string, unknown>;
    const sourceC = (reportC['sources'] as Record<string, unknown>[])[0]!;
    assert.equal((sourceC['activity'] as Record<string, unknown>)['ok'], true);
    const watermarkD = resultsOf(await call(nodeD.base, 'GET', '/cluster/watermark'))['watermark'] as Record<string, unknown>;
    assert.deepEqual(watermarkD['peers'], []);
  } finally {
    await nodeA.close();
    await nodeB.close();
    await nodeC.close();
    await nodeD.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('fleet replication tolerates malformed peer clocks and unreachable peers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-cluster-fleet-bad-'));
  const observed: Array<{ sourceId: string; clock: string }> = [];
  const malformed = createServer((request, response) => {
    if (request.url === '/cluster/clock') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ results: { clock: 'not-a-stamp' } }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ code: 'E_NOT_FOUND', title: 'not found' }));
  });
  await new Promise<void>((resolve) => malformed.listen(0, '127.0.0.1', resolve));
  const address = malformed.address();
  assert.ok(address !== null && typeof address === 'object');
  const malformedBase = `http://127.0.0.1:${address.port}`;

  const validClock = createServer((request, response) => {
    if (request.url === '/cluster/clock') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ results: { clock: '1000-4-node-x' } }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ code: 'E_NOT_FOUND', title: 'not found' }));
  });
  await new Promise<void>((resolve) => validClock.listen(0, '127.0.0.1', resolve));
  const clockAddress = validClock.address();
  assert.ok(clockAddress !== null && typeof clockAddress === 'object');
  const validBase = `http://127.0.0.1:${clockAddress.port}`;

  try {
    const node = await startNode(join(root, 'node'), {
      clusterClock: { nodeId: 'node-a', now: () => 1000 },
      replication: {
        sources: [
          { id: 'bad-peer', baseUrl: malformedBase },
          { id: 'dead-peer', baseUrl: 'http://127.0.0.1:1' },
          { id: 'throwing-peer', baseUrl: validBase },
        ],
        intervalMs: null,
        now: () => BASE_MS,
        onRemoteClock: (sourceId, clock) => {
          observed.push({ sourceId, clock });
          throw new Error('observer failure must stay inside replication');
        },
      },
    });
    try {
      const tick = await call(node.base, 'POST', '/snapshots/fleet/replication/tick', {});
      assertOk(tick);
      const report = resultsOf(tick)['report'] as Record<string, unknown>;
      const sources = report['sources'] as Record<string, unknown>[];
      assert.equal(sources.length, 3);
      assert.equal((sources[0]!['activity'] as Record<string, unknown>)['ok'], false);
      assert.equal((sources[1]!['activity'] as Record<string, unknown>)['ok'], false);
      assert.equal((sources[2]!['activity'] as Record<string, unknown>)['ok'], false);
      assert.deepEqual(observed, [{ sourceId: 'throwing-peer', clock: '1000-4-node-x' }]);
      const watermark = resultsOf(await call(node.base, 'GET', '/cluster/watermark'))['watermark'] as Record<string, unknown>;
      assert.deepEqual(watermark['peers'], [
        { peerId: 'throwing-peer', clock: '1000-4-node-x' },
      ]);
    } finally {
      await node.close();
    }

    const direct = parseStorageFleetReplicationOptions({
      sources: [{ id: 'node-a', baseUrl: 'http://127.0.0.1:9' }],
      intervalMs: null,
      onRemoteClock: () => {
        throw new Error('observer failure must stay inside ingestion');
      },
    });
    assert.ok(direct !== null);
    assert.equal(typeof direct.onRemoteClock, 'function');
    const replicator = new StorageFleetReplicator({ ...direct, stateFile: null });
    const ingested = replicator.ingest({
      source: 'node-a',
      activity: [],
      jobs: [],
      clock: '1000-0-node-a',
    });
    assert.equal(ingested.source, 'node-a');

    expectConfigError(
      () =>
        parseStorageFleetReplicationOptions({
          sources: [{ id: 'node-a', baseUrl: 'http://127.0.0.1:9' }],
          onRemoteClock: 'nope',
        }),
      'storageFleetReplication.onRemoteClock',
    );

    const parsedIngest = parseStorageFleetIngestBody({
      source: 'node-a',
      clock: '1000-0-node-a',
    });
    assert.equal(parsedIngest.clock, '1000-0-node-a');
    const parsedWithoutClock = parseStorageFleetIngestBody({ source: 'node-a' });
    assert.equal(parsedWithoutClock.clock, null);
    assertValidation(() =>
      parseStorageFleetIngestBody({ source: 'node-a', clock: 'bad' }),
    );
  } finally {
    await new Promise<void>((resolve) => malformed.close(() => resolve()));
    await new Promise<void>((resolve) => validClock.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
