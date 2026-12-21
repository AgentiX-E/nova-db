import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, NovaError } from '@agentix-e/novadb-node';
import {
  CLUSTER_ENGINE_LIMITS,
  KvReplica,
  RaftGroup,
  isKvLogEntry,
  parseRaftConfig,
  type RaftConfig,
  type RaftLogEntry,
} from '../src/raft.ts';
import { assignNodeNumbers, ClusterRaftTransport } from '../src/raft-transport.ts';
import { decodeSnapshotPayload, type AppliedOutcome } from '../src/state.ts';

const TEST_CONFIG: Partial<RaftConfig> = {
  electionTimeoutMs: 150,
  heartbeatIntervalMs: 30,
  leaseDurationMs: 80,
  rpcTimeoutMs: 100,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 10,
};

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-cluster-resource-'));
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

interface HarnessNode {
  readonly id: string;
  readonly group: RaftGroup;
  readonly dir: string;
}

interface Harness {
  readonly ids: readonly string[];
  readonly nodes: Map<string, HarnessNode>;
  startAll(): Promise<void>;
  leader(): Promise<HarnessNode>;
  cleanup(): Promise<void>;
}

function createHarness(): Harness {
  const ids = ['n1', 'n2', 'n3'];
  const identity = assignNodeNumbers(ids);
  const config = parseRaftConfig(TEST_CONFIG);
  const nodes = new Map<string, HarnessNode>();
  const transports = new Map<string, ClusterRaftTransport>();
  for (const id of ids) {
    const dir = tempDir();
    const transport = new ClusterRaftTransport({
      identity,
      nodeId: id,
      sendFrame: async (peerId, message) => {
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
    });
    nodes.set(id, { id, group, dir });
  }
  return {
    ids,
    nodes,
    async startAll() {
      for (const id of ids) await (nodes.get(id) as HarnessNode).group.start();
    },
    async leader() {
      let found: HarnessNode | null = null;
      await waitFor(() => {
        const leaders = ids
          .map((id) => nodes.get(id) as HarnessNode)
          .filter((node) => node.group.role === 'leader');
        if (leaders.length !== 1) return false;
        found = leaders[0] as HarnessNode;
        return true;
      }, 6000);
      return found as unknown as HarnessNode;
    },
    async cleanup() {
      for (const node of nodes.values()) {
        try {
          await node.group.stop();
        } catch {
          // Best-effort cleanup of already stopped test groups.
        }
      }
      for (const node of nodes.values()) rmSync(node.dir, { recursive: true, force: true });
    },
  };
}

test('single-node group commits table, item, view and tenancy records through the shared log', async () => {
  const dir = tempDir();
  const transport = new ClusterRaftTransport({
    identity: assignNodeNumbers(['solo']),
    nodeId: 'solo',
    sendFrame: () => undefined,
  });
  const applied: RaftLogEntry[] = [];
  const outcomes: AppliedOutcome[] = [];
  const group = new RaftGroup({
    groupId: '1',
    nodeId: 'solo',
    members: ['solo'],
    dataDir: dir,
    config: parseRaftConfig(TEST_CONFIG),
    transport,
    onApplied: (entry, outcome) => {
      applied.push(entry);
      outcomes.push(outcome);
    },
  });
  try {
    await assert.rejects(
      () =>
        group.executeResource(
          (planner) => planner.createTable({ tableName: 't', key: { partitionKey: 'pk' } }),
          20,
        ),
      isNova('E_NOT_LEADER'),
    );
    await group.start();
    await waitFor(async () => group.role === 'leader' && (await group.isLeader()));

    const created = await group.executeResource(
      (planner) => planner.createTable({ tableName: 'orders', key: { partitionKey: 'pk', sortKey: 'sk' } }),
      1000,
    );
    assert.equal(created.result.table.name, 'orders');
    assert.equal(created.duplicate, false);
    assert.equal(created.lsn, 1);
    assert.ok(created.index > 0);
    assert.equal(group.resourceEngine().getTable('orders').name, 'orders');
    assert.equal(group.resourceEngine().getItem('orders', { partitionKey: 'a', sortKey: '1' }), null);
    const resourceEntries = applied.filter((entry) => !isKvLogEntry(entry));
    assert.equal(resourceEntries.length, 1);
    const firstEntry = resourceEntries[0];
    assert.ok(firstEntry !== undefined && !isKvLogEntry(firstEntry));
    assert.equal(firstEntry.resource.lsn, 1);
    assert.equal(firstEntry.resource.mutations[0]?.type, 'CREATE_TABLE');
    assert.deepEqual(outcomes.at(-1), {
      ok: true,
      value: null,
      previous: null,
      applied: created.index,
      term: 1,
      duplicate: false,
    });

    const idem = { scope: 'orders', key: 'put-1', digest: 'digest-1' };
    const put = await group.executeResource(
      (planner) => planner.putItem('orders', { partitionKey: 'a', sortKey: '1' }, { amount: 5 }, { idem }),
      1000,
    );
    assert.equal(put.duplicate, false);
    assert.equal(put.lsn, 2);
    assert.deepEqual(
      group.resourceEngine().getItem('orders', { partitionKey: 'a', sortKey: '1' })?.value,
      { amount: 5 },
    );
    const countBeforeDuplicate = applied.length;
    const duplicate = await group.executeResource(
      (planner) => planner.putItem('orders', { partitionKey: 'a', sortKey: '1' }, { amount: 9 }, { idem }),
      1000,
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.lsn, 2);
    assert.equal(duplicate.index, group.appliedIndex);
    assert.deepEqual(duplicate.result, put.result);
    assert.equal(applied.length, countBeforeDuplicate);
    const noRecord = await group.executeResource(
      (planner) => planner.deleteItem('orders', { partitionKey: 'missing', sortKey: '1' }),
      1000,
    );
    assert.equal(noRecord.result.deleted, false);
    assert.equal(noRecord.lsn, 2);
    assert.equal(noRecord.index, group.appliedIndex);
    assert.equal(applied.length, countBeforeDuplicate);

    const viewed = await group.executeResource(
      (planner) => planner.createView({ name: 'orders_sql', lang: 'sql', columns: { id: 'INT64' } }),
      1000,
    );
    assert.equal(viewed.duplicate, false);
    assert.equal(viewed.lsn, 3);
    assert.equal(group.resourceEngine().getView('orders_sql').name, 'orders_sql');

    const tenanted = await group.executeResource(
      (planner) =>
        planner.createTenant(
          {
            tenantId: 'acme',
            displayName: 'Acme',
            quota: { concurrency: 4, rows: 100, bytes: 10_000 },
          },
          'root@platform',
        ),
      1000,
    );
    assert.equal(tenanted.lsn, 4);
    assert.equal(group.resourceEngine().getTenant('acme', 'root@platform').tenantId, 'acme');

    const concurrent = await Promise.all([
      group.executeResource(
        (planner) => planner.putItem('orders', { partitionKey: 'b', sortKey: '1' }, { amount: 1 }),
        1000,
      ),
      group.executeResource(
        (planner) => planner.putItem('orders', { partitionKey: 'b', sortKey: '2' }, { amount: 2 }),
        1000,
      ),
    ]);
    const lsnSet = new Set(concurrent.map((outcome) => outcome.lsn));
    assert.equal(lsnSet.size, 2);
    assert.equal(group.resourceEngine().lsn, 6);
    assert.deepEqual(
      group.resourceEngine().getItem('orders', { partitionKey: 'b', sortKey: '1' })?.value,
      { amount: 1 },
    );
    assert.deepEqual(
      group.resourceEngine().getItem('orders', { partitionKey: 'b', sortKey: '2' })?.value,
      { amount: 2 },
    );
    const stagedRecords: number[] = [];
    for (const entry of applied) {
      if (!isKvLogEntry(entry)) stagedRecords.push(entry.resource.lsn);
    }
    assert.deepEqual(stagedRecords, [1, 2, 3, 4, 5, 6]);

    const digestBeforeSnapshot = group.stateDigest();
    const snapshot = await group.createSnapshot();
    assert.equal(snapshot.digest, digestBeforeSnapshot);
    assert.equal(snapshot.appliedIndex, group.appliedIndex);
    await group.stop();
    const restarted = new RaftGroup({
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
    await restarted.start();
    try {
      await waitFor(async () => restarted.role === 'leader' && (await restarted.isLeader()));
      assert.equal(restarted.resourceEngine().lsn, 6);
      assert.equal(restarted.stateDigest(), digestBeforeSnapshot);
      assert.deepEqual(
        restarted.resourceEngine().getItem('orders', { partitionKey: 'b', sortKey: '2' })?.value,
        { amount: 2 },
      );
      const afterRestart = await restarted.executeResource(
        (planner) => planner.putItem('orders', { partitionKey: 'c', sortKey: '1' }, { amount: 3 }),
        1000,
      );
      assert.equal(afterRestart.lsn, 7);
    } finally {
      await restarted.stop();
    }
  } finally {
    await group.stop().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replicated resource entries converge followers and survive a leader switch', async () => {
  const harness = createHarness();
  try {
    await harness.startAll();
    const leader = await harness.leader();
    const table = await leader.group.executeResource(
      (planner) => planner.createTable({ tableName: 'events', key: { partitionKey: 'pk' } }),
      2000,
    );
    assert.equal(table.lsn, 1);
    const put = await leader.group.executeResource(
      (planner) => planner.putItem('events', { partitionKey: 'e1' }, { count: 1 }),
      2000,
    );
    assert.equal(put.lsn, 2);
    await waitFor(() => {
      for (const node of harness.nodes.values()) {
        if (node.group.resourceEngine().lsn !== 2) return false;
        const item = node.group.resourceEngine().getItem('events', { partitionKey: 'e1' });
        if (item === null) return false;
      }
      return true;
    });
    for (const node of harness.nodes.values()) {
      assert.equal(node.group.stateDigest(), leader.group.stateDigest());
      assert.deepEqual(node.group.resourceEngine().getItem('events', { partitionKey: 'e1' })?.value, {
        count: 1,
      });
    }

    await leader.group.stop();
    let nextLeader: HarnessNode | null = null;
    await waitFor(() => {
      const leaders = [...harness.nodes.values()].filter(
        (node) => node.id !== leader.id && node.group.role === 'leader',
      );
      if (leaders.length !== 1) return false;
      nextLeader = leaders[0] as HarnessNode;
      return true;
    }, 6000);
    const successor = nextLeader as unknown as HarnessNode;
    assert.notEqual(successor.id, leader.id);
    const nextPut = await successor.group.executeResource(
      (planner) => planner.putItem('events', { partitionKey: 'e2' }, { count: 2 }),
      2000,
    );
    assert.equal(nextPut.lsn, 3);
    assert.equal(nextPut.duplicate, false);
    assert.deepEqual(successor.group.resourceEngine().getItem('events', { partitionKey: 'e1' })?.value, {
      count: 1,
    });
    assert.deepEqual(successor.group.resourceEngine().getItem('events', { partitionKey: 'e2' })?.value, {
      count: 2,
    });
    const other = [...harness.nodes.values()].find(
      (node) => node.id !== leader.id && node.id !== successor.id,
    ) as HarnessNode;
    await waitFor(() => other.group.resourceEngine().lsn === 3);
    assert.deepEqual(other.group.resourceEngine().getItem('events', { partitionKey: 'e2' })?.value, {
      count: 2,
    });
  } finally {
    await harness.cleanup();
  }
});

test('kv replica applies resource payloads, snapshots engine state and reports missing outcomes', async () => {
  const replica = new KvReplica(3, undefined);
  assert.equal(replica.engineRevision(), 0);
  assert.equal(replica.resourceOutcomeAt(1), undefined);
  assert.throws(() => replica.requireResourceOutcome(1), isNova('E_INTERNAL'));

  const staging = Engine.openStaging({ limits: CLUSTER_ENGINE_LIMITS });
  staging.createTable({ tableName: 'orders', key: { partitionKey: 'pk' } });
  staging.putItem(
    'orders',
    { partitionKey: 'a' },
    { amount: 1 },
    { idem: { scope: 'orders', key: 'put-1', digest: 'digest-1' } },
  );
  const records = staging.takeStagedRecords();
  assert.equal(records.length, 2);
  const [createRecord, idemRecord] = records;
  assert.ok(createRecord !== undefined && idemRecord !== undefined);

  const applyResource = (index: number, record: unknown): Promise<void> =>
    replica.apply({ index, term: 1, command: 'exec', data: JSON.stringify({ record }) });
  await applyResource(1, createRecord);
  assert.equal(replica.engineRevision(), 1);
  assert.equal(replica.resourceOutcomeAt(1)?.duplicate, false);
  assert.equal(replica.requireResourceOutcome(1).applied, 1);
  await replica.apply({
    index: 2,
    term: 1,
    command: 'exec',
    data: JSON.stringify({ command: { op: 'SET', key: 'k', value: 'v' }, requestId: 'r1' }),
  });
  assert.equal(replica.value('k'), 'v');
  assert.equal(replica.engineRevision(), 1);
  await applyResource(3, idemRecord);
  assert.equal(replica.engineRevision(), 2);
  assert.equal(replica.requireResourceOutcome(3).duplicate, false);
  assert.deepEqual(replica.engine().getItem('orders', { partitionKey: 'a' })?.value, { amount: 1 });
  await applyResource(4, { ...idemRecord, lsn: 3, mutations: [] });
  assert.equal(replica.requireResourceOutcome(4).duplicate, true);
  assert.equal(replica.requireResourceOutcome(4).applied, 2);
  assert.equal(replica.engineRevision(), 3);

  const snapshot = decodeSnapshotPayload(await replica.snapshot());
  assert.equal(snapshot.formatVersion, 2);
  assert.equal(snapshot.engine.lsn, 3);
  assert.equal(snapshot.engine.tables.length, 1);
  const restored = new KvReplica(3, undefined);
  await restored.restore(await replica.snapshot());
  assert.equal(restored.engineRevision(), 1);
  assert.equal(restored.digest(), replica.digest());
  assert.equal(restored.outcomeAt(1), undefined);
  assert.equal(restored.resourceOutcomeAt(1), undefined);
  assert.deepEqual(restored.engine().getItem('orders', { partitionKey: 'a' })?.value, { amount: 1 });
  assert.equal(restored.value('k'), 'v');
});
