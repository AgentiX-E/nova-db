import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chainDigest } from '@agentix-e/db-node/audit';
import { NovaError } from '../src/errors.ts';
import {
  CLUSTER_SNAPSHOT_CHUNK_BYTES,
  ClusterConfigError,
  DEFAULT_RAFT_CONFIG,
  RaftGroup,
  parseFencingToken,
  parseRaftConfig,
  type RaftConfig,
  type RaftGroupOptions,
} from '../src/cluster/raft.ts';
import {
  ClusterStateError,
  StateStore,
  applyToState,
  emptyKvState,
  serializeKvState,
  stateDigest,
  type KvState,
  type PersistedGroupState,
} from '../src/cluster/state.ts';
import type {
  AppendEntriesMessage,
  ClusterMessage,
  InstallSnapshotMessage,
  RaftLogEntry,
  RequestVoteMessage,
} from '../src/cluster/protocol.ts';

const TEST_CONFIG: Partial<RaftConfig> = {
  electionTimeoutMs: 100,
  heartbeatIntervalMs: 20,
  leaseDurationMs: 60,
  rpcTimeoutMs: 50,
  snapshotThresholdEntries: 1_000_000,
  snapshotChunkBytes: 1024,
  maxAppendEntries: 64,
  tickIntervalMs: 5,
};

async function flush(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function isNova(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof NovaError && error.code === code;
}

interface HarnessNode {
  readonly id: string;
  readonly group: RaftGroup;
  readonly dir: string;
  readonly store: StateStore;
}

interface HarnessOptions {
  readonly ids?: readonly string[];
  readonly config?: Partial<RaftConfig>;
  readonly clock?: { t: number };
  readonly blocked?: Set<string>;
  readonly random?: (min: number, max: number) => number;
  readonly dirs?: Map<string, string>;
  readonly intercept?: (
    from: string,
    to: string,
    message: ClusterMessage,
    reply: ClusterMessage,
  ) => Promise<ClusterMessage> | ClusterMessage;
  readonly onSend?: (from: string, to: string, message: ClusterMessage) => void;
}

interface Harness {
  readonly ids: readonly string[];
  readonly clock: { t: number };
  readonly blocked: Set<string>;
  readonly nodes: Map<string, HarnessNode>;
  readonly dirs: Map<string, string>;
  rebuild(id: string): HarnessNode;
  cleanup(): void;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const ids = options.ids ?? ['n1', 'n2', 'n3'];
  const clock = options.clock ?? { t: 1000 };
  const blocked = options.blocked ?? new Set<string>();
  const dirs = options.dirs ?? new Map<string, string>();
  const nodes = new Map<string, HarnessNode>();
  const config = parseRaftConfig(options.config ?? TEST_CONFIG);
  const random = options.random ?? ((min) => min);

  const build = (id: string): HarnessNode => {
    let dir = dirs.get(id);
    if (dir === undefined) {
      dir = tempDir(`novadb-raft-${id}-`);
      dirs.set(id, dir);
    }
    const store = new StateStore(join(dir, 'cluster'));
    const group = new RaftGroup({
      groupId: '1',
      nodeId: id,
      members: ids,
      store,
      config,
      now: () => clock.t,
      random,
      send: async (peerId, message) => {
        options.onSend?.(id, peerId, message);
        if (blocked.has(`${id}>${peerId}`)) {
          throw new Error(`blocked ${id}->${peerId}`);
        }
        const target = nodes.get(peerId);
        if (target === undefined) throw new Error(`missing peer ${peerId}`);
        const reply = target.group.receive(message as Parameters<RaftGroup['receive']>[0]);
        if (options.intercept === undefined) return reply;
        return options.intercept(id, peerId, message, reply);
      },
    });
    const node = { id, group, dir, store };
    nodes.set(id, node);
    return node;
  };
  for (const id of ids) build(id);
  return {
    ids,
    clock,
    blocked,
    nodes,
    dirs,
    rebuild(id) {
      return build(id);
    },
    cleanup() {
      for (const node of nodes.values()) node.group.stop();
      for (const dir of new Set(dirs.values())) rmSync(dir, { recursive: true, force: true });
    },
  };
}

function appendMessage(
  groupId: string,
  term: number,
  leaderId: string,
  prevLogIndex: number,
  prevLogTerm: number,
  entries: readonly RaftLogEntry[],
  leaderCommit: number,
  roundId?: number,
): AppendEntriesMessage {
  return {
    type: 'appendEntries',
    groupId,
    term,
    leaderId,
    prevLogIndex,
    prevLogTerm,
    entries,
    leaderCommit,
    ...(roundId === undefined ? {} : { roundId }),
  };
}

function logEntry(index: number, term: number, key?: string, value?: string): RaftLogEntry {
  return {
    index,
    term,
    command:
      key === undefined
        ? { op: 'NOOP' }
        : { op: 'SET', key, value: value ?? `${key}-${index}` },
  };
}

test('raft configuration and fencing token parsers validate every bound', () => {
  assert.deepEqual(parseRaftConfig(undefined), {
    electionTimeoutMs: 600,
    heartbeatIntervalMs: 120,
    rpcTimeoutMs: 400,
    leaseDurationMs: 250,
    snapshotThresholdEntries: 200,
    snapshotChunkBytes: CLUSTER_SNAPSHOT_CHUNK_BYTES,
    maxAppendEntries: 64,
    tickIntervalMs: 30,
  });
  assert.equal(CLUSTER_SNAPSHOT_CHUNK_BYTES, 8 * 1024 * 1024);
  assert.equal(DEFAULT_RAFT_CONFIG.snapshotChunkBytes, 8 * 1024 * 1024);
  const parsed = parseRaftConfig(TEST_CONFIG);
  assert.equal(parsed.electionTimeoutMs, 100);
  assert.throws(() => parseRaftConfig({ electionTimeoutMs: 1 }), ClusterConfigError);
  assert.throws(() => parseRaftConfig({ heartbeatIntervalMs: 60, electionTimeoutMs: 100 }), ClusterConfigError);
  assert.throws(() => parseRaftConfig({ leaseDurationMs: 100, electionTimeoutMs: 100 }), ClusterConfigError);
  assert.throws(
    () => parseRaftConfig({ heartbeatIntervalMs: 50, electionTimeoutMs: 100, leaseDurationMs: 100 }),
    ClusterConfigError,
  );
  const invalid: Partial<RaftConfig>[] = [
    { electionTimeoutMs: 1.5 },
    { heartbeatIntervalMs: '5' as unknown as number },
    { rpcTimeoutMs: 0 },
    { snapshotThresholdEntries: 0 },
    { snapshotChunkBytes: 512 },
    { maxAppendEntries: 0 },
    { tickIntervalMs: 0 },
  ];
  for (const config of invalid) {
    assert.throws(() => parseRaftConfig(config), ClusterConfigError);
  }
  assert.deepEqual(parseFencingToken('2:7'), { term: 2, index: 7 });
  for (const token of ['bad', '0:1', '1:1.5', '99999999999999999999:1', ' 1:2']) {
    assert.equal(parseFencingToken(token), null);
  }
});

test('single-node group elects, commits, fences, snapshots and survives restart', async () => {
  const dir = tempDir('novadb-raft-single-');
  const clock = { t: 1000 };
  const store = new StateStore(join(dir, 'cluster'));
  const baseOptions: RaftGroupOptions = {
    groupId: '1',
    nodeId: 'n1',
    members: ['n1'],
    store,
    config: parseRaftConfig(TEST_CONFIG),
    now: () => clock.t,
    random: (min) => min,
    send: async () => {
      throw new Error('single node must not send');
    },
  };
  assert.throws(
    () =>
      new RaftGroup({
        ...baseOptions,
        members: ['other'],
      }),
    ClusterStateError,
  );
  const fresh = new RaftGroup({ ...baseOptions, store: new StateStore(join(dir, 'fresh')) });
  assert.equal(fresh.role, 'follower');
  await assert.rejects(() => fresh.propose({ op: 'SET', key: 'a', value: '1' }, { timeoutMs: 50 }), isNova('E_NOT_LEADER'));
  await assert.rejects(() => fresh.readIndex(50), isNova('E_NOT_LEADER'));
  assert.throws(() => fresh.leaseRead(), isNova('E_NOT_LEADER'));
  fresh.start();
  fresh.start();
  fresh.stop();

  const group = new RaftGroup(baseOptions);
  group.stop();
  clock.t = 1500;
  group.tick(1500);
  assert.equal(group.role, 'leader');
  assert.equal(group.term, 1);
  assert.equal(group.commitIndex, 1);
  assert.equal(group.appliedIndex, 1);
  assert.equal(group.lastLogIndex, 1);
  assert.equal(group.snapshotIndex, 0);
  assert.equal(group.leaderId, 'n1');
  assert.equal(group.leaseUntilMs, 1560);
  const status = group.status();
  assert.equal(status.role, 'leader');
  assert.equal(status.replicas.length, 1);
  assert.deepEqual(group.replicationState(), { nextIndex: {}, matchIndex: {} });

  const first = await group.propose({ op: 'SET', key: 'a', value: '1' }, { timeoutMs: 50, requestId: 'req-1' });
  assert.deepEqual(first, {
    ok: true,
    key: 'a',
    value: '1',
    previous: null,
    applied: 2,
    term: 1,
    fencingToken: '1:2',
    duplicate: false,
  });
  const duplicate = await group.propose(
    { op: 'SET', key: 'a', value: 'other' },
    { timeoutMs: 50, requestId: 'req-1' },
  );
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.applied, 2);
  assert.equal(duplicate.value, '1');
  assert.equal(group.localValue('a'), '1');
  const noop = await group.propose({ op: 'NOOP' }, { timeoutMs: 50 });
  assert.equal(noop.key, '');
  assert.equal(noop.applied, 3);
  await assert.rejects(
    () => group.propose({ op: 'SET', key: 'a', value: '2' }, { timeoutMs: 50, fencingToken: '2:3' }),
    isNova('E_STORAGE_EPOCH_FENCED'),
  );
  await assert.rejects(
    () => group.propose({ op: 'SET', key: 'a', value: '2' }, { timeoutMs: 50, fencingToken: 'bad' }),
    isNova('E_VALIDATION_FAILED'),
  );
  const fenced = await group.propose(
    { op: 'SET', key: 'a', value: '2' },
    { timeoutMs: 50, fencingToken: '1:2' },
  );
  assert.equal(fenced.applied, 4);

  clock.t = 1500;
  const leased = group.leaseRead();
  assert.equal(leased.mode, 'LEASE_READ');
  assert.equal(leased.index, 4);
  clock.t = 1700;
  assert.throws(() => group.leaseRead(), isNova('E_QUORUM_UNCONFIRMED'));
  const indexed = await group.readIndex(50);
  assert.equal(indexed.mode, 'READ_INDEX');
  assert.equal(indexed.index, 4);
  assert.equal(group.leaseRead().mode, 'LEASE_READ');

  const snapshot = group.createSnapshot();
  assert.equal(snapshot.appliedIndex, 4);
  assert.ok(snapshot.bytes > 0);
  assert.equal(group.snapshotIndex, 4);
  assert.equal(group.lastLogIndex, 4);
  assert.equal(group.status().snapshotIndex, 4);
  const after = await group.propose({ op: 'DELETE', key: 'a' }, { timeoutMs: 50 });
  assert.equal(after.applied, 5);
  assert.equal(group.localValue('a'), null);

  group.stop();
  const restored = new RaftGroup({ ...baseOptions, now: () => 2000 });
  assert.equal(restored.term, 1);
  assert.equal(restored.commitIndex, 5);
  assert.equal(restored.appliedIndex, 5);
  assert.equal(restored.snapshotIndex, 4);
  assert.equal(restored.localValue('a'), null);
  restored.tick(2200);
  assert.equal(restored.role, 'leader');
  const replay = await restored.propose(
    { op: 'SET', key: 'a', value: '3' },
    { timeoutMs: 50, requestId: 'req-1' },
  );
  assert.equal(replay.duplicate, true);
  assert.equal(replay.applied, 2);
  const noopFirst = await restored.propose({ op: 'NOOP' }, { timeoutMs: 50, requestId: 'noop-dup' });
  const noopAgain = await restored.propose({ op: 'NOOP' }, { timeoutMs: 50, requestId: 'noop-dup' });
  assert.equal(noopAgain.duplicate, true);
  assert.equal(noopAgain.key, '');
  assert.equal(noopAgain.applied, noopFirst.applied);
  restored.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('three-node cluster elects, replicates, fences and fails over without divergence', async () => {
  const harness = createHarness();
  try {
    const { nodes, clock, blocked } = harness;
    const n1 = nodes.get('n1')!.group;
    const n2 = nodes.get('n2')!.group;
    const n3 = nodes.get('n3')!.group;
    clock.t = 1500;
    n1.tick(clock.t);
    await flush();
    assert.equal(n1.role, 'leader');
    assert.equal(n1.term, 1);
    assert.equal(n2.leaderId, 'n1');
    assert.equal(n3.leaderId, 'n1');
    assert.equal(n1.appliedIndex, 1);
    assert.equal(n2.appliedIndex, 1);
    assert.equal(n3.appliedIndex, 1);
    assert.equal(n1.stateDigest(), n2.stateDigest());
    assert.equal(n2.stateDigest(), n3.stateDigest());
    assert.equal(n1.leaseRead().mode, 'LEASE_READ');

    const written = await n1.propose(
      { op: 'SET', key: 'k', value: 'v1' },
      { timeoutMs: 100, requestId: 'req-1' },
    );
    assert.equal(written.applied, 2);
    await flush();
    assert.equal(n2.localValue('k'), 'v1');
    assert.equal(n3.localValue('k'), 'v1');
    assert.equal(n1.stateDigest(), n3.stateDigest());
    assert.equal((await n1.readIndex(100)).mode, 'READ_INDEX');
    await assert.rejects(
      () => n2.propose({ op: 'SET', key: 'x', value: '1' }, { timeoutMs: 50 }),
      isNova('E_NOT_LEADER'),
    );
    await assert.rejects(() => n2.readIndex(50), isNova('E_NOT_LEADER'));
    assert.throws(() => n2.leaseRead(), isNova('E_NOT_LEADER'));

    blocked.add('n1>n2');
    blocked.add('n1>n3');
    blocked.add('n2>n1');
    blocked.add('n3>n1');
    clock.t = 1700;
    n2.tick(clock.t);
    await flush();
    assert.equal(n2.role, 'leader');
    assert.equal(n2.term, 2);
    assert.equal(n3.leaderId, 'n2');
    assert.equal(n1.role, 'leader');
    assert.equal(n1.term, 1);
    assert.throws(() => n1.leaseRead(), isNova('E_QUORUM_UNCONFIRMED'));
    const pendingWrite = n1.propose({ op: 'SET', key: 'lost', value: 'no' }, { timeoutMs: 5000 });
    pendingWrite.catch(() => undefined);
    const pendingRead = n1.readIndex(5000);
    pendingRead.catch(() => undefined);
    n1.tick(clock.t);
    await flush();
    blocked.clear();
    clock.t = 1800;
    n2.tick(clock.t);
    await flush(40);
    await assert.rejects(() => pendingWrite, isNova('E_NOT_LEADER'));
    await assert.rejects(() => pendingRead, isNova('E_NOT_LEADER'));
    assert.equal(n1.role, 'follower');
    assert.equal(n1.term, 2);
    assert.equal(n1.leaderId, 'n2');
    assert.equal(n1.localValue('k'), 'v1');
    assert.equal(n1.localValue('lost'), null);
    assert.equal(n1.stateDigest(), n2.stateDigest());
    assert.equal(n2.stateDigest(), n3.stateDigest());

    await assert.rejects(
      () => n2.propose({ op: 'SET', key: 'k', value: 'v2' }, { timeoutMs: 100, fencingToken: '1:2' }),
      isNova('E_STORAGE_EPOCH_FENCED'),
    );
    const term2Token = (await n2.propose({ op: 'SET', key: 'k', value: 'v2' }, { timeoutMs: 100 })).fencingToken;
    assert.match(term2Token, /^2:/);
    await flush();
    assert.equal(n1.localValue('k'), 'v2');
    assert.equal(n3.localValue('k'), 'v2');

    blocked.add('n2>n1');
    blocked.add('n2>n3');
    blocked.add('n1>n2');
    blocked.add('n3>n2');
    clock.t = 1900;
    n2.tick(clock.t);
    await flush();
    n2.tick(clock.t + 20);
    await flush();
    await assert.rejects(() => n2.readIndex(30), isNova('E_QUORUM_UNCONFIRMED'));
    assert.equal(n2.role, 'leader');
  } finally {
    harness.cleanup();
  }
});

test('follower handles elections, log conflicts and commit advancement', () => {
  const dir = tempDir('novadb-raft-follower-');
  const store = new StateStore(join(dir, 'cluster'));
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'f',
    members: ['f', 'p'],
    store,
    config: parseRaftConfig(TEST_CONFIG),
    now: () => 1000,
    random: (min) => min,
    send: async () => {
      throw new Error('follower test never sends');
    },
  });
  try {
    const vote = (term: number, candidateId: string, lastLogIndex: number, lastLogTerm: number): RequestVoteMessage => ({
      type: 'requestVote',
      groupId: '1',
      term,
      candidateId,
      lastLogIndex,
      lastLogTerm,
    });
    const firstVote = group.receive(vote(2, 'p', 0, 0));
    assert.deepEqual(firstVote, { type: 'requestVoteReply', term: 2, granted: true });
    assert.deepEqual(group.receive(vote(1, 'other', 0, 0)), {
      type: 'requestVoteReply',
      term: 2,
      granted: false,
    });
    assert.deepEqual(group.receive(vote(2, 'other', 0, 0)), {
      type: 'requestVoteReply',
      term: 2,
      granted: false,
    });
    assert.deepEqual(group.receive(vote(2, 'p', 0, 0)), {
      type: 'requestVoteReply',
      term: 2,
      granted: true,
    });
    assert.deepEqual(group.receive(vote(3, 'p', 3, 5)), {
      type: 'requestVoteReply',
      term: 3,
      granted: true,
    });
    assert.deepEqual(group.receive(vote(4, 'q', 0, 1)), {
      type: 'requestVoteReply',
      term: 4,
      granted: true,
    });

    const lower = group.receive(appendMessage('1', 3, 'l1', 0, 0, [], 0, 9));
    assert.equal(lower.type, 'appendEntriesReply');
    if (lower.type === 'appendEntriesReply') {
      assert.equal(lower.term, 4);
      assert.equal(lower.success, false);
      assert.equal(lower.roundId, 9);
    }
    const higher = group.receive(appendMessage('1', 5, 'l1', 0, 0, [], 0));
    assert.equal(higher.type, 'appendEntriesReply');
    if (higher.type === 'appendEntriesReply') {
      assert.equal(higher.success, true);
      assert.equal(higher.term, 5);
    }
    const append = (term: number, prevIndex: number, prevTerm: number, entries: readonly RaftLogEntry[], commit: number) =>
      group.receive(appendMessage('1', term, 'l1', prevIndex, prevTerm, entries, commit));

    const gap = append(5, 2, 1, [], 0);
    assert.equal(gap.type, 'appendEntriesReply');
    if (gap.type === 'appendEntriesReply') {
      assert.equal(gap.success, false);
      assert.equal(gap.conflictIndex, 1);
    }
    const batch = [
      logEntry(1, 5, 'a'),
      logEntry(2, 5, 'b'),
      { ...logEntry(3, 5, 'c'), requestId: 'req-c' },
    ];
    const appended = append(5, 0, 0, batch, 0);
    assert.equal(appended.type, 'appendEntriesReply');
    if (appended.type === 'appendEntriesReply') {
      assert.equal(appended.success, true);
      assert.equal(appended.matchIndex, 3);
    }
    const mismatchTerm = append(5, 3, 4, [], 0);
    assert.equal(mismatchTerm.type, 'appendEntriesReply');
    if (mismatchTerm.type === 'appendEntriesReply') {
      assert.equal(mismatchTerm.success, false);
      assert.equal(mismatchTerm.conflictIndex, 1);
    }
    const duplicate = append(5, 0, 0, [logEntry(1, 5, 'a'), logEntry(2, 5, 'b')], 0);
    assert.equal(duplicate.type, 'appendEntriesReply');
    if (duplicate.type === 'appendEntriesReply') assert.equal(duplicate.success, true);

    const conflict = append(5, 2, 5, [logEntry(3, 6, 'c2'), logEntry(4, 6, 'd')], 2);
    assert.equal(conflict.type, 'appendEntriesReply');
    if (conflict.type === 'appendEntriesReply') assert.equal(conflict.matchIndex, 4);
    assert.equal(group.localValue('c'), null);
    const committed = append(5, 4, 6, [], 4);
    assert.equal(committed.type, 'appendEntriesReply');
    assert.equal(group.commitIndex, 4);
    assert.equal(group.appliedIndex, 4);
    assert.equal(group.localValue('c2'), 'c2-3');
    assert.equal(group.localValue('d'), 'd-4');
    const gapEntry = append(5, 4, 6, [logEntry(6, 6, 'e')], 4);
    assert.equal(gapEntry.type, 'appendEntriesReply');
    if (gapEntry.type === 'appendEntriesReply') assert.equal(gapEntry.matchIndex, 4);

    const round = group.receive(appendMessage('1', 5, 'l1', 4, 6, [], 4, 77));
    assert.equal(round.type, 'appendEntriesReply');
    if (round.type === 'appendEntriesReply') assert.equal(round.roundId, 77);
  } finally {
    group.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot installation validates chunks, digests, state and log suffix rules', () => {
  const dir = tempDir('novadb-raft-snapshot-');
  const store = new StateStore(join(dir, 'cluster'));
  const clock = { t: 1000 };
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'f',
    members: ['f', 'p'],
    store,
    config: parseRaftConfig(TEST_CONFIG),
    now: () => clock.t,
    random: (min) => min,
    send: async () => {
      throw new Error('snapshot test never sends');
    },
  });
  try {
    const state = emptyKvState();
    applyToState(state, { op: 'SET', key: 'k', value: 'snap' }, 1, 1);
    const text = serializeKvState(state);
    const digest = chainDigest(text);
    const bytes = Buffer.from(text, 'utf8');
    const half = Math.floor(bytes.length / 2);
    const chunk = (offset: number, end: number): string => bytes.subarray(offset, end).toString('base64');
    const snapshotMessage = (
      overrides: Partial<InstallSnapshotMessage>,
    ): InstallSnapshotMessage => ({
      type: 'installSnapshot',
      groupId: '1',
      term: 2,
      leaderId: 'p',
      snapshotIndex: 2,
      snapshotTerm: 1,
      offset: 0,
      total: bytes.length,
      digest,
      data: chunk(0, half),
      done: false,
      ...overrides,
    });
    group.receive(appendMessage('1', 2, 'p', 0, 0, [], 0));
    assert.deepEqual(group.receive(snapshotMessage({ term: 1, snapshotIndex: 0, snapshotTerm: 0 })), {
      type: 'installSnapshotReply',
      term: 2,
      ok: false,
      nextOffset: 0,
    });
    assert.deepEqual(group.receive(snapshotMessage({})), {
      type: 'installSnapshotReply',
      term: 2,
      ok: true,
      nextOffset: half,
    });
    assert.deepEqual(group.receive(snapshotMessage({ offset: 0 })), {
      type: 'installSnapshotReply',
      term: 2,
      ok: false,
      nextOffset: half,
    });
    assert.deepEqual(
      group.receive(snapshotMessage({ offset: half, data: chunk(half, bytes.length), done: true })),
      { type: 'installSnapshotReply', term: 2, ok: true, nextOffset: bytes.length },
    );
    assert.equal(group.snapshotIndex, 2);
    assert.equal(group.localValue('k'), 'snap');
    assert.deepEqual(
      group.receive(snapshotMessage({ offset: half, data: chunk(half, bytes.length), done: true })),
      { type: 'installSnapshotReply', term: 2, ok: true, nextOffset: bytes.length },
    );
    assert.deepEqual(
      group.receive(snapshotMessage({ snapshotIndex: 3, offset: 0, total: bytes.length + 4, done: true })),
      { type: 'installSnapshotReply', term: 2, ok: false, nextOffset: half },
    );
    assert.deepEqual(
      group.receive(
        snapshotMessage({
          snapshotIndex: 4,
          digest: '0'.repeat(64),
          done: true,
          offset: 0,
          data: bytes.toString('base64'),
          total: bytes.length,
        }),
      ),
      { type: 'installSnapshotReply', term: 2, ok: false, nextOffset: 0 },
    );
    const notJson = Buffer.from('not-json', 'utf8');
    assert.deepEqual(
      group.receive(
        snapshotMessage({
          snapshotIndex: 4,
          snapshotTerm: 1,
          offset: 0,
          total: notJson.length,
          data: notJson.toString('base64'),
          digest: chainDigest('not-json'),
          done: true,
        }),
      ),
      { type: 'installSnapshotReply', term: 2, ok: false, nextOffset: 0 },
    );
    const badState = Buffer.from('{"kv":1,"requests":{}}', 'utf8');
    assert.deepEqual(
      group.receive(
        snapshotMessage({
          snapshotIndex: 4,
          snapshotTerm: 1,
          offset: 0,
          total: badState.length,
          data: badState.toString('base64'),
          digest: chainDigest(badState.toString('utf8')),
          done: true,
        }),
      ),
      { type: 'installSnapshotReply', term: 2, ok: false, nextOffset: 0 },
    );

    const belowSnapshot = group.receive(appendMessage('1', 2, 'p', 1, 0, [], 0));
    assert.deepEqual(belowSnapshot, {
      type: 'appendEntriesReply',
      term: 2,
      success: false,
      matchIndex: 2,
      conflictIndex: 3,
    });
    const append = (entries: readonly RaftLogEntry[], commit: number): void => {
      const reply = group.receive(appendMessage('1', 2, 'p', 2, 1, entries, commit));
      assert.equal(reply.type, 'appendEntriesReply');
    };
    append([logEntry(3, 1, 'x'), logEntry(4, 2, 'y')], 3);
    const state3 = emptyKvState();
    applyToState(state3, { op: 'SET', key: 'k', value: 'snap' }, 1, 1);
    applyToState(state3, { op: 'SET', key: 'x', value: 'x-3' }, 3, 1);
    const text3 = serializeKvState(state3);
    const bytes3 = Buffer.from(text3, 'utf8');
    const kept = group.receive(
      snapshotMessage({
        snapshotIndex: 3,
        snapshotTerm: 1,
        offset: 0,
        total: bytes3.length,
        data: bytes3.toString('base64'),
        digest: chainDigest(text3),
        done: true,
      }),
    );
    assert.deepEqual(kept, { type: 'installSnapshotReply', term: 2, ok: true, nextOffset: bytes3.length });
    assert.equal(group.snapshotIndex, 3);
    assert.equal(group.lastLogIndex, 4);
    const skipped = group.receive(
      appendMessage(
        '1',
        2,
        'p',
        3,
        1,
        [{ index: 2, term: 1, command: { op: 'NOOP' } }, logEntry(4, 2, 'y')],
        3,
      ),
    );
    assert.equal(skipped.type, 'appendEntriesReply');
    if (skipped.type === 'appendEntriesReply') {
      assert.equal(skipped.success, true);
      assert.equal(skipped.matchIndex, 4);
    }
    // A different snapshot digest resets the incoming buffer before completion.
    const streamText = serializeKvState(state);
    const streamBytes = Buffer.from(streamText, 'utf8');
    const streamDigest = chainDigest(streamText);
    assert.equal(
      (group.receive(snapshotMessage({ snapshotIndex: 5, snapshotTerm: 2, digest: streamDigest, total: streamBytes.length, offset: 0, data: streamBytes.toString('base64'), done: false })) as { ok: boolean }).ok,
      true,
    );
    assert.equal(
      (group.receive(snapshotMessage({ snapshotIndex: 5, snapshotTerm: 2, digest: 'f'.repeat(64), total: streamBytes.length, offset: 0, data: streamBytes.toString('base64'), done: false })) as { ok: boolean }).ok,
      true,
    );
    const keptEntry = group.receive(appendMessage('1', 2, 'p', 4, 2, [logEntry(5, 2, 'z')], 4));
    assert.equal(keptEntry.type, 'appendEntriesReply');

    const dir2 = tempDir('novadb-raft-snapshot2-');
    const store2 = new StateStore(join(dir2, 'cluster'));
    const other = new RaftGroup({
      groupId: '1',
      nodeId: 'f',
      members: ['f', 'p'],
      store: store2,
      config: parseRaftConfig(TEST_CONFIG),
      now: () => clock.t,
      random: (min) => min,
      send: async () => {
        throw new Error('unused');
      },
    });
    try {
      other.receive(appendMessage('1', 2, 'p', 0, 0, [logEntry(1, 9, 'div'), logEntry(2, 9, 'div')], 0));
      const installed = other.receive(snapshotMessage({ snapshotIndex: 2, snapshotTerm: 1, done: true, offset: 0, data: bytes.toString('base64'), total: bytes.length }));
      assert.equal(installed.type, 'installSnapshotReply');
      assert.equal(other.snapshotIndex, 2);
      assert.equal(other.lastLogIndex, 2);
    } finally {
      other.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    group.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('leader replays snapshot chunks to a lagging follower and converges', async () => {
  const blocked = new Set<string>([
    'n1>n3',
    'n2>n3',
    'n3>n1',
    'n3>n2',
  ]);
  const harness = createHarness({
    blocked,
    config: { ...TEST_CONFIG, snapshotThresholdEntries: 2, snapshotChunkBytes: 1024 },
  });
  try {
    const { nodes, clock } = harness;
    const n1 = nodes.get('n1')!.group;
    const n2 = nodes.get('n2')!.group;
    const n3 = nodes.get('n3')!.group;
    clock.t = 1500;
    n1.tick(clock.t);
    await flush();
    assert.equal(n1.role, 'leader');
    await n1.propose({ op: 'SET', key: 'big-a', value: 'a'.repeat(3000) }, { timeoutMs: 100 });
    await n1.propose({ op: 'SET', key: 'big-b', value: 'b'.repeat(3000) }, { timeoutMs: 100 });
    await flush();
    assert.ok(n1.snapshotIndex >= 2);
    assert.equal(n3.appliedIndex, 0);
    blocked.clear();
    clock.t += 30;
    n1.tick(clock.t);
    await flush(80);
    assert.equal(n3.snapshotIndex, n1.snapshotIndex);
    assert.equal(n3.stateDigest(), n1.stateDigest());
    assert.equal(n3.localValue('big-a'), 'a'.repeat(3000));
    await n1.propose({ op: 'SET', key: 'after', value: 'ok' }, { timeoutMs: 100 });
    await flush(40);
    assert.equal(n3.localValue('after'), 'ok');
    assert.equal(n2.localValue('after'), 'ok');
    assert.equal(n3.stateDigest(), n1.stateDigest());
  } finally {
    harness.cleanup();
  }
});

test('default eight-megabyte snapshot chunk boundary transfers in two frames', async () => {
  const blocked = new Set<string>(['n1>n3', 'n2>n3', 'n3>n1', 'n3>n2']);
  const harness = createHarness({
    blocked,
    config: parseRaftConfig({
      electionTimeoutMs: 100,
      heartbeatIntervalMs: 20,
      leaseDurationMs: 60,
      rpcTimeoutMs: 200,
      snapshotThresholdEntries: 1,
    }),
  });
  try {
    const { nodes, clock } = harness;
    const n1 = nodes.get('n1')!.group;
    const n3 = nodes.get('n3')!.group;
    clock.t = 1500;
    n1.tick(clock.t);
    await flush();
    const big = 'm'.repeat(8 * 1024 * 1024);
    const result = await n1.propose({ op: 'SET', key: 'mega', value: big }, { timeoutMs: 200 });
    assert.equal(result.ok, true);
    await flush();
    assert.ok(n1.snapshotIndex >= 1);
    blocked.clear();
    clock.t += 30;
    n1.tick(clock.t);
    await flush(120);
    assert.equal(n3.localValue('mega'), big);
    assert.equal(n3.stateDigest(), n1.stateDigest());
  } finally {
    harness.cleanup();
  }
});

test('stale, malformed and higher-term replies are handled without corrupting leadership', async () => {
  let mode = 'wrong-type';
  const harness = createHarness({
    ids: ['n1', 'n2', 'n3'],
    intercept: async (_from, to, message, reply) => {
      if (mode === 'wrong-type' && to === 'n3' && message.type === 'appendEntries') {
        return { type: 'requestVoteReply', term: 1, granted: false };
      }
      if (mode === 'wrong-vote-reply' && to === 'n3' && message.type === 'requestVote') {
        return { type: 'appendEntriesReply', term: 1, success: false, matchIndex: 0 };
      }
      if (mode === 'lower-term' && to === 'n3' && message.type === 'appendEntries' && reply.type === 'appendEntriesReply') {
        return { ...reply, term: reply.term - 1 };
      }
      if (mode === 'conflict-missing' && to === 'n3' && message.type === 'appendEntries' && reply.type === 'appendEntriesReply') {
        return { type: 'appendEntriesReply', term: reply.term, success: false, matchIndex: 0 };
      }
      if (mode === 'higher-term' && message.type === 'appendEntries' && reply.type === 'appendEntriesReply') {
        return { ...reply, term: reply.term + 5 };
      }
      return reply;
    },
  });
  try {
    const { nodes, clock } = harness;
    const n1 = nodes.get('n1')!.group;
    mode = 'wrong-vote-reply';
    clock.t = 1500;
    n1.tick(clock.t);
    await flush(40);
    assert.equal(n1.role, 'leader');
    mode = 'wrong-type';
    const accepted = await n1.propose({ op: 'SET', key: 'a', value: '1' }, { timeoutMs: 100 });
    assert.equal(accepted.ok, true);
    mode = 'lower-term';
    await n1.propose({ op: 'SET', key: 'a', value: '2' }, { timeoutMs: 100 });
    mode = 'conflict-missing';
    await n1.propose({ op: 'SET', key: 'a', value: '3' }, { timeoutMs: 100 });
    mode = 'higher-term';
    await assert.rejects(
      () => n1.propose({ op: 'SET', key: 'a', value: '4' }, { timeoutMs: 200 }),
      isNova('E_NOT_LEADER'),
    );
    assert.equal(n1.role, 'follower');
    assert.ok(n1.term >= 6);
  } finally {
    harness.cleanup();
  }
});

test('delayed replies after leadership is regained are ignored', async () => {
  const state: { release: (() => void) | null; delayed: Promise<void> | null; delayNext: boolean } = {
    release: null,
    delayed: null,
    delayNext: false,
  };
  const harness = createHarness({
    ids: ['n1', 'n2'],
    intercept: async (_from, to, message, reply) => {
      if (state.delayNext && message.type === 'appendEntries' && to === 'n2' && state.delayed === null) {
        state.delayed = new Promise<void>((resolve) => {
          state.release = resolve;
        });
        await state.delayed;
        return { ...(reply as { type: string; [key: string]: unknown }), term: 1 } as ClusterMessage;
      }
      return reply;
    },
  });
  try {
    const { nodes, clock } = harness;
    const n1 = nodes.get('n1')!.group;
    clock.t = 1500;
    n1.tick(clock.t);
    await flush();
    assert.equal(n1.role, 'leader');
    state.delayNext = true;
    const pending = n1.propose({ op: 'SET', key: 'stale', value: 'x' }, { timeoutMs: 2000 });
    pending.catch(() => undefined);
    await flush(4);
    // Higher-term leader forces n1 to step down, then n1 is re-elected in a new term.
    n1.receive(appendMessage('1', 50, 'n2', 0, 0, [], 0));
    assert.equal(n1.role, 'follower');
    clock.t += 200;
    n1.tick(clock.t);
    await flush();
    // n2 does not vote in this harness because its intercepted reply is still held.
    state.release?.();
    await flush(10);
    await assert.rejects(() => pending, isNova('E_NOT_LEADER'));
    state.delayed = null;
  } finally {
    harness.cleanup();
  }
});

test('candidate steps down on a higher-term vote reply', async () => {
  const dir = tempDir('novadb-raft-higher-vote-');
  const store = new StateStore(join(dir, 'cluster'));
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'a',
    members: ['a', 'b'],
    store,
    config: parseRaftConfig(TEST_CONFIG),
    now: () => 1000,
    random: (min) => min,
    send: async (_peer, message) => {
      assert.equal(message.type, 'requestVote');
      return {
        type: 'requestVoteReply',
        term: (message as RequestVoteMessage).term + 4,
        granted: false,
      };
    },
  });
  try {
    group.start();
    group.start();
    group.tick(2000);
    await flush(10);
    assert.equal(group.role, 'follower');
    assert.equal(group.term, 5);
  } finally {
    group.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('five-node quorum waits for multiple acknowledgements', async () => {
  const harness = createHarness({ ids: ['a', 'b', 'c', 'd', 'e'] });
  try {
    const { nodes, clock } = harness;
    const leader = nodes.get('a')!.group;
    clock.t = 1500;
    leader.tick(clock.t);
    await flush(60);
    assert.equal(leader.role, 'leader');
    assert.ok(leader.term >= 1);
    const result = await leader.propose({ op: 'SET', key: 'k', value: 'v' }, { timeoutMs: 100 });
    assert.equal(result.applied >= 2, true);
    const proof = await leader.readIndex(100);
    assert.equal(proof.mode, 'READ_INDEX');
    assert.equal(proof.index >= 2, true);
  } finally {
    harness.cleanup();
  }
});

test('leader advances commit only through a current-term majority', async () => {
  const dir = tempDir('novadb-raft-oldterm-');
  const store = new StateStore(join(dir, 'cluster'));
  const persisted: PersistedGroupState = {
    formatVersion: 1,
    groupId: '1',
    currentTerm: 1,
    votedFor: null,
    commitIndex: 0,
    log: [{ index: 1, term: 1, command: { op: 'SET', key: 'a', value: '1' } }],
    snapshot: null,
  };
  store.save('1', persisted);
  const clock = { t: 1000 };
  let heartbeatWave = 0;
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'l',
    members: ['l', 'p', 'q'],
    store,
    config: parseRaftConfig(TEST_CONFIG),
    now: () => clock.t,
    random: (min) => min,
    send: async (_peer, message) => {
      if (message.type === 'requestVote') {
        return { type: 'requestVoteReply', term: message.term, granted: true };
      }
      if (message.type === 'appendEntries') {
        heartbeatWave += 1;
        const matchIndex =
          heartbeatWave <= 2
            ? 1
            : Math.min(message.prevLogIndex + message.entries.length, 2);
        return { type: 'appendEntriesReply', term: message.term, success: true, matchIndex };
      }
      return { type: 'rpcError', code: 'E_INTERNAL', detail: 'unexpected message' };
    },
  });
  try {
    clock.t = 1500;
    group.tick(clock.t);
    await flush(30);
    assert.equal(group.role, 'leader');
    assert.equal(group.term, 2);
    assert.equal(group.commitIndex, 0);
    assert.equal(group.appliedIndex, 0);
    clock.t = 1530;
    group.tick(clock.t);
    await flush(30);
    assert.equal(group.commitIndex, 2);
    assert.equal(group.appliedIndex, 2);
    assert.equal(group.localValue('a'), '1');
  } finally {
    group.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

interface SnapshotScript {
  readonly group: RaftGroup;
  readonly clock: { t: number };
  readonly sent: Array<{ readonly peer: string; readonly message: ClusterMessage }>;
  setMode(mode: string): void;
  advance(): Promise<void>;
  cleanup(): void;
}

async function createSnapshotScript(): Promise<SnapshotScript> {
  const dir = tempDir('novadb-raft-snapshot-script-');
  const store = new StateStore(join(dir, 'cluster'));
  const clock = { t: 1000 };
  const sent: Array<{ readonly peer: string; readonly message: ClusterMessage }> = [];
  let currentMode = 'wrong-type';
  let advanced = false;
  let groupRef: RaftGroup | null = null;
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'l',
    members: ['l', 'p', 'q'],
    store,
    config: parseRaftConfig({
      ...TEST_CONFIG,
      snapshotThresholdEntries: 2,
      snapshotChunkBytes: 1024,
    }),
    now: () => clock.t,
    random: (min) => min,
    send: async (peer, message) => {
      sent.push({ peer, message });
      if (message.type === 'requestVote') {
        return { type: 'requestVoteReply', term: message.term, granted: true };
      }
      if (message.type === 'appendEntries') {
        if (peer === 'q') {
          return {
            type: 'appendEntriesReply',
            term: message.term,
            success: false,
            matchIndex: 0,
            conflictIndex: 1,
          };
        }
        return {
          type: 'appendEntriesReply',
          term: message.term,
          success: true,
          matchIndex: message.prevLogIndex + message.entries.length,
        };
      }
      if (message.type === 'installSnapshot') {
        const chunkLength = Buffer.from(message.data, 'base64').length;
        if (currentMode === 'wrong-type') {
          return { type: 'requestVoteReply', term: 1, granted: false };
        }
        if (currentMode === 'lower-term') {
          return {
            type: 'installSnapshotReply',
            term: 0,
            ok: true,
            nextOffset: message.offset + chunkLength,
          };
        }
        if (currentMode === 'true-same') {
          return { type: 'installSnapshotReply', term: 1, ok: true, nextOffset: 0 };
        }
        if (currentMode === 'false-same') {
          return { type: 'installSnapshotReply', term: 1, ok: false, nextOffset: 0 };
        }
        if (currentMode === 'false-advance') {
          if (!advanced) {
            advanced = true;
            return {
              type: 'installSnapshotReply',
              term: 1,
              ok: false,
              nextOffset: message.offset + chunkLength,
            };
          }
          return { type: 'installSnapshotReply', term: 1, ok: false, nextOffset: message.offset };
        }
        if (currentMode === 'higher-term') {
          return {
            type: 'installSnapshotReply',
            term: 9,
            ok: true,
            nextOffset: message.total,
          };
        }
        if (currentMode === 'role-change') {
          groupRef?.receive(appendMessage('1', 5, 'z', 0, 0, [], 0));
          return {
            type: 'installSnapshotReply',
            term: 1,
            ok: true,
            nextOffset: message.total,
          };
        }
        return { type: 'rpcError', code: 'E_INTERNAL', detail: 'unhandled mode' };
      }
      return { type: 'rpcError', code: 'E_INTERNAL', detail: 'unexpected message' };
    },
  });
  groupRef = group;
  clock.t = 1500;
  group.tick(clock.t);
  await flush(60);
  await group.propose({ op: 'SET', key: 'big', value: 'x'.repeat(2000) }, { timeoutMs: 100 });
  await flush(40);
  return {
    group,
    clock,
    sent,
    setMode(next: string) {
      currentMode = next;
      advanced = false;
    },
    async advance() {
      clock.t += 30;
      group.tick(clock.t);
      await flush(30);
    },
    cleanup() {
      group.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('leader handles every snapshot reply refusal and offset negotiation path', async () => {
  const first = await createSnapshotScript();
  try {
    assert.equal(first.group.role, 'leader');
    assert.equal(first.group.term, 1);
    assert.equal(first.group.snapshotIndex, 2);
    assert.ok(
      first.sent.some(
        (entry) => entry.peer === 'q' && entry.message.type === 'installSnapshot',
      ),
    );
    assert.equal(first.group.replicationState().matchIndex['q'], 0);

    first.setMode('lower-term');
    await first.advance();
    assert.equal(first.group.role, 'leader');
    assert.equal(first.group.replicationState().matchIndex['q'], 0);

    first.setMode('true-same');
    await first.advance();
    assert.equal(first.group.replicationState().matchIndex['q'], 0);

    first.setMode('false-same');
    await first.advance();
    assert.equal(first.group.replicationState().matchIndex['q'], 0);

    first.setMode('false-advance');
    const before = first.sent.length;
    await first.advance();
    const advances = first.sent
      .slice(before)
      .filter((entry) => entry.message.type === 'installSnapshot');
    assert.ok(advances.length >= 2);
    assert.ok(
      advances.some(
        (entry) =>
          entry.message.type === 'installSnapshot' && entry.message.offset === 1024,
      ),
    );
    assert.equal(first.group.replicationState().matchIndex['q'], 0);

    first.setMode('higher-term');
    await first.advance();
    assert.equal(first.group.role, 'follower');
    assert.equal(first.group.term, 9);
  } finally {
    first.cleanup();
  }

  const second = await createSnapshotScript();
  try {
    assert.equal(second.group.role, 'leader');
    second.setMode('role-change');
    await second.advance();
    assert.equal(second.group.role, 'follower');
    assert.equal(second.group.term, 5);
    assert.equal(second.group.replicationState().matchIndex['q'], 0);
  } finally {
    second.cleanup();
  }
});

test('helper state methods stay deterministic for diagnostics', () => {
  const state: KvState = emptyKvState();
  applyToState(state, { op: 'SET', key: 'b', value: '2' }, 1, 1);
  applyToState(state, { op: 'SET', key: 'a', value: '1' }, 2, 1);
  assert.equal(stateDigest(state), stateDigest({ kv: { a: '1', b: '2' }, requests: {} }));
});
