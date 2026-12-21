import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClusterError, ClusterErrorCode } from '@agentix-e/db-cluster';
import { Engine, NovaError, type EngineLimits } from '@agentix-e/novadb-node';
import {
  ClusterConfigError,
  DEFAULT_RAFT_CONFIG,
  KvReplica,
  RaftGroup,
  errorMessageOf,
  mapLeaderId,
  mapRaftFailure,
  mapRole,
  parseFencingToken,
  isKvLogEntry,
  parseRaftConfig,
  type RaftConfig,
  type RaftLogEntry,
} from '../src/raft.ts';
import { assignNodeNumbers, ClusterRaftTransport } from '../src/raft-transport.ts';
import {
  ClusterStateError,
  decodeSnapshotPayload,
  emptyKvState,
  encodeSnapshotPayload,
  replicaDigest,
  serializeKvState,
  stateDigest,
  type AppliedOutcome,
} from '../src/state.ts';

const SNAPSHOT_LIMITS: EngineLimits = {
  maxItemBytes: 1024,
  maxBatchItems: 10,
  defaultPageSize: 10,
  maxPageSize: 100,
};

function emptyEngineSnapshot() {
  return Engine.openReplica({ limits: SNAPSHOT_LIMITS }).exportReplicaSnapshot();
}

function emptyReplicaDigest(): string {
  return replicaDigest(emptyKvState(), emptyEngineSnapshot());
}

function emptyReplicaBytes(): number {
  return (
    Buffer.byteLength(serializeKvState(emptyKvState()), 'utf8') +
    Buffer.byteLength(JSON.stringify(emptyEngineSnapshot()), 'utf8')
  );
}

const TEST_CONFIG: Partial<RaftConfig> = {
  electionTimeoutMs: 150,
  heartbeatIntervalMs: 30,
  leaseDurationMs: 80,
  rpcTimeoutMs: 100,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 10,
};

type AppliedCallback = (entry: RaftLogEntry, outcome: AppliedOutcome) => void;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-cluster-raft-'));
}

function isNova(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof NovaError && error.code === code;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error('condition was not met before timeout');
}

type LocalPayload = Record<string, unknown>;

function applyEntry(
  index: number,
  term: number,
  payload: LocalPayload,
): { index: number; term: number; command: string; data: string } {
  return {
    index,
    term,
    command: 'exec',
    data: JSON.stringify(payload),
  };
}

interface HarnessNode {
  readonly id: string;
  readonly group: RaftGroup;
  readonly dir: string;
  readonly transport: ClusterRaftTransport;
}

interface HarnessOptions {
  readonly ids?: readonly string[];
  readonly config?: Partial<RaftConfig>;
  readonly dirs?: Map<string, string>;
  readonly onApplied?: (nodeId: string) => AppliedCallback;
}

interface Harness {
  readonly ids: readonly string[];
  readonly nodes: Map<string, HarnessNode>;
  readonly dirs: Map<string, string>;
  readonly blocked: Set<string>;
  startAll(): Promise<void>;
  restart(id: string): Promise<HarnessNode>;
  partition(a: string, b: string): void;
  heal(): void;
  cleanup(): Promise<void>;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const ids = options.ids ?? ['n1', 'n2', 'n3'];
  const identity = assignNodeNumbers(ids);
  const config = parseRaftConfig(options.config ?? TEST_CONFIG);
  const dirs = options.dirs ?? new Map<string, string>();
  const nodes = new Map<string, HarnessNode>();
  const transports = new Map<string, ClusterRaftTransport>();
  const blocked = new Set<string>();

  const build = (id: string): HarnessNode => {
    let dir = dirs.get(id);
    if (dir === undefined) {
      dir = tempDir();
      dirs.set(id, dir);
    }
    const handler = options.onApplied?.(id);
    const transport = new ClusterRaftTransport({
      identity,
      nodeId: id,
      isPartitioned: (_groupId, peerId) => blocked.has(`${id}>${peerId}`),
      sendFrame: async (peerId, message) => {
        if (blocked.has(`${id}>${peerId}`)) {
          throw new Error(`partitioned ${id}->${peerId}`);
        }
        const target = transports.get(peerId);
        if (target === undefined) throw new Error(`peer ${peerId} unavailable`);
        await Promise.resolve();
        target.deliver(id, message);
      },
    });
    transports.set(id, transport);
    const group = new RaftGroup({
      groupId: '1',
      nodeId: id,
      members: ids,
      dataDir: dir,
      config,
      transport,
      onApplied: handler,
    });
    return { id, group, dir, transport };
  };

  for (const id of ids) nodes.set(id, build(id));

  return {
    ids,
    nodes,
    dirs,
    blocked,
    async startAll() {
      for (const id of ids) await (nodes.get(id) as HarnessNode).group.start();
    },
    async restart(id) {
      const existing = nodes.get(id);
      if (existing !== undefined) await existing.group.stop();
      const next = build(id);
      nodes.set(id, next);
      await next.group.start();
      return next;
    },
    partition(a, b) {
      blocked.add(`${a}>${b}`);
      blocked.add(`${b}>${a}`);
    },
    heal() {
      blocked.clear();
    },
    async cleanup() {
      for (const node of nodes.values()) {
        try {
          await node.group.stop();
        } catch {
          // Best-effort cleanup of already stopped test groups.
        }
      }
      for (const dir of dirs.values()) rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function waitForLeader(harness: Pick<Harness, 'nodes' | 'ids'>): Promise<HarnessNode> {
  let found: HarnessNode | null = null;
  await waitFor(() => {
    const leaders = harness.ids
      .map((id) => harness.nodes.get(id) as HarnessNode)
      .filter((node) => node.group.role === 'leader');
    if (leaders.length !== 1) return false;
    found = leaders[0] as HarnessNode;
    return true;
  }, 6000);
  return found as unknown as HarnessNode;
}

function singleNode(options: { readonly onApplied?: AppliedCallback } = {}): {
  readonly dir: string;
  readonly group: RaftGroup;
  readonly transport: ClusterRaftTransport;
} {
  const dir = tempDir();
  const transport = new ClusterRaftTransport({
    identity: assignNodeNumbers(['solo']),
    nodeId: 'solo',
    sendFrame: () => undefined,
  });
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'solo',
    members: ['solo'],
    dataDir: dir,
    config: parseRaftConfig(TEST_CONFIG),
    transport,
    onApplied: options.onApplied,
  });
  return { dir, group, transport };
}

test('raft configuration and fencing token parsers enforce every bound', () => {
  assert.equal(DEFAULT_RAFT_CONFIG.electionTimeoutMs, 600);
  const defaults = parseRaftConfig(undefined);
  assert.deepEqual(defaults, DEFAULT_RAFT_CONFIG);
  assert.equal(Object.isFrozen(defaults), true);
  const custom = parseRaftConfig({
    electionTimeoutMs: 200,
    heartbeatIntervalMs: 20,
    rpcTimeoutMs: 50,
    leaseDurationMs: 40,
    snapshotThresholdEntries: 5,
    tickIntervalMs: 5,
  });
  assert.equal(custom.snapshotThresholdEntries, 5);
  assert.equal(custom.tickIntervalMs, 5);

  const invalid: unknown[] = [
    { electionTimeoutMs: 19 },
    { electionTimeoutMs: 60_001 },
    { electionTimeoutMs: 1.5 },
    { electionTimeoutMs: '10' },
    { heartbeatIntervalMs: 4 },
    { heartbeatIntervalMs: 10_001 },
    { heartbeatIntervalMs: 1.5 },
    { rpcTimeoutMs: 4 },
    { rpcTimeoutMs: 60_001 },
    { rpcTimeoutMs: 1.5 },
    { leaseDurationMs: 0 },
    { leaseDurationMs: 60_001 },
    { leaseDurationMs: 1.5 },
    { snapshotThresholdEntries: 0 },
    { snapshotThresholdEntries: 1_000_001 },
    { snapshotThresholdEntries: 1.5 },
    { tickIntervalMs: 0 },
    { tickIntervalMs: 10_001 },
    { tickIntervalMs: 1.5 },
    { electionTimeoutMs: 100, heartbeatIntervalMs: 60 },
    { electionTimeoutMs: 100, heartbeatIntervalMs: 20, leaseDurationMs: 100 },
  ];
  for (const candidate of invalid) {
    assert.throws(
      () => parseRaftConfig(candidate as Partial<RaftConfig>),
      (error: unknown) => error instanceof ClusterConfigError,
    );
  }

  assert.deepEqual(parseFencingToken('1:0'), { term: 1, index: 0 });
  assert.deepEqual(parseFencingToken('42:9007199254740991'), {
    term: 42,
    index: 9007199254740991,
  });
  for (const token of [
    '',
    '1',
    '1:',
    ':1',
    '0:1',
    '-1:2',
    '1:-2',
    'a:b',
    '1:2:3',
    ' 1:2',
    '1:2 ',
    '1.5:2',
    '9007199254740992:1',
    '1:9007199254740992',
  ]) {
    assert.equal(parseFencingToken(token), null, token);
  }
});

test('raft role, leader, failure and message mappings normalize every input class', () => {
  assert.equal(mapRole('Follower'), 'follower');
  assert.equal(mapRole('Candidate'), 'candidate');
  assert.equal(mapRole('precandidate'), 'candidate');
  assert.equal(mapRole('Leader'), 'leader');
  assert.equal(mapRole('unknown'), 'follower');

  const identity = assignNodeNumbers(['n1', 'n2']);
  assert.equal(mapLeaderId(identity, null), null);
  assert.equal(mapLeaderId(identity, 1), 'n1');
  assert.equal(mapLeaderId(identity, '2'), 'n2');
  assert.equal(mapLeaderId(identity, 9), null);
  assert.equal(mapLeaderId(identity, Number.NaN), null);
  assert.equal(mapLeaderId(identity, 1.5), null);

  const passthrough = new NovaError('E_NO_QUORUM', 'already mapped', { groupId: '1' });
  assert.equal(mapRaftFailure(passthrough, '1'), passthrough);
  const notLeader = mapRaftFailure(new ClusterError('leader moved', ClusterErrorCode.NOT_LEADER), '7');
  assert.equal(notLeader.code, 'E_NOT_LEADER');
  assert.equal(notLeader.detail, 'leader moved');
  assert.equal(notLeader.context?.['groupId'], '7');
  const otherClusterError = mapRaftFailure(
    new ClusterError('stopped', ClusterErrorCode.INTERNAL_ERROR),
    '7',
  );
  assert.equal(otherClusterError.code, 'E_NO_QUORUM');
  assert.equal(otherClusterError.detail, 'stopped');
  const plainError = mapRaftFailure(new Error('plain failure'), '7');
  assert.equal(plainError.code, 'E_NO_QUORUM');
  assert.equal(plainError.detail, 'plain failure');
  const opaqueFailure = mapRaftFailure('opaque failure', '7');
  assert.equal(opaqueFailure.code, 'E_NO_QUORUM');
  assert.equal(opaqueFailure.detail, 'raft operation failed');

  assert.equal(errorMessageOf(new Error('boom'), 'fallback'), 'boom');
  assert.equal(errorMessageOf(undefined, 'fallback'), 'fallback');
  assert.equal(errorMessageOf(42, 'fallback'), 'fallback');
});

test('deterministic kv replica applies entries, snapshots, restores and bounds outcome history', async () => {
  const applied: Array<{ readonly entry: unknown; readonly outcome: unknown }> = [];
  const replica = new KvReplica(7, (entry, outcome) => {
    applied.push({ entry, outcome });
  });
  assert.equal(replica.shardId(), 7);
  assert.equal(replica.lastAppliedIndex(), 0);
  assert.equal(await replica.getAppliedIndex(), 0);
  assert.deepEqual(replica.state(), emptyKvState());
  assert.equal(replica.value('missing'), null);
  assert.equal(replica.digest(), emptyReplicaDigest());
  assert.equal(replica.cachedOutcome('missing'), undefined);
  assert.equal(replica.outcomeAt(1), undefined);
  assert.throws(
    () => replica.requireOutcome(1),
    (error: unknown) =>
      isNova('E_INTERNAL')(error) && (error as NovaError).context?.['groupId'] === '7',
  );
  assert.equal(await replica.dataSize(), emptyReplicaBytes());

  await replica.apply(
    applyEntry(1, 1, {
      command: { op: 'SET', key: 'k', value: 'v' },
      requestId: 'r1',
    }),
  );
  assert.equal(replica.lastAppliedIndex(), 1);
  assert.equal(await replica.getAppliedIndex(), 1);
  assert.equal(replica.value('k'), 'v');
  assert.equal(replica.cachedOutcome('r1')?.value, 'v');
  assert.deepEqual(applied[0]?.entry, {
    index: 1,
    term: 1,
    command: { op: 'SET', key: 'k', value: 'v' },
    requestId: 'r1',
  });
  assert.deepEqual(replica.outcomeAt(1), {
    ok: true,
    value: 'v',
    previous: null,
    applied: 1,
    term: 1,
    duplicate: false,
  });
  assert.deepEqual(replica.requireOutcome(1), replica.outcomeAt(1));

  await replica.apply({
    index: 2,
    term: 1,
    command: 'exec',
    data: Buffer.from(JSON.stringify({ command: { op: 'DELETE', key: 'k' } }), 'utf8'),
  });
  assert.equal(replica.value('k'), null);
  assert.deepEqual(applied[1]?.entry, {
    index: 2,
    term: 1,
    command: { op: 'DELETE', key: 'k' },
  });

  await replica.apply(
    applyEntry(3, 2, {
      command: { op: 'SET', key: 'other', value: 'x' },
      requestId: 'r1',
    }),
  );
  assert.equal(replica.value('other'), null);
  assert.deepEqual(replica.outcomeAt(3), {
    ok: true,
    value: 'v',
    previous: null,
    applied: 1,
    term: 1,
    duplicate: true,
  });

  await replica.apply(applyEntry(4, 2, { command: { op: 'NOOP' } }));
  assert.equal(replica.lastAppliedIndex(), 4);
  assert.equal(
    await replica.dataSize(),
    Buffer.byteLength(serializeKvState(replica.state()), 'utf8') +
      Buffer.byteLength(JSON.stringify(replica.engine().exportReplicaSnapshot()), 'utf8'),
  );

  const snapshot = await replica.snapshot(9);
  const decoded = decodeSnapshotPayload(snapshot);
  assert.equal(decoded.boundaryIndex, 9);
  assert.equal(decoded.digest, replica.digest());
  assert.deepEqual(decoded.state, replica.state());

  const restored = new KvReplica(7, undefined);
  await restored.restore(encodeSnapshotPayload(replica.state(), replica.engine().exportReplicaSnapshot(), 4));
  assert.equal(restored.lastAppliedIndex(), 4);
  assert.deepEqual(restored.state(), replica.state());
  assert.equal(restored.outcomeAt(1), undefined);
  assert.equal(restored.cachedOutcome('r1')?.applied, 1);
  assert.equal(decodeSnapshotPayload(await restored.snapshot()).boundaryIndex, 4);

  const badPayloads: unknown[] = [
    { command: { op: 'SET', key: '' } },
    { command: { op: 'BOGUS' } },
  ];
  for (const payload of badPayloads) {
    await assert.rejects(
      () =>
        replica.apply({
          index: 5,
          term: 2,
          command: 'exec',
          data: JSON.stringify(payload),
        }),
      ClusterStateError,
    );
  }
  await assert.rejects(
    () => replica.apply({ index: 5, term: 2, command: 'exec', data: '{broken' }),
    (error: unknown) => error instanceof ClusterStateError && /not valid JSON/.test(error.message),
  );
  await assert.rejects(
    () => restored.restore(Buffer.from('broken', 'utf8')),
    ClusterStateError,
  );

  const bounded = new KvReplica(1, undefined);
  for (let index = 1; index <= 8193; index += 1) {
    await bounded.apply(applyEntry(index, 1, { command: { op: 'NOOP' } }));
  }
  assert.equal(bounded.outcomeAt(1), undefined);
  assert.ok(bounded.outcomeAt(2) !== undefined);
  assert.ok(bounded.outcomeAt(8193) !== undefined);
  assert.equal(bounded.lastAppliedIndex(), 8193);
});

test('raft group rejects invalid construction and reports unstarted state', async () => {
  const dir = tempDir();
  const transport = new ClusterRaftTransport({
    identity: assignNodeNumbers(['n1', 'n2']),
    nodeId: 'n1',
    sendFrame: () => undefined,
  });
  const config = parseRaftConfig(TEST_CONFIG);
  assert.throws(
    () =>
      new RaftGroup({
        groupId: '1',
        nodeId: 'n1',
        members: ['n2'],
        dataDir: dir,
        config,
        transport,
      }),
    (error: unknown) => error instanceof ClusterStateError && /must include the local node/.test(error.message),
  );
  for (const groupId of ['0', 'x', '-1', '01']) {
    assert.throws(
      () =>
        new RaftGroup({
          groupId,
          nodeId: 'n1',
          members: ['n1', 'n2'],
          dataDir: dir,
          config,
          transport,
        }),
      (error: unknown) => error instanceof ClusterConfigError && /positive integer/.test(error.message),
    );
  }
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'n1',
    members: ['n1', 'n2'],
    dataDir: dir,
    config,
    transport,
  });
  assert.equal(group.role, 'follower');
  assert.equal(group.term, 0);
  assert.equal(group.leaderId, null);
  assert.equal(group.commitIndex, 0);
  assert.equal(group.appliedIndex, 0);
  assert.equal(group.snapshotIndex, 0);
  assert.equal(group.lastLogIndex, 0);
  assert.equal(group.leaseUntilMs, 0);
  assert.equal(group.localValue('missing'), null);
  assert.deepEqual(group.kvState(), emptyKvState());
  assert.equal(group.stateDigest(), emptyReplicaDigest());
  assert.deepEqual(group.status(), {
    groupId: '1',
    nodeId: 'n1',
    role: 'follower',
    leaderId: null,
    term: 0,
    commitIndex: 0,
    appliedIndex: 0,
    lastLogIndex: 0,
    snapshotIndex: 0,
    leaseUntilMs: 0,
    replicas: ['n1', 'n2'],
  });
  assert.equal(await group.isLeader(), false);
  assert.equal(await group.leaderNodeId(), null);
  await group.ensureElectionNoop(20);
  assert.deepEqual(await group.replicationState(), { nextIndex: {}, matchIndex: {} });
  await assert.rejects(() => group.propose({ op: 'SET', key: 'k', value: 'v' }, { timeoutMs: 20 }), isNova('E_NOT_LEADER'));
  await assert.rejects(() => group.waitForApplied(1, 20), isNova('E_QUORUM_UNCONFIRMED'));
  await group.waitForApplied(0, 20);
  await assert.rejects(() => group.leaseRead(20), isNova('E_NOT_LEADER'));
  await assert.rejects(() => group.readIndex(20), isNova('E_NOT_LEADER'));
  await assert.rejects(() => group.createSnapshot(), isNova('E_NOT_LEADER'));
  await group.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('single-node raft group runs the full command, fencing, snapshot and restart lifecycle', async () => {
  const applied: Array<{ readonly index: number; readonly command: string }> = [];
  const handle = singleNode({
    onApplied: (entry) => {
      if (isKvLogEntry(entry)) applied.push({ index: entry.index, command: entry.command.op });
    },
  });
  const { group, dir } = handle;
  try {
    await group.start();
    await assert.rejects(
      () => group.start(),
      (error: unknown) => error instanceof ClusterStateError && /already started/.test(error.message),
    );
    await waitFor(async () => group.role === 'leader' && (await group.isLeader()));
    assert.equal(group.leaderId, 'solo');
    assert.equal(await group.leaderNodeId(), 'solo');
    assert.equal(group.term, 1);
    assert.equal(group.snapshotIndex, 0);
    assert.ok(group.commitIndex >= 1);
    assert.equal(group.appliedIndex, 2);
    assert.equal(applied.length, 1);
    assert.equal(applied[0]?.command, 'NOOP');
    assert.equal(group.lastLogIndex, group.commitIndex);

    const initialSnapshot = await group.createSnapshot();
    assert.equal(initialSnapshot.digest, emptyReplicaDigest());
    assert.equal(initialSnapshot.bytes, emptyReplicaBytes());

    const set = await group.propose(
      { op: 'SET', key: 'k', value: 'v' },
      { timeoutMs: 1000, requestId: 'req-1' },
    );
    assert.deepEqual(set, {
      ok: true,
      key: 'k',
      value: 'v',
      previous: null,
      applied: set.applied,
      term: 1,
      fencingToken: `1:${set.applied}`,
      duplicate: false,
    });
    assert.ok(set.applied >= 2);
    assert.equal(group.localValue('k'), 'v');
    assert.equal(group.kvState().kv['k'], 'v');
    assert.equal(applied.length, 2);
    assert.equal(applied[1]?.command, 'SET');

    const duplicate = await group.propose(
      { op: 'SET', key: 'k', value: 'changed' },
      { timeoutMs: 1000, requestId: 'req-1' },
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.value, 'v');
    assert.equal(duplicate.applied, set.applied);
    assert.equal(group.localValue('k'), 'v');

    const casMiss = await group.propose(
      { op: 'CAS', key: 'k', expected: 'wrong', value: 'no' },
      { timeoutMs: 1000 },
    );
    assert.equal(casMiss.ok, false);
    assert.equal(casMiss.value, 'v');
    assert.equal(casMiss.previous, 'v');
    const casHit = await group.propose(
      { op: 'CAS', key: 'k', expected: 'v', value: 'v2' },
      { timeoutMs: 1000 },
    );
    assert.equal(casHit.ok, true);
    assert.equal(casHit.value, 'v2');
    assert.equal(casHit.previous, 'v');
    const deleted = await group.propose(
      { op: 'DELETE', key: 'k' },
      { timeoutMs: 1000 },
    );
    assert.equal(deleted.value, null);
    assert.equal(deleted.previous, 'v2');
    await assert.rejects(
      () =>
        group.propose(
          { op: 'SET', key: 'k', value: 'bad' },
          { timeoutMs: 1000, fencingToken: 'bad' },
        ),
      isNova('E_VALIDATION_FAILED'),
    );
    await assert.rejects(
      () =>
        group.propose(
          { op: 'SET', key: 'k', value: 'bad' },
          { timeoutMs: 1000, fencingToken: '99:1' },
        ),
      isNova('E_STORAGE_EPOCH_FENCED'),
    );
    const fenced = await group.propose(
      { op: 'SET', key: 'fenced', value: 'ok' },
      { timeoutMs: 1000, fencingToken: deleted.fencingToken },
    );
    assert.equal(fenced.ok, true);
    await assert.rejects(
      () =>
        group.propose(
          { op: 'SET', key: 'fenced', value: 'stale' },
          { timeoutMs: 1000, fencingToken: casHit.fencingToken },
        ),
      (error: unknown) =>
        isNova('E_STORAGE_EPOCH_FENCED')(error) &&
        (error as NovaError).detail?.includes('stale-token') === true,
    );

    const lease = await group.leaseRead(1000);
    assert.deepEqual(lease, {
      groupId: '1',
      index: group.commitIndex,
      term: group.term,
      leaderId: 'solo',
      mode: 'LEASE_READ',
    });
    assert.ok(group.leaseUntilMs > 0);
    const beforeReadIndex = group.lastLogIndex;
    const readIndex = await group.readIndex(1000);
    assert.equal(readIndex.mode, 'READ_INDEX');
    assert.equal(readIndex.groupId, '1');
    assert.equal(readIndex.leaderId, 'solo');
    assert.equal(readIndex.term, group.term);
    assert.equal(readIndex.index, group.lastLogIndex);
    assert.equal(group.lastLogIndex, beforeReadIndex + 1);
    assert.equal(group.localValue('fenced'), 'ok');
    await group.waitForApplied(group.appliedIndex, 1000);
    await assert.rejects(() => group.waitForApplied(99_999, 20), isNova('E_QUORUM_UNCONFIRMED'));

    const snapshot = await group.createSnapshot();
    assert.ok(snapshot.bytes > 0);
    assert.equal(snapshot.digest, group.stateDigest());
    assert.equal(snapshot.appliedIndex, group.snapshotIndex);
    assert.ok(group.snapshotIndex > 0);
    const afterSnapshot = await group.propose(
      { op: 'SET', key: 'after', value: 'snapshot' },
      { timeoutMs: 1000 },
    );
    assert.equal(afterSnapshot.ok, true);
    assert.deepEqual(await group.replicationState(), { nextIndex: {}, matchIndex: {} });
    const digestBeforeRestart = group.stateDigest();
    const appliedBeforeRestart = group.appliedIndex;

    await group.stop();
    await group.stop();
    assert.equal(group.role, 'follower');
    assert.equal(group.term, 0);
    assert.equal(group.leaderId, null);
    assert.equal(group.snapshotIndex, 0);
    assert.equal(group.localValue('after'), 'snapshot');
    await assert.rejects(() => group.propose({ op: 'NOOP' }, { timeoutMs: 20 }), isNova('E_NOT_LEADER'));
    await assert.rejects(() => group.leaseRead(20), isNova('E_NOT_LEADER'));
    await assert.rejects(() => group.readIndex(20), isNova('E_NOT_LEADER'));
    await assert.rejects(() => group.createSnapshot(), isNova('E_NOT_LEADER'));
    assert.equal(await group.isLeader(), false);
    assert.equal(await group.leaderNodeId(), null);

    const restartedGroup = new RaftGroup({
      groupId: '1',
      nodeId: 'solo',
      members: ['solo'],
      dataDir: dir,
      config: parseRaftConfig(TEST_CONFIG),
      transport: new ClusterRaftTransport({
        identity: assignNodeNumbers(['solo']),
        nodeId: 'solo',
        sendFrame: () => undefined,
      }),
    });
    await restartedGroup.start();
    try {
      await waitFor(async () => restartedGroup.role === 'leader' && (await restartedGroup.isLeader()));
      assert.equal(restartedGroup.localValue('fenced'), 'ok');
      assert.equal(restartedGroup.localValue('after'), 'snapshot');
      assert.equal(restartedGroup.stateDigest(), digestBeforeRestart);
      assert.ok(restartedGroup.appliedIndex >= appliedBeforeRestart);
      assert.ok(restartedGroup.snapshotIndex > 0);
      const afterRestart = await restartedGroup.propose(
        { op: 'SET', key: 'restarted', value: 'yes' },
        { timeoutMs: 1000 },
      );
      assert.equal(afterRestart.ok, true);
    } finally {
      await restartedGroup.stop();
    }
  } finally {
    await group.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('raft group maps storage open failures cleanly', async () => {
  const dir = tempDir();
  const blocker = join(dir, 'blocked');
  writeFileSync(blocker, 'not a directory', 'utf8');
  const transport = new ClusterRaftTransport({
    identity: assignNodeNumbers(['solo']),
    nodeId: 'solo',
    sendFrame: () => undefined,
  });
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'solo',
    members: ['solo'],
    dataDir: blocker,
    config: parseRaftConfig(TEST_CONFIG),
    transport,
  });
  try {
    await assert.rejects(() => group.start());
  } finally {
    await group.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('raft group cleans up storage and maps failures when base initialization fails', async () => {
  const dir = tempDir();
  symlinkSync(join(dir, 'missing-target'), join(dir, 'cluster-snapshots'));
  const transport = new ClusterRaftTransport({
    identity: assignNodeNumbers(['solo']),
    nodeId: 'solo',
    sendFrame: () => undefined,
  });
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'solo',
    members: ['solo'],
    dataDir: dir,
    config: parseRaftConfig(TEST_CONFIG),
    transport,
  });
  try {
    await assert.rejects(
      () => group.start(),
      (error: unknown) =>
        isNova('E_NO_QUORUM')(error) &&
        (error as NovaError).context?.['groupId'] === '1' &&
        /ENOENT/.test((error as NovaError).detail ?? ''),
    );
    assert.equal(group.role, 'follower');
    assert.equal(group.term, 0);
    rmSync(join(dir, 'cluster-snapshots'), { force: true });
    await group.start();
    await waitFor(async () => group.role === 'leader' && (await group.isLeader()));
  } finally {
    await group.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('raft group snapshots unapplied state when no entry has been applied', async () => {
  const dir = tempDir();
  const transport = new ClusterRaftTransport({
    identity: assignNodeNumbers(['n1', 'n2']),
    nodeId: 'n1',
    sendFrame: () => undefined,
  });
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'n1',
    members: ['n1', 'n2'],
    dataDir: dir,
    config: parseRaftConfig(TEST_CONFIG),
    transport,
  });
  await group.start();
  try {
    const snapshot = await group.createSnapshot();
    assert.equal(snapshot.appliedIndex, 0);
    assert.equal(snapshot.digest, emptyReplicaDigest());
    assert.equal(snapshot.bytes, emptyReplicaBytes());
    assert.equal(group.snapshotIndex, 0);
  } finally {
    await group.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('three-node raft group elects, replicates, snapshots and reports replication cursors', async () => {
  const harness = createHarness();
  try {
    await harness.startAll();
    const leader = await waitForLeader(harness);
    const followerIds = harness.ids.filter((id) => id !== leader.id);
    await waitFor(() =>
      followerIds.every((id) => (harness.nodes.get(id) as HarnessNode).group.leaderId === leader.id),
    );
    const followers = followerIds.map((id) => harness.nodes.get(id) as HarnessNode);
    for (const follower of followers) {
      assert.equal(follower.group.role, 'follower');
      assert.equal(await follower.group.isLeader(), false);
      assert.equal(await follower.group.leaderNodeId(), leader.id);
      assert.deepEqual(await follower.group.replicationState(), { nextIndex: {}, matchIndex: {} });
    }
    const leaderReplication = await leader.group.replicationState();
    assert.deepEqual(Object.keys(leaderReplication.nextIndex).sort(), followerIds);
    assert.deepEqual(Object.keys(leaderReplication.matchIndex).sort(), followerIds);
    for (const id of followerIds) {
      assert.ok((leaderReplication.nextIndex[id] as number) > 0);
      assert.ok((leaderReplication.matchIndex[id] as number) >= 0);
    }

    await assert.rejects(
      () => (followers[0] as HarnessNode).group.propose({ op: 'SET', key: 'x', value: 'y' }, { timeoutMs: 200 }),
      isNova('E_NOT_LEADER'),
    );
    await assert.rejects(() => (followers[0] as HarnessNode).group.leaseRead(50), isNova('E_NOT_LEADER'));
    await assert.rejects(() => (followers[0] as HarnessNode).group.readIndex(50), isNova('E_NOT_LEADER'));

    const result = await leader.group.propose(
      { op: 'SET', key: 'shared', value: 'v1' },
      { timeoutMs: 1500, requestId: 'idem-1' },
    );
    assert.equal(result.ok, true);
    assert.ok(result.term >= 1);
    for (const follower of followers) {
      await follower.group.waitForApplied(result.applied, 1500);
      assert.equal(follower.group.localValue('shared'), 'v1');
      assert.equal(follower.group.stateDigest(), leader.group.stateDigest());
      assert.equal(follower.group.appliedIndex, result.applied);
    }
    const duplicate = await leader.group.propose(
      { op: 'SET', key: 'shared', value: 'changed' },
      { timeoutMs: 1500, requestId: 'idem-1' },
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.applied, result.applied);

    let lease = await leader.group.leaseRead(500).catch(() => null);
    if (lease === null) {
      await waitFor(async () => {
        lease = await leader.group.leaseRead(500).catch(() => null);
        return lease !== null;
      }, 2000);
    }
    assert.equal((lease as { mode: string }).mode, 'LEASE_READ');
    assert.equal((lease as { leaderId: string }).leaderId, leader.id);
    assert.ok(leader.group.leaseUntilMs > 0);
    const indexProof = await leader.group.readIndex(1500);
    assert.equal(indexProof.mode, 'READ_INDEX');
    assert.equal(indexProof.leaderId, leader.id);
    assert.equal(indexProof.term, leader.group.term);
    for (const follower of followers) {
      await follower.group.waitForApplied(indexProof.index, 1500);
    }

    const followerSnapshot = await followers[0]!.group.createSnapshot();
    assert.equal(followerSnapshot.digest, leader.group.stateDigest());
    assert.ok(followerSnapshot.bytes > 0);
    const snapshot = await leader.group.createSnapshot();
    assert.ok(snapshot.bytes > 0);
    assert.equal(snapshot.digest, leader.group.stateDigest());
    assert.ok(leader.group.snapshotIndex > 0);
    const afterSnapshot = await leader.group.propose(
      { op: 'CAS', key: 'shared', expected: 'v1', value: 'v2' },
      { timeoutMs: 1500 },
    );
    assert.equal(afterSnapshot.ok, true);
    assert.equal(afterSnapshot.value, 'v2');
    for (const follower of followers) {
      await follower.group.waitForApplied(afterSnapshot.applied, 1500);
      assert.equal(follower.group.localValue('shared'), 'v2');
      assert.equal(follower.group.stateDigest(), leader.group.stateDigest());
    }
    await assert.rejects(
      () => followers[0]!.group.waitForApplied(9_999_999, 20),
      isNova('E_QUORUM_UNCONFIRMED'),
    );
  } finally {
    await harness.cleanup();
  }
});

test('isolated leader fast-fails writes and reads, then steps down after heal and catch-up', async () => {
  const harness = createHarness();
  try {
    await harness.startAll();
    const leader = await waitForLeader(harness);
    const followerIds = harness.ids.filter((id) => id !== leader.id);
    for (const id of followerIds) harness.partition(leader.id, id);
    await waitFor(async () => !(await leader.group.isLeader()), 3000);
    await assert.rejects(
      () => leader.group.propose({ op: 'SET', key: 'lost', value: 'no' }, { timeoutMs: 200 }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NO_QUORUM',
    );
    await assert.rejects(() => leader.group.leaseRead(200), isNova('E_QUORUM_UNCONFIRMED'));
    await assert.rejects(() => leader.group.readIndex(200), isNova('E_QUORUM_UNCONFIRMED'));

    const survivors = followerIds.map((id) => harness.nodes.get(id) as HarnessNode);
    let newLeader: HarnessNode | null = null;
    await waitFor(() => {
      const leaders = survivors.filter((node) => node.group.role === 'leader');
      if (leaders.length !== 1) return false;
      newLeader = leaders[0] as HarnessNode;
      return true;
    }, 6000);
    const elected = newLeader as unknown as HarnessNode;
    assert.notEqual(elected.id, leader.id);
    assert.ok(elected.group.term > leader.group.term);
    const survivor = survivors.find((node) => node.id !== elected.id) as HarnessNode;
    const written = await elected.group.propose(
      { op: 'SET', key: 'recovered', value: 'yes' },
      { timeoutMs: 1500 },
    );
    await survivor.group.waitForApplied(written.applied, 1500);
    assert.equal(survivor.group.localValue('recovered'), 'yes');
    assert.equal(leader.group.localValue('recovered'), null);

    harness.heal();
    await waitFor(
      () => leader.group.role === 'follower' && leader.group.leaderId === elected.id,
      5000,
    );
    await leader.group.waitForApplied(written.applied, 1500);
    assert.equal(leader.group.localValue('recovered'), 'yes');
    assert.equal(leader.group.localValue('lost'), null);
    for (const node of harness.nodes.values()) {
      assert.equal(node.group.stateDigest(), elected.group.stateDigest());
    }
    const afterHeal = await elected.group.propose(
      { op: 'SET', key: 'after-heal', value: 'ok' },
      { timeoutMs: 1500 },
    );
    for (const node of harness.nodes.values()) {
      await node.group.waitForApplied(afterHeal.applied, 1500);
      assert.equal(node.group.stateDigest(), elected.group.stateDigest());
    }
  } finally {
    await harness.cleanup();
  }
});

test('proposal timeout surfaces when quorum disappears before the watchdog window elapses', async () => {
  const harness = createHarness();
  try {
    await harness.startAll();
    const leader = await waitForLeader(harness);
    for (const id of harness.ids) {
      if (id !== leader.id) harness.partition(leader.id, id);
    }
    const started = Date.now();
    await assert.rejects(
      () => leader.group.propose({ op: 'SET', key: 'timeout', value: 'x' }, { timeoutMs: 60 }),
      (error: unknown) =>
        isNova('E_NO_QUORUM')(error) && (error as NovaError).context?.['groupId'] === '1',
    );
    assert.ok(Date.now() - started >= 40);
    await assert.rejects(() => leader.group.readIndex(80), isNova('E_QUORUM_UNCONFIRMED'));
  } finally {
    await harness.cleanup();
  }
});
