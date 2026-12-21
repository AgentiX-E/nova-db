import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHLC, hlcToKey } from '@agentix-e/db-federation';
import type { FederationConfig, FederationEnvelope } from '@agentix-e/novadb-specs';
import { NovaError } from '@agentix-e/novadb-node';
import {
  ClusterNode,
  type AppliedOutcome,
  type ClusterNodeConfig,
  type RaftConfig,
  type RaftKvLogEntry,
  type RaftLogEntry,
} from '@agentix-e/novadb-cluster';
import {
  FederationRuntime,
  cdcChangeDigest,
  cdcWatermarkKey,
  createEntryEnvelope,
  createFederationExtension,
  createRepairEnvelope,
  emptyInboxState,
  parseFederationConfig,
  parseInboxState,
  sha256Hex,
  valueDigest,
  type CdcWatermarkEntry,
} from '../src/index.ts';

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 150,
  heartbeatIntervalMs: 30,
  leaseDurationMs: 100,
  rpcTimeoutMs: 300,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 10,
};

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function stampAt(wall: number, logical = 0, node = 'm1'): string {
  return hlcToKey(makeHLC(BigInt(wall), logical, node));
}

function applied(index: number, ok = true): AppliedOutcome {
  return { ok, value: null, previous: null, applied: index, term: 1, duplicate: false };
}

function envEntry(
  origin: string,
  index: number,
  command: RaftKvLogEntry['command'],
  stamp: string,
): FederationEnvelope {
  return createEntryEnvelope(origin, '1', { index, term: 1, command }, applied(index), stamp);
}

function isCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof NovaError && error.code === code;
}

interface Harness {
  readonly runtime: FederationRuntime;
  readonly proposed: Array<{
    readonly groupId: string;
    readonly command: RaftKvLogEntry['command'];
    readonly requestId: string | undefined;
  }>;
  readonly kv: Record<string, string>;
  readonly dir: string;
}

function makeRuntime(dir: string, extra: Partial<FederationConfig> = {}): Harness {
  const config = parseFederationConfig({
    clusterId: 'home',
    authToken: 'home-secret',
    peers: [{ clusterId: 'm1', url: 'http://127.0.0.1:1', authToken: 'mirror-secret' }],
    allow: ['m1', 'm2'],
    buckets: 2,
    timeoutMs: 100,
    maxAttempts: 2,
    batchSize: 2,
    dispatchIntervalMs: 600000,
    antiEntropyIntervalMs: 600000,
    ...extra,
  });
  const proposed: Harness['proposed'] = [];
  const kv: Record<string, string> = {};
  let commitIndex = 1;
  const runtime = new FederationRuntime({
    config,
    groups: ['1'],
    dataDir: dir,
    propose: (groupId, command, options) => {
      proposed.push({ groupId, command, requestId: options.requestId });
      if (command.op === 'SET') kv[command.key] = command.value;
      if (command.op === 'DELETE') delete kv[command.key];
      commitIndex += 1;
      return Promise.resolve({
        ok: true,
        key: 'k',
        value: 'v',
        previous: null,
        applied: commitIndex,
        term: 1,
        fencingToken: `1:${commitIndex}`,
        duplicate: false,
      });
    },
    dump: () => ({
      groupId: '1',
      nodeId: 'h1',
      role: 'leader',
      term: 1,
      appliedIndex: commitIndex,
      commitIndex,
      digest: 'd',
      kv: { ...kv },
    }),
  });
  return { runtime, proposed, kv, dir };
}

function watermarkList(harness: Harness): Array<[string, string, string]> {
  return harness.runtime
    .cdcWatermarks()
    .watermarks.map((record) => [record.dc, record.uri, record.watermark]);
}

test('CDC (dc, uri, watermark) dedup admits, duplicates, stales, conflicts and persists across reload', async () => {
  const dir = tempDir('novadb-fed-cdc-');
  try {
    const harness = makeRuntime(dir);
    const { runtime, proposed } = harness;

    const noop = createEntryEnvelope(
      'm1',
      '1',
      { index: 1, term: 1, command: { op: 'NOOP' } },
      applied(1),
      stampAt(500, 0, 'm1'),
    );
    assert.deepEqual(
      await runtime.ingest({ origin: 'm1', envelopes: [noop] }),
      {
        origin: 'm1',
        applied: 1,
        duplicates: 0,
        stale: 0,
        results: [{ id: 'entry:m1:1:1', outcome: 'applied' }],
      },
    );
    assert.deepEqual(runtime.cdcWatermarks(), { origin: 'home', tracked: 0, watermarks: [] });
    assert.equal(runtime.status().cdc.tracked, 0);

    const first = envEntry('m1', 2, { op: 'SET', key: 'k', value: 'v' }, stampAt(1000, 0, 'm1'));
    const second = envEntry('m1', 3, { op: 'SET', key: 'a', value: 'x' }, stampAt(1100, 0, 'm1'));
    const third = envEntry('m2', 4, { op: 'SET', key: 'z', value: 'y' }, stampAt(1200, 0, 'm2'));
    const appliedBatch = await runtime.ingest({ origin: 'm1', envelopes: [first, second] });
    assert.equal(appliedBatch.applied, 2);
    assert.equal((await runtime.ingest({ origin: 'm2', envelopes: [third] })).applied, 1);
    assert.equal(runtime.status().cdc.tracked, 3);
    assert.deepEqual(watermarkList(harness), [
      ['m1', 'novadb://1/a', stampAt(1100, 0, 'm1')],
      ['m1', 'novadb://1/k', stampAt(1000, 0, 'm1')],
      ['m2', 'novadb://1/z', stampAt(1200, 0, 'm2')],
    ]);
    const kRecord = runtime
      .cdcWatermarks()
      .watermarks.find((record) => record.dc === 'm1' && record.uri === 'novadb://1/k');
    assert.deepEqual(kRecord, {
      dc: 'm1',
      uri: 'novadb://1/k',
      watermark: stampAt(1000, 0, 'm1'),
      digest: cdcChangeDigest('m1', 'novadb://1/k', stampAt(1000, 0, 'm1'), 'SET', 'v'),
    });

    const duplicate = createRepairEnvelope(
      'm1',
      '1',
      'SET',
      'k',
      'v',
      2,
      1,
      stampAt(1000, 0, 'm1'),
    );
    const duplicateReply = await runtime.ingest({ origin: 'm1', envelopes: [duplicate] });
    assert.equal(duplicateReply.duplicates, 1);
    assert.equal(duplicateReply.results[0]?.outcome, 'duplicate');
    assert.equal(proposed.length, 3);

    const stale = createRepairEnvelope(
      'm1',
      '1',
      'SET',
      'k',
      'ignored',
      1,
      1,
      stampAt(900, 0, 'm1'),
    );
    const staleReply = await runtime.ingest({ origin: 'm1', envelopes: [stale] });
    assert.equal(staleReply.stale, 1);
    assert.equal(staleReply.results[0]?.outcome, 'stale');
    assert.equal(proposed.length, 3);

    const conflicting = envEntry(
      'm1',
      11,
      { op: 'SET', key: 'k', value: 'evil' },
      stampAt(1000, 0, 'm1'),
    );
    await assert.rejects(
      () => runtime.ingest({ origin: 'm1', envelopes: [conflicting] }),
      isCode('E_FEDERATION_CDC_CONFLICT'),
    );
    assert.deepEqual(watermarkList(harness), [
      ['m1', 'novadb://1/a', stampAt(1100, 0, 'm1')],
      ['m1', 'novadb://1/k', stampAt(1000, 0, 'm1')],
      ['m2', 'novadb://1/z', stampAt(1200, 0, 'm2')],
    ]);
    let lower = '';
    let upper = '';
    for (let index = 0; lower.length === 0 || upper.length === 0; index += 1) {
      const candidate = `tie-${index}`;
      if (valueDigest(candidate) < valueDigest('v')) lower = candidate;
      else upper = candidate;
    }
    const losingRepair = createRepairEnvelope(
      'm1',
      '1',
      'SET',
      'k',
      lower,
      3,
      1,
      stampAt(1000, 0, 'm1'),
    );
    const losingReply = await runtime.ingest({ origin: 'm1', envelopes: [losingRepair] });
    assert.equal(losingReply.stale, 1);
    assert.equal(proposed.length, 3);
    const winningRepair = createRepairEnvelope(
      'm1',
      '1',
      'SET',
      'k',
      upper,
      4,
      1,
      stampAt(1000, 0, 'm1'),
    );
    const winningReply = await runtime.ingest({ origin: 'm1', envelopes: [winningRepair] });
    assert.equal(winningReply.applied, 1);
    assert.equal(proposed.length, 4);
    const ties = runtime
      .cdcWatermarks()
      .watermarks.find((record) => record.dc === 'm1' && record.uri === 'novadb://1/k');
    assert.equal(
      ties?.digest,
      cdcChangeDigest('m1', 'novadb://1/k', stampAt(1000, 0, 'm1'), 'SET', upper),
    );

    const higher = envEntry('m1', 9, { op: 'SET', key: 'k', value: 'v3' }, stampAt(10000, 0, 'm1'));
    assert.equal((await runtime.ingest({ origin: 'm1', envelopes: [higher] })).applied, 1);
    assert.equal(proposed.length, 5);
    assert.deepEqual(watermarkList(harness), [
      ['m1', 'novadb://1/a', stampAt(1100, 0, 'm1')],
      ['m1', 'novadb://1/k', stampAt(10000, 0, 'm1')],
      ['m2', 'novadb://1/z', stampAt(1200, 0, 'm2')],
    ]);
    const updated = runtime
      .cdcWatermarks()
      .watermarks.find((record) => record.dc === 'm1' && record.uri === 'novadb://1/k');
    assert.equal(
      updated?.digest,
      cdcChangeDigest('m1', 'novadb://1/k', stampAt(10000, 0, 'm1'), 'SET', 'v3'),
    );

    const removed = envEntry('m1', 10, { op: 'DELETE', key: 'k' }, stampAt(11000, 0, 'm1'));
    assert.equal((await runtime.ingest({ origin: 'm1', envelopes: [removed] })).applied, 1);
    const tombstoned = runtime
      .cdcWatermarks()
      .watermarks.find((record) => record.dc === 'm1' && record.uri === 'novadb://1/k');
    assert.deepEqual(tombstoned, {
      dc: 'm1',
      uri: 'novadb://1/k',
      watermark: stampAt(11000, 0, 'm1'),
      digest: cdcChangeDigest('m1', 'novadb://1/k', stampAt(11000, 0, 'm1'), 'DELETE', null),
    });

    const stored = parseInboxState(
      JSON.parse(readFileSync(join(dir, 'federation', 'inbox.json'), 'utf8')) as unknown,
    );
    assert.equal(
      stored.cdcWatermarks[cdcWatermarkKey('m1', 'novadb://1/k')]?.watermark,
      stampAt(11000, 0, 'm1'),
    );
    await runtime.stop();

    const reloaded = makeRuntime(dir);
    assert.deepEqual(reloaded.runtime.cdcWatermarks(), {
      origin: 'home',
      tracked: 3,
      watermarks: [
        {
          dc: 'm1',
          uri: 'novadb://1/a',
          watermark: stampAt(1100, 0, 'm1'),
          digest: cdcChangeDigest('m1', 'novadb://1/a', stampAt(1100, 0, 'm1'), 'SET', 'x'),
        },
        {
          dc: 'm1',
          uri: 'novadb://1/k',
          watermark: stampAt(11000, 0, 'm1'),
          digest: cdcChangeDigest('m1', 'novadb://1/k', stampAt(11000, 0, 'm1'), 'DELETE', null),
        },
        {
          dc: 'm2',
          uri: 'novadb://1/z',
          watermark: stampAt(1200, 0, 'm2'),
          digest: cdcChangeDigest('m2', 'novadb://1/z', stampAt(1200, 0, 'm2'), 'SET', 'y'),
        },
      ],
    });
    assert.equal(reloaded.runtime.status().cdc.tracked, 3);
    await reloaded.runtime.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reapplied repairs bypass CDC duplicate dedup while the recorded watermark keeps its digest', async () => {
  const dir = tempDir('novadb-fed-cdc-repair-');
  try {
    const harness = makeRuntime(dir);
    const { runtime, proposed, kv } = harness;
    const repair = createRepairEnvelope(
      'm1',
      '1',
      'SET',
      'k',
      'v',
      5,
      1,
      stampAt(2000, 0, 'm1'),
    );
    const first = await runtime.ingest({ origin: 'm1', envelopes: [repair] });
    assert.equal(first.applied, 1);
    assert.equal(proposed.length, 1);
    assert.equal(proposed[0]?.requestId, `fed-ae:m1:1:k:5:${repair.digest}`);

    kv['k'] = 'drifted';
    const replay = await runtime.ingest({ origin: 'm1', envelopes: [repair] });
    assert.equal(replay.applied, 1);
    assert.equal(replay.results[0]?.outcome, 'applied');
    assert.equal(proposed.length, 2);
    assert.match(proposed[1]?.requestId ?? '', /^fed-ae:m1:1:k:5:[0-9a-f]{64}:r\d+$/);
    assert.equal(kv['k'], 'v');

    const settled = await runtime.ingest({ origin: 'm1', envelopes: [repair] });
    assert.equal(settled.duplicates, 1);
    assert.equal(proposed.length, 2);
    const record = runtime
      .cdcWatermarks()
      .watermarks.find((item) => item.dc === 'm1' && item.uri === 'novadb://1/k');
    assert.deepEqual(record, {
      dc: 'm1',
      uri: 'novadb://1/k',
      watermark: stampAt(2000, 0, 'm1'),
      digest: cdcChangeDigest('m1', 'novadb://1/k', stampAt(2000, 0, 'm1'), 'SET', 'v'),
    });
    await runtime.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('seeded log positions with mismatched digests are rejected before CDC dedup', async () => {
  const dir = tempDir('novadb-fed-cdc-pos-');
  try {
    mkdirFederation(dir);
    const seeded = {
      ...emptyInboxState(),
      positions: { 'm1:1:7': { groupId: '1', digest: sha256Hex('tampered') } },
    };
    writeFileSync(join(dir, 'federation', 'inbox.json'), `${JSON.stringify(seeded)}\n`, 'utf8');
    const harness = makeRuntime(dir);
    const envelope = envEntry('m1', 7, { op: 'SET', key: 'k', value: 'v' }, stampAt(3000, 0, 'm1'));
    await assert.rejects(
      () => harness.runtime.ingest({ origin: 'm1', envelopes: [envelope] }),
      isCode('E_FEDERATION_ENVELOPE_CONFLICT'),
    );
    assert.equal(harness.proposed.length, 0);
    assert.equal(harness.runtime.status().cdc.tracked, 0);
    await harness.runtime.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mkdirFederation(dir: string): void {
  mkdirSync(join(dir, 'federation'), { recursive: true });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition was not met before timeout');
}

test('cluster node serves the persisted CDC watermark ledger over the federation route', async () => {
  const dir = tempDir('novadb-fed-cdc-node-');
  const config: Omit<ClusterNodeConfig, 'federation'> & { federation: FederationConfig } = {
    nodeId: 'c1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 500,
    federation: {
      clusterId: 'home',
      authToken: 'fed-secret',
      peers: [{ clusterId: 'm1', url: 'http://127.0.0.1:1', authToken: 'mirror-secret' }],
      allow: ['m1'],
      buckets: 2,
      dispatchIntervalMs: 600000,
      antiEntropyIntervalMs: 600000,
    },
  };
  const { federation, ...rest } = config;
  const node = new ClusterNode({ ...rest, federation: createFederationExtension(federation) });
  const address = await node.start();
  const base = `http://127.0.0.1:${address.httpPort}`;
  try {
    await waitFor(async () => {
      const reply = await fetch(`${base}/control/cluster/groups/1/leader`);
      if (reply.status !== 200) return false;
      const body = (await reply.json()) as { results?: { leader?: { leaderId?: string } } };
      return body.results?.leader?.leaderId === 'c1';
    });
    const envelope = envEntry('m1', 2, { op: 'SET', key: 'k', value: 'v' }, stampAt(1000, 0, 'm1'));
    const ingest = await fetch(`${base}/federation/envelopes`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer fed-secret',
        'x-novadb-federation': '1',
      },
      body: JSON.stringify({ origin: 'm1', envelopes: [envelope] }),
    });
    assert.equal(ingest.status, 200);
    const denied = await fetch(`${base}/federation/cdc`);
    assert.equal(denied.status, 401);
    const reply = await fetch(`${base}/federation/cdc`, {
      headers: { authorization: 'Bearer fed-secret', 'x-novadb-federation': '1' },
    });
    assert.equal(reply.status, 200);
    const body = (await reply.json()) as { results: { origin: string; tracked: number; watermarks: CdcWatermarkEntry[] } };
    assert.deepEqual(body.results, {
      origin: 'home',
      tracked: 1,
      watermarks: [
        {
          dc: 'm1',
          uri: 'novadb://1/k',
          watermark: stampAt(1000, 0, 'm1'),
          digest: cdcChangeDigest('m1', 'novadb://1/k', stampAt(1000, 0, 'm1'), 'SET', 'v'),
        },
      ],
    });
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resource log entries stay out of KV federation envelopes and outbox links', () => {
  const dir = tempDir('novadb-fed-resource-');
  try {
    const harness = makeRuntime(dir);
    const resourceEntry: RaftLogEntry = {
      index: 4,
      term: 1,
      resource: { lsn: 1, epoch: 'replicated', mutations: [] },
    };
    const envelope = createEntryEnvelope('home', '1', resourceEntry, applied(4), stampAt(2000));
    assert.equal(envelope.op, 'NOOP');
    assert.equal(envelope.key, '');
    assert.equal(envelope.version, 4);
    assert.equal(envelope.fencingToken, '1:4');
    harness.runtime.recordApplied('1', resourceEntry, applied(4));
    assert.equal(harness.runtime.status().peers[0]?.pending, 0);
    assert.equal(harness.runtime.status().cdc.tracked, 0);
    harness.runtime.recordApplied(
      '1',
      { index: 5, term: 1, command: { op: 'SET', key: 'k', value: 'v' } },
      applied(5),
    );
    assert.equal(harness.runtime.status().peers[0]?.pending, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
