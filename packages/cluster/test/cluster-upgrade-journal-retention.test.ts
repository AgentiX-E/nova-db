import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClusterMember } from '@agentix-e/db-cluster/assemblers';
import type {
  RollingUpgradeEvent,
  RollingUpgradePlan,
  RollingUpgradeStatus,
} from '@agentix-e/db-node/rollingupgrade';
import {
  CLUSTER_UPGRADE_JOURNAL_DEFAULT_COMPACT_BYTES,
  CLUSTER_UPGRADE_JOURNAL_DEFAULT_MAX_PLANS,
  CLUSTER_UPGRADE_JOURNAL_FILE,
  CLUSTER_UPGRADE_JOURNAL_MAX_COMPACT_BYTES,
  CLUSTER_UPGRADE_JOURNAL_MAX_PLANS,
  CLUSTER_UPGRADE_JOURNAL_MIN_COMPACT_BYTES,
  ClusterNode,
  ClusterUpgradeJournal,
  ClusterUpgradeSurface,
  parseClusterNodeConfig,
  parseUpgradeJournalSettings,
  type ClusterUpgradePorts,
} from '../src/index.ts';
import { ClusterConfigError, type RaftConfig } from '../src/raft.ts';

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 400,
  heartbeatIntervalMs: 40,
  leaseDurationMs: 120,
  rpcTimeoutMs: 200,
  snapshotThresholdEntries: 8,
  tickIntervalMs: 10,
};

const MEMBERS: readonly ClusterMember[] = [
  { id: 'n1', role: 'follower', zone: 'z1' },
  { id: 'n2', role: 'follower', zone: 'z2' },
  { id: 'n3', role: 'leader', zone: 'z3' },
];

const SOLO: readonly ClusterMember[] = [{ id: 'solo', role: 'leader', zone: 'z1' }];

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-journal-retention-'));
}

function planOf(overrides: Partial<RollingUpgradePlan> = {}): RollingUpgradePlan {
  return {
    id: 'plan-1',
    name: 'Plan One',
    targetVersion: '2.0.0',
    nodes: ['n1', 'n2', 'n3'],
    batchStrategy: 'one_by_one',
    rollbackTrigger: 'on_first_failure',
    healthCheckNames: ['quorum'],
    ...overrides,
  };
}

function statusOf(
  planId: string,
  phase: RollingUpgradeStatus['phase'],
  events: RollingUpgradeEvent[] = [],
  startedAt = 100,
): RollingUpgradeStatus {
  return {
    planId,
    phase,
    totalNodes: 2,
    upgradedNodes: 2,
    failedNodes: 0,
    rolledBackNodes: 0,
    totalBatches: 2,
    completedBatches: 2,
    startedAt,
    batches: [],
    events,
  };
}

function ledgerOf(ids: readonly string[]): {
  readonly versions: Record<string, string>;
  readonly requested: string[];
} {
  const versions: Record<string, string> = {};
  for (const id of ids) versions[id] = '1.0.0';
  return { versions, requested: [] };
}

function portsFor(
  ledger: { readonly versions: Record<string, string>; readonly requested: string[] },
  overrides: Partial<ClusterUpgradePorts> = {},
): ClusterUpgradePorts {
  return {
    reportedVersion: async (nodeId) => ledger.versions[nodeId] ?? null,
    requestUpgrade: async (nodeId, version) => {
      const fromVersion = ledger.versions[nodeId];
      ledger.requested.push(nodeId);
      ledger.versions[nodeId] = version;
      return fromVersion === undefined ? {} : { fromVersion };
    },
    drainNode: async () => ({ drained: true, inFlight: 0, queueDepth: 0 }),
    sleep: async () => undefined,
    minBakeMs: 0,
    ...overrides,
  };
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  throw new Error('condition was not met before timeout');
}

function journalLines(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0);
}

function lineSeqs(file: string): number[] {
  const seqs: number[] = [];
  for (const line of journalLines(file)) {
    const parsed = JSON.parse(line) as { seq?: unknown };
    if (typeof parsed.seq === 'number') seqs.push(parsed.seq);
  }
  return seqs;
}

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

async function http(
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: payload === undefined ? {} : { 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>),
  };
}

function resultOf(reply: Reply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  return reply.body['results'] as Record<string, unknown>;
}

function assertProblem(reply: Reply, code: string, status: number): void {
  assert.equal(reply.status, status);
  assert.ok(reply.body !== null);
  assert.equal(reply.body['code'], code);
}

function assertStatusPhase(reply: Reply, phase: string): RollingUpgradeStatus {
  assert.equal(reply.status, 200);
  const upgrade = resultOf(reply)['upgrade'] as RollingUpgradeStatus;
  assert.equal(upgrade.phase, phase);
  return upgrade;
}

test('journal settings parser enforces closed bounds and the constructor applies them', () => {
  assert.equal(CLUSTER_UPGRADE_JOURNAL_DEFAULT_MAX_PLANS, 100);
  assert.equal(CLUSTER_UPGRADE_JOURNAL_DEFAULT_COMPACT_BYTES, 1_048_576);

  const empty = parseUpgradeJournalSettings({});
  assert.deepEqual(empty, {});
  assert.equal(Object.isFrozen(empty), true);
  const parsed = parseUpgradeJournalSettings({ maxPlans: 1, compactBytes: 128, fsync: true });
  assert.deepEqual(parsed, { maxPlans: 1, compactBytes: 128, fsync: true });
  assert.equal(parsed.maxPlans, 1);
  assert.equal(parsed.compactBytes, 128);
  assert.equal(parsed.fsync, true);
  assert.deepEqual(
    parseUpgradeJournalSettings({
      maxPlans: CLUSTER_UPGRADE_JOURNAL_MAX_PLANS,
      compactBytes: CLUSTER_UPGRADE_JOURNAL_MIN_COMPACT_BYTES,
    }),
    { maxPlans: CLUSTER_UPGRADE_JOURNAL_MAX_PLANS, compactBytes: CLUSTER_UPGRADE_JOURNAL_MIN_COMPACT_BYTES },
  );
  assert.deepEqual(
    parseUpgradeJournalSettings({ compactBytes: CLUSTER_UPGRADE_JOURNAL_MAX_COMPACT_BYTES }),
    { compactBytes: CLUSTER_UPGRADE_JOURNAL_MAX_COMPACT_BYTES },
  );

  for (const invalid of [null, [], 'x', 5, true]) {
    assert.throws(
      () => parseUpgradeJournalSettings(invalid),
      (error: unknown) => error instanceof ClusterConfigError,
    );
  }
  for (const invalid of [
    { unknown: 1 },
    { maxPlans: 0 },
    { maxPlans: 1_001 },
    { maxPlans: 1.5 },
    { maxPlans: '1' },
    { compactBytes: 127 },
    { compactBytes: 16_777_217 },
    { compactBytes: '2' },
    { fsync: 'yes' },
    { fsync: 1 },
  ]) {
    assert.throws(
      () => parseUpgradeJournalSettings(invalid),
      (error: unknown) => error instanceof ClusterConfigError,
    );
  }

  const dir = tempDir();
  try {
    for (const invalid of [
      { file: join(dir, 'a.jsonl'), maxPlans: 0 },
      { file: join(dir, 'a.jsonl'), compactBytes: 12 },
      { file: join(dir, 'a.jsonl'), fsync: 'yes' as never },
    ]) {
      assert.throws(
        () => new ClusterUpgradeJournal(invalid),
        (error: unknown) => error instanceof ClusterConfigError,
      );
    }

    const file = join(dir, 'plain.jsonl');
    const journal = new ClusterUpgradeJournal({ file });
    assert.equal(journal.appendPlan(planOf()), true);
    assert.equal(journal.appendStatus(statusOf('plan-1', 'rolling')), true);
    assert.equal(journalLines(file).length, 2);

    const ports = portsFor(ledgerOf(['n1', 'n2', 'n3']));
    assert.throws(
      () =>
        new ClusterUpgradeSurface({
          ports,
          members: () => MEMBERS,
          isAlive: () => true,
          journalSettings: { maxPlans: 0 },
        }),
      (error: unknown) => error instanceof ClusterConfigError,
    );
    const disabled = new ClusterUpgradeSurface({
      ports,
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: null,
      journalSettings: { maxPlans: 2 },
    });
    assert.deepEqual(disabled.plans(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('journal compacts superseded snapshots once the byte threshold is crossed', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'compact.jsonl');
    const journal = new ClusterUpgradeJournal({ file, compactBytes: 512 });
    const statuses: RollingUpgradeStatus[] = [];
    let maxSize = 0;
    for (let index = 0; index <= 30; index += 1) {
      if (index === 0) {
        assert.equal(journal.appendPlan(planOf()), true);
      } else {
        const events = Array.from({ length: index }, (_, offset): RollingUpgradeEvent => ({
          type: 'batch_started',
          timestamp: offset,
          details: { index },
        }));
        const status = statusOf('plan-1', 'rolling', events, 100 + index);
        statuses.push(status);
        assert.equal(journal.appendStatus(status), true);
      }
      maxSize = Math.max(maxSize, statSync(file).size);
    }

    const latest = statuses[statuses.length - 1]!;
    const text = readFileSync(file, 'utf8');
    const lines = journalLines(file);
    assert.equal(lines.length, 2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    assert.equal(first['kind'], 'plan');
    assert.equal(first['seq'], 1);
    assert.equal(second['kind'], 'status');
    assert.equal(second['seq'], 31);
    assert.equal(second['planId'], 'plan-1');
    assert.deepEqual(second['status'], JSON.parse(JSON.stringify(latest)));
    assert.equal(maxSize <= text.length + 512, true);

    assert.deepEqual(journal.status('plan-1'), latest);
    const summaries = journal.summaries();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]?.phase, 'rolling');
    assert.equal(summaries[0]?.eventCount, 30);

    assert.equal(
      journal.appendStatus(statusOf('plan-1', 'completed', latest.events, 200)),
      true,
    );
    assert.deepEqual(lineSeqs(file), [1, 32]);
    assert.equal(journal.status('plan-1')?.phase, 'completed');

    const reopened = new ClusterUpgradeJournal({ file, compactBytes: 512 });
    assert.equal(reopened.status('plan-1')?.phase, 'completed');
    assert.equal(reopened.appendStatus(statusOf('plan-1', 'paused', [], 300)), true);
    assert.deepEqual(lineSeqs(file), [1, 33]);
    assert.equal(reopened.summaries()[0]?.phase, 'paused');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('journal evicts the oldest plans once the retention cap is crossed', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'retain.jsonl');
    const journal = new ClusterUpgradeJournal({
      file,
      maxPlans: 2,
      compactBytes: CLUSTER_UPGRADE_JOURNAL_MAX_COMPACT_BYTES,
    });
    assert.equal(journal.appendPlan(planOf({ id: 'plan-1' })), true);
    assert.equal(journal.appendStatus(statusOf('plan-1', 'completed')), true);
    assert.equal(journal.appendPlan(planOf({ id: 'plan-2', targetVersion: '3.0.0' })), true);
    assert.equal(journal.appendStatus(statusOf('plan-2', 'completed', [], 200)), true);
    assert.equal(journalLines(file).length, 4);

    assert.equal(journal.appendPlan(planOf({ id: 'plan-3', targetVersion: '4.0.0' })), true);
    assert.deepEqual(lineSeqs(file), [3, 4, 5]);
    assert.deepEqual(
      journal.summaries().map((summary) => ({
        planId: summary.planId,
        targetVersion: summary.targetVersion,
        phase: summary.phase,
      })),
      [
        { planId: 'plan-2', targetVersion: '3.0.0', phase: 'completed' },
        { planId: 'plan-3', targetVersion: '4.0.0', phase: null },
      ],
    );
    assert.equal(journal.status('plan-1'), null);
    assert.equal(journal.status('plan-3'), null);

    assert.equal(journal.appendStatus(statusOf('plan-3', 'paused', [], 300)), true);
    assert.deepEqual(lineSeqs(file), [3, 4, 5, 6]);
    assert.equal(journal.summaries()[1]?.phase, 'paused');

    assert.equal(journal.appendStatus(statusOf('orphan', 'paused')), true);
    assert.equal(journal.status('orphan')?.phase, 'paused');
    assert.equal(journal.appendPlan(planOf({ id: 'plan-4', targetVersion: '5.0.0' })), true);
    assert.deepEqual(lineSeqs(file), [5, 6, 8]);
    assert.equal(journal.status('orphan'), null);
    assert.deepEqual(
      journal.summaries().map((summary) => ({
        planId: summary.planId,
        targetVersion: summary.targetVersion,
        phase: summary.phase,
      })),
      [
        { planId: 'plan-3', targetVersion: '4.0.0', phase: 'paused' },
        { planId: 'plan-4', targetVersion: '5.0.0', phase: null },
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compaction keeps the first plan record for a reused plan id', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'duplicate.jsonl');
    const journal = new ClusterUpgradeJournal({ file, maxPlans: 5, compactBytes: 256 });
    assert.equal(journal.appendPlan(planOf({ id: 'reused', targetVersion: '1.0.0' })), true);
    assert.equal(journal.appendPlan(planOf({ id: 'reused', targetVersion: '9.9.9' })), true);
    assert.deepEqual(lineSeqs(file), [1]);
    assert.equal(journal.summaries().length, 1);
    assert.equal(journal.summaries()[0]?.targetVersion, '1.0.0');

    assert.equal(journal.appendStatus(statusOf('reused', 'rolling', [], 150)), true);
    assert.deepEqual(lineSeqs(file), [1, 3]);
    assert.equal(journal.summaries()[0]?.phase, 'rolling');
    assert.equal(journal.status('reused')?.phase, 'rolling');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compaction failure keeps appending and recovers once the temporary path clears', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'blocked.jsonl');
    const temp = `${file}.tmp`;
    const journal = new ClusterUpgradeJournal({ file, maxPlans: 1, compactBytes: 128 });
    mkdirSync(temp);

    assert.equal(journal.appendPlan(planOf({ id: 'plan-1' })), true);
    assert.equal(journal.appendStatus(statusOf('plan-1', 'rolling')), true);
    assert.equal(journal.appendPlan(planOf({ id: 'plan-2', targetVersion: '3.0.0' })), true);
    assert.equal(journalLines(file).length, 3);
    assert.deepEqual(
      journal.summaries().map((summary) => summary.planId),
      ['plan-1', 'plan-2'],
    );
    assert.equal(journal.status('plan-1')?.phase, 'rolling');
    assert.equal(existsSync(temp), true);

    rmdirSync(temp);
    assert.equal(journal.appendStatus(statusOf('plan-2', 'completed', [], 200)), true);
    assert.deepEqual(lineSeqs(file), [3, 4]);
    assert.deepEqual(
      journal.summaries().map((summary) => ({ planId: summary.planId, phase: summary.phase })),
      [{ planId: 'plan-2', phase: 'completed' }],
    );
    assert.equal(journal.status('plan-1'), null);
    assert.equal(existsSync(temp), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('journal fsyncs appends and compactions and tolerates an unsyncable target', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'sync.jsonl');
    const journal = new ClusterUpgradeJournal({ file, compactBytes: 256, fsync: true });
    assert.equal(journal.appendPlan(planOf()), true);
    for (let index = 0; index < 4; index += 1) {
      const events: RollingUpgradeEvent[] = [
        { type: 'batch_started', timestamp: index, details: { index } },
      ];
      assert.equal(journal.appendStatus(statusOf('plan-1', 'rolling', events, 100 + index)), true);
    }
    const lines = journalLines(file);
    assert.equal(lines.length, 2);
    assert.equal((JSON.parse(lines[0]!) as Record<string, unknown>)['seq'], 1);
    assert.equal((JSON.parse(lines[1]!) as Record<string, unknown>)['seq'], 5);
    assert.equal(journal.status('plan-1')?.phase, 'rolling');

    const reopened = new ClusterUpgradeJournal({ file, compactBytes: 256, fsync: true });
    assert.equal(reopened.status('plan-1')?.phase, 'rolling');
    assert.equal(reopened.appendStatus(statusOf('plan-1', 'completed', [], 300)), true);
    assert.deepEqual(lineSeqs(file), [1, 6]);

    const devNull = new ClusterUpgradeJournal({ file: '/dev/null', fsync: true });
    assert.equal(devNull.appendPlan(planOf()), true);
    assert.equal(devNull.appendStatus(statusOf('plan-1', 'completed')), true);
    assert.equal(devNull.status('plan-1'), null);
    assert.deepEqual(devNull.summaries(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface applies journal retention settings across plans', async () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'surface.jsonl');
    const ledger = ledgerOf(['n1', 'n2', 'n3']);
    const surface = new ClusterUpgradeSurface({
      ports: portsFor(ledger),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: file,
      journalSettings: { maxPlans: 1, compactBytes: 512 },
    });
    surface.start(planOf({ id: 'plan-1' }));
    await waitFor(() => new ClusterUpgradeJournal({ file }).status('plan-1')?.phase === 'completed');

    surface.start(planOf({ id: 'plan-2', targetVersion: '3.0.0', rollbackTrigger: 'manual_only' }));
    await waitFor(async () => surface.status('plan-2')?.phase === 'completed');
    const plans = surface.plans();
    assert.equal(plans.length, 1);
    assert.equal(plans[0]?.planId, 'plan-2');
    assert.equal(plans[0]?.phase, 'completed');
    assert.equal(plans[0]?.targetVersion, '3.0.0');

    assert.equal(new ClusterUpgradeJournal({ file }).status('plan-1'), null);
    assert.equal(new ClusterUpgradeJournal({ file }).status('plan-2')?.phase, 'completed');

    const restarted = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: file,
    });
    assert.deepEqual(
      restarted.plans().map((summary) => summary.planId),
      ['plan-2'],
    );
    assert.equal(restarted.status('plan-1'), null);
    assert.equal(restarted.status('plan-2')?.phase, 'completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster node config validates and applies journal retention', async () => {
  const base = {
    nodeId: 'solo',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: '/tmp/novadb-journal-retention-config',
  };
  for (const invalid of [
    null,
    5,
    'x',
    true,
    [],
    { maxPlans: 0 },
    { maxPlans: 1_001 },
    { compactBytes: 127 },
    { fsync: 'yes' },
    { maxPlans: 1, extra: true },
  ]) {
    assert.throws(
      () => parseClusterNodeConfig({ ...base, upgradeJournal: invalid as never }),
      (error: unknown) => error instanceof ClusterConfigError,
    );
  }
  const configured = parseClusterNodeConfig({
    ...base,
    upgradeJournal: { maxPlans: 3, compactBytes: 2048, fsync: true },
  });
  assert.deepEqual(configured.upgradeJournal, { maxPlans: 3, compactBytes: 2048, fsync: true });
  assert.equal(Object.isFrozen(configured.upgradeJournal), true);
  assert.equal('upgradeJournal' in parseClusterNodeConfig(base), false);

  const dir = tempDir();
  const ledger = ledgerOf(['solo']);
  const node = new ClusterNode({
    nodeId: 'solo',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: dir,
    raft: FAST_RAFT,
    operationTimeoutMs: 200,
    upgrade: portsFor(ledger),
    upgradeJournal: { maxPlans: 1, compactBytes: 1024, fsync: true },
  });
  try {
    const address = await node.start();
    const port = address.httpPort as number;
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return groups[0]?.['leaderId'] === 'solo' && groups[0]?.['role'] === 'leader';
    });

    const routed = (id: string, targetVersion: string): Record<string, unknown> => ({
      id,
      targetVersion,
      nodes: ['solo'],
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'on_first_failure',
      allowInfeasible: true,
    });
    assert.equal((await http(port, 'POST', '/control/upgrades', routed('solo-a', '2.0.0'))).status, 200);
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/upgrades/solo-a');
      return reply.status === 200 && (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'completed';
    });
    assert.equal((await http(port, 'POST', '/control/upgrades', routed('solo-b', '3.0.0'))).status, 200);
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/upgrades/solo-b');
      return reply.status === 200 && (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'completed';
    });

    const file = join(dir, CLUSTER_UPGRADE_JOURNAL_FILE);
    assert.equal(existsSync(file), true);
    assert.equal(journalLines(file).length <= 4, true);
    const listed = await http(port, 'GET', '/control/upgrades');
    const upgrades = resultOf(listed)['upgrades'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      upgrades.map((entry) => ({
        planId: entry['planId'],
        targetVersion: entry['targetVersion'],
        phase: entry['phase'],
      })),
      [{ planId: 'solo-b', targetVersion: '3.0.0', phase: 'completed' }],
    );
    assertProblem(await http(port, 'GET', '/control/upgrades/solo-a'), 'E_NOT_FOUND', 404);
    assertStatusPhase(await http(port, 'GET', '/control/upgrades/solo-b'), 'completed');
    await node.close();

    const restarted = new ClusterNode({
      nodeId: 'solo',
      host: '127.0.0.1',
      raftPort: 0,
      httpPort: 0,
      peers: [],
      groups: 1,
      dataDir: dir,
      raft: FAST_RAFT,
      operationTimeoutMs: 200,
      upgrade: portsFor(ledgerOf(['solo'])),
    });
    const restartedAddress = await restarted.start();
    const restartedPort = restartedAddress.httpPort as number;
    await waitFor(async () => {
      const reply = await http(restartedPort, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return groups[0]?.['leaderId'] === 'solo' && groups[0]?.['role'] === 'leader';
    });
    assertStatusPhase(await http(restartedPort, 'GET', '/control/upgrades/solo-b'), 'completed');
    assertProblem(await http(restartedPort, 'GET', '/control/upgrades/solo-a'), 'E_NOT_FOUND', 404);
    const restartedList = await http(restartedPort, 'GET', '/control/upgrades');
    assert.equal((resultOf(restartedList)['upgrades'] as unknown[]).length, 1);
    await restarted.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
