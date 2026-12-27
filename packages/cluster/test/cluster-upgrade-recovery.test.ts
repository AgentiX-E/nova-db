import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClusterMember } from '@agentix-e/db-cluster/assemblers';
import {
  UpgradeControlError,
  type RollingUpgradeEvent,
  type RollingUpgradePlan,
  type RollingUpgradeStatus,
} from '@agentix-e/db-node/rollingupgrade';
import { NovaError } from '@agentix-e/novadb-node';
import {
  CLUSTER_UPGRADE_JOURNAL_FILE,
  CLUSTER_UPGRADE_JOURNAL_MAX_TTL_MS,
  CLUSTER_UPGRADE_JOURNAL_MIN_TTL_MS,
  CLUSTER_UPGRADE_JOURNAL_SCHEMA,
  ClusterConfigError,
  ClusterNode,
  ClusterUpgradeJournal,
  ClusterUpgradeSurface,
  isTerminalUpgradePhase,
  parseClusterNodeConfig,
  parseUpgradeJournalSettings,
  parseUpgradeRecoveryRequest,
  toUpgradePlanRecord,
  type ClusterNodeConfig,
  type ClusterUpgradePorts,
} from '../src/index.ts';
import type { RaftConfig } from '../src/raft.ts';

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
  return mkdtempSync(join(tmpdir(), 'novadb-upgrade-recovery-'));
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

function snapshotOf(
  planId: string,
  phase: RollingUpgradeStatus['phase'],
  overrides: Partial<RollingUpgradeStatus> = {},
): RollingUpgradeStatus {
  return {
    planId,
    phase,
    totalNodes: 3,
    upgradedNodes: 0,
    failedNodes: 0,
    rolledBackNodes: 0,
    totalBatches: 0,
    completedBatches: 0,
    startedAt: 100,
    batches: [],
    events: [],
    ...overrides,
  };
}

function planLine(seq: number, at: number, plan: RollingUpgradePlan): string {
  return JSON.stringify({
    schema: CLUSTER_UPGRADE_JOURNAL_SCHEMA,
    kind: 'plan',
    seq,
    at,
    plan: toUpgradePlanRecord(plan),
  });
}

function statusLine(seq: number, at: number, status: RollingUpgradeStatus): string {
  return JSON.stringify({
    schema: CLUSTER_UPGRADE_JOURNAL_SCHEMA,
    kind: 'status',
    seq,
    at,
    planId: status.planId,
    status,
  });
}

function writeLines(file: string, lines: readonly string[]): void {
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
}

function linesOf(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0);
}

interface Ledger {
  readonly versions: Record<string, string>;
  readonly requested: string[];
  readonly drained: string[];
}

function ledgerOf(ids: readonly string[], versions: Record<string, string> = {}): Ledger {
  const ledger: Record<string, string> = {};
  for (const id of ids) ledger[id] = versions[id] ?? '1.0.0';
  return { versions: ledger, requested: [], drained: [] };
}

function portsFor(ledger: Ledger, overrides: Partial<ClusterUpgradePorts> = {}): ClusterUpgradePorts {
  return {
    reportedVersion: async (nodeId) => ledger.versions[nodeId] ?? null,
    requestUpgrade: async (nodeId, version) => {
      const fromVersion = ledger.versions[nodeId];
      ledger.requested.push(nodeId);
      ledger.versions[nodeId] = version;
      return fromVersion === undefined ? {} : { fromVersion };
    },
    drainNode: async (nodeId) => {
      ledger.drained.push(nodeId);
      return { drained: true, inFlight: 0, queueDepth: 0 };
    },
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

function codeOf(error: unknown): string | null {
  return error instanceof NovaError ? error.code : null;
}

function partialStatus(planId: string): RollingUpgradeStatus {
  return snapshotOf(planId, 'rolling', {
    upgradedNodes: 1,
    totalNodes: 3,
    totalBatches: 3,
    completedBatches: 1,
    startedAt: 500,
    batches: [
      {
        index: 1,
        isCanary: false,
        status: 'completed',
        nodes: [
          {
            nodeId: 'n1',
            status: 'completed',
            startedAt: 501,
            completedAt: 502,
            reportedVersion: '2.0.0',
          },
        ],
      },
      {
        index: 2,
        isCanary: false,
        status: 'pending',
        nodes: [{ nodeId: 'n2', status: 'pending' }],
      },
      {
        index: 3,
        isCanary: false,
        status: 'pending',
        nodes: [{ nodeId: 'n3', status: 'pending' }],
      },
    ],
  });
}

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

async function http(port: number, method: string, path: string, body?: unknown): Promise<Reply> {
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

test('upgrade journal settings accept ttlMs only inside the closed range', () => {
  assert.deepEqual(parseUpgradeJournalSettings({}), {});
  assert.deepEqual(parseUpgradeJournalSettings({ ttlMs: CLUSTER_UPGRADE_JOURNAL_MIN_TTL_MS }), {
    ttlMs: CLUSTER_UPGRADE_JOURNAL_MIN_TTL_MS,
  });
  assert.deepEqual(parseUpgradeJournalSettings({ ttlMs: CLUSTER_UPGRADE_JOURNAL_MAX_TTL_MS }), {
    ttlMs: CLUSTER_UPGRADE_JOURNAL_MAX_TTL_MS,
  });
  for (const invalid of [
    CLUSTER_UPGRADE_JOURNAL_MIN_TTL_MS - 1,
    CLUSTER_UPGRADE_JOURNAL_MAX_TTL_MS + 1,
    1.5,
    '1000',
    null,
    true,
  ]) {
    assert.throws(
      () => parseUpgradeJournalSettings({ ttlMs: invalid }),
      (error: unknown) => error instanceof ClusterConfigError,
      String(invalid),
    );
  }
  assert.throws(
    () => parseUpgradeJournalSettings({ ttlMs: 5_000, extra: 1 }),
    (error: unknown) => error instanceof ClusterConfigError,
  );
  const dir = tempDir();
  try {
    assert.throws(
      () => new ClusterUpgradeJournal({ file: join(dir, 'bad.jsonl'), ttlMs: 10 }),
      (error: unknown) => error instanceof ClusterConfigError,
    );
    assert.doesNotThrow(() => new ClusterUpgradeJournal({ file: join(dir, 'ok.jsonl'), ttlMs: 1_000 }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('terminal phase classification names only settled phases', () => {
  for (const phase of ['completed', 'failed', 'aborted'] as const) {
    assert.equal(isTerminalUpgradePhase(phase), true, phase);
  }
  for (const phase of ['idle', 'validating', 'canary', 'rolling', 'health_checking', 'completing', 'rolling_back', 'paused'] as const) {
    assert.equal(isTerminalUpgradePhase(phase), false, phase);
  }
});

test('journal ttl hides expired plans from reads and prunes them on the next append', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'ttl.jsonl');
    const now = Date.now();
    const ttl = 5_000;
    const old = now - 100_000;
    const fresh = now - 1_000;
    writeLines(file, [
      planLine(1, old, planOf({ id: 'expired-1' })),
      statusLine(2, old + 10, snapshotOf('expired-1', 'rolling')),
      planLine(3, now - 50_000, planOf({ id: 'revived-1' })),
      statusLine(4, fresh, snapshotOf('revived-1', 'rolling')),
      planLine(5, old + 20, planOf({ id: 'expired-alone' })),
    ]);
    const journal = new ClusterUpgradeJournal({ file, ttlMs: ttl });
    assert.equal(journal.status('expired-1'), null);
    assert.equal(journal.status('expired-alone'), null);
    assert.equal(journal.status('revived-1')?.phase, 'rolling');
    assert.deepEqual(
      journal.summaries().map((summary) => summary.planId),
      ['revived-1'],
    );
    assert.equal(journal.planRecord('expired-1'), null);
    assert.equal(journal.planRecord('revived-1')?.plan.targetVersion, '2.0.0');
    assert.deepEqual(
      journal.interruptedPlans().map((record) => record.plan.id),
      ['revived-1'],
    );
    // Reads never rewrite the file; only an append compacts the expired plans away.
    assert.equal(linesOf(file).length, 5);

    assert.equal(journal.appendStatus(snapshotOf('revived-1', 'completed')), true);
    const remaining = linesOf(file);
    assert.equal(remaining.some((line) => line.includes('expired-')), false);
    assert.equal(remaining.length, 2);
    assert.equal(journal.status('revived-1')?.phase, 'completed');
    const seqs = remaining.map((line) => (JSON.parse(line) as { seq: number }).seq);
    assert.deepEqual(seqs, [3, 6]);

    // Without an expired plan the same append keeps the append-only file growing.
    const quietFile = join(dir, 'quiet.jsonl');
    const quiet = new ClusterUpgradeJournal({ file: quietFile, ttlMs: 60_000 });
    assert.equal(quiet.appendPlan(planOf({ id: 'quiet-1' })), true);
    assert.equal(quiet.appendStatus(snapshotOf('quiet-1', 'rolling')), true);
    assert.equal(linesOf(quietFile).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('journal recovery queries pick the newest interrupted plan and skip settled ones', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'records.jsonl');
    writeLines(file, [
      planLine(1, 1_000, planOf({ id: 'a' })),
      statusLine(2, 2_000, snapshotOf('a', 'rolling')),
      planLine(3, 1_500, planOf({ id: 'a' })),
      planLine(4, 3_000, planOf({ id: 'b' })),
      statusLine(5, 2_500, snapshotOf('b', 'rolling')),
      planLine(6, 4_000, planOf({ id: 'c' })),
      statusLine(7, 4_500, snapshotOf('c', 'completed')),
      planLine(8, 1_000, planOf({ id: 'd' })),
      statusLine(9, 300, snapshotOf('a', 'paused')),
      statusLine(10, 700, snapshotOf('c', 'failed')),
      statusLine(11, 900, snapshotOf('orphan', 'rolling')),
    ]);
    const journal = new ClusterUpgradeJournal({ file });
    assert.deepEqual(
      journal.interruptedPlans().map((record) => record.plan.id),
      ['b', 'a', 'd'],
    );
    assert.equal(journal.interruptedPlans()[1]?.status?.phase, 'paused');
    assert.equal(journal.interruptedPlans()[2]?.status, null);
    assert.equal(journal.planRecord('a')?.plan.id, 'a');
    assert.equal(journal.planRecord('a')?.status?.phase, 'paused');
    assert.equal(journal.planRecord('c')?.status?.phase, 'failed');
    assert.equal(journal.planRecord('d')?.status, null);
    assert.equal(journal.planRecord('ghost'), null);
    assert.equal(parseUpgradeRecoveryRequest(undefined), undefined);
    assert.equal(parseUpgradeRecoveryRequest({}), undefined);
    assert.equal(parseUpgradeRecoveryRequest({ planId: 'a' }), 'a');
    for (const invalid of [null, [], 'x', { extra: 1 }, { planId: 5 }, { planId: '' }, { planId: '../x' }]) {
      assert.throws(
        () => parseUpgradeRecoveryRequest(invalid),
        (error: unknown) => codeOf(error) === 'E_VALIDATION_FAILED',
        JSON.stringify(invalid),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface recovery re-drives an interrupted plan and skips completed nodes', async () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'recover.jsonl');
    writeLines(file, [
      planLine(1, 500, planOf({ id: 'recover-1' })),
      statusLine(2, 600, partialStatus('recover-1')),
    ]);
    const ledger = ledgerOf(['n1', 'n2', 'n3'], { n1: '2.0.0' });
    const surface = new ClusterUpgradeSurface({
      ports: portsFor(ledger),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: file,
    });
    assert.equal(surface.status('recover-1')?.phase, 'rolling');
    const absent = surface.recover('unknown');
    assert.equal(absent, null);

    const recovery = surface.recover();
    assert.ok(recovery !== null);
    assert.equal(recovery.planId, 'recover-1');
    assert.deepEqual(recovery.skippedNodes, ['n1']);
    assert.equal(recovery.status.planId, 'recover-1');
    await waitFor(() => surface.status('recover-1')?.phase === 'completed');
    assert.deepEqual([...ledger.requested].sort(), ['n2', 'n3']);
    assert.deepEqual([...ledger.drained].sort(), ['n2', 'n3']);
    const final = surface.status('recover-1');
    assert.equal(final?.upgradedNodes, 3);
    assert.equal(final?.totalNodes, 3);
    assert.equal(new ClusterUpgradeJournal({ file }).status('recover-1')?.phase, 'completed');
    assert.equal(surface.recover(), null);
    assert.equal(surface.recover('recover-1'), null);
    assert.equal(surface.pause('recover-1') !== null, true);
    const rolled = await surface.rollback('recover-1');
    assert.equal(rolled?.rolledBackNodes, 3);

    // A plan accepted without a snapshot replays every node.
    const bareFile = join(dir, 'bare.jsonl');
    writeLines(bareFile, [planLine(1, 500, planOf({ id: 'bare-1' }))]);
    const bareLedger = ledgerOf(['n1', 'n2', 'n3']);
    const bare = new ClusterUpgradeSurface({
      ports: portsFor(bareLedger),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: bareFile,
    });
    const bareRecovery = bare.recover();
    assert.ok(bareRecovery !== null);
    assert.deepEqual(bareRecovery.skippedNodes, []);
    await waitFor(() => bare.status('bare-1')?.phase === 'completed');
    assert.deepEqual([...bareLedger.requested].sort(), ['n1', 'n2', 'n3']);

    // Memory-only surfaces have nothing to recover from.
    const memory = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: null,
    });
    assert.equal(memory.recover(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface recovery rejects an unrecoverable record and clears state on conflicts', async () => {
  const dir = tempDir();
  try {
    const ghostFile = join(dir, 'ghost.jsonl');
    writeLines(ghostFile, [
      planLine(1, 500, planOf({ id: 'ghost-1', preScript: 'missing-hook' })),
      statusLine(2, 600, snapshotOf('ghost-1', 'rolling')),
    ]);
    const ghost = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: ghostFile,
    });
    assert.throws(
      () => ghost.recover(),
      (error: unknown) => codeOf(error) === 'E_VALIDATION_FAILED',
    );

    const doneFile = join(dir, 'done.jsonl');
    writeLines(doneFile, [
      planLine(1, 500, planOf({ id: 'done-1' })),
      statusLine(2, 600, snapshotOf('done-1', 'completed')),
    ]);
    const done = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: doneFile,
    });
    assert.equal(done.recover(), null);
    assert.equal(done.recover('done-1'), null);

    const busyFile = join(dir, 'busy.jsonl');
    writeLines(busyFile, [
      planLine(1, 500, planOf({ id: 'waiting-1' })),
      statusLine(2, 600, partialStatus('waiting-1')),
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const ledger = ledgerOf(['n1', 'n2', 'n3']);
    const surface = new ClusterUpgradeSurface({
      ports: portsFor(ledger, {
        requestUpgrade: async (nodeId, version) => {
          ledger.requested.push(nodeId);
          entered();
          await gate;
          const fromVersion = ledger.versions[nodeId];
          ledger.versions[nodeId] = version;
          return fromVersion === undefined ? {} : { fromVersion };
        },
      }),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: busyFile,
    });
    surface.start(planOf({ id: 'running-1' }));
    await started;
    assert.throws(
      () => surface.recover(),
      (error: unknown) =>
        error instanceof UpgradeControlError && error.code === 'E_UPGRADE_IN_PROGRESS',
    );
    release();
    await waitFor(() => surface.status('running-1')?.phase === 'completed');

    // The failed recovery left no skipped-node state behind: a fresh plan
    // requests the node that the interrupted snapshot marked completed.
    ledger.versions['n1'] = '1.0.0';
    ledger.requested.length = 0;
    surface.start(planOf({ id: 'after-1', targetVersion: '2.0.0' }));
    await waitFor(() => surface.status('after-1')?.phase === 'completed');
    assert.deepEqual([...ledger.requested].sort(), ['n1', 'n2', 'n3']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster node exposes recovery over HTTP after a restart', async () => {
  const dir = tempDir();
  const file = join(dir, CLUSTER_UPGRADE_JOURNAL_FILE);
  writeLines(file, [
    planLine(1, 500, planOf({ id: 'solo-waiting', nodes: ['solo'], allowInfeasible: true })),
    statusLine(
      2,
      600,
      snapshotOf('solo-waiting', 'rolling', {
        totalNodes: 1,
        totalBatches: 1,
        startedAt: 500,
        batches: [
          {
            index: 1,
            isCanary: false,
            status: 'pending',
            nodes: [{ nodeId: 'solo', status: 'pending' }],
          },
        ],
      }),
    ),
  ]);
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
  });
  try {
    const address = await node.start();
    const port = address.httpPort as number;
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return groups[0]?.['leaderId'] === 'solo' && groups[0]?.['role'] === 'leader';
    });

    const invalid = await http(port, 'POST', '/control/upgrades/recover', { extra: 1 });
    const initialRecovery = await http(port, 'GET', '/control/upgrades/recovery');
    assert.equal(initialRecovery.status, 200);
    assert.equal(resultOf(initialRecovery)['recovery'], null);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body?.['code'], 'E_VALIDATION_FAILED');
    const wrongType = await http(port, 'POST', '/control/upgrades/recover', { planId: 7 });
    assert.equal(wrongType.status, 400);
    const unknown = await http(port, 'POST', '/control/upgrades/recover', { planId: 'ghost' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body?.['code'], 'E_NOT_FOUND');

    const recovered = await http(port, 'POST', '/control/upgrades/recover');
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    const recovery = resultOf(recovered)['recovery'] as {
      planId: string;
      skippedNodes: string[];
    };
    assert.equal(recovery.planId, 'solo-waiting');
    assert.deepEqual(recovery.skippedNodes, []);
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/upgrades/solo-waiting');
      return (
        reply.status === 200 &&
        (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'completed'
      );
    });
    assert.deepEqual(ledger.requested, ['solo']);
    const again = await http(port, 'POST', '/control/upgrades/recover', { planId: 'solo-waiting' });
    assert.equal(again.status, 404);
    const nothing = await http(port, 'POST', '/control/upgrades/recover', {});
    assert.equal(nothing.status, 404);
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster node reports a busy recovery conflict as 409 and recovers by explicit plan id', async () => {
  const dir = tempDir();
  const file = join(dir, CLUSTER_UPGRADE_JOURNAL_FILE);
  writeLines(file, [
    planLine(1, 500, planOf({ id: 'solo-paused', nodes: ['solo'], allowInfeasible: true })),
    statusLine(2, 600, snapshotOf('solo-paused', 'paused', { totalNodes: 1 })),
  ]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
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
    upgrade: portsFor(ledger, {
      requestUpgrade: async (nodeId, version) => {
        ledger.requested.push(nodeId);
        entered();
        await gate;
        const fromVersion = ledger.versions[nodeId];
        ledger.versions[nodeId] = version;
        return fromVersion === undefined ? {} : { fromVersion };
      },
    }),
  });
  try {
    const address = await node.start();
    const port = address.httpPort as number;
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return groups[0]?.['leaderId'] === 'solo' && groups[0]?.['role'] === 'leader';
    });
    const live = await http(port, 'POST', '/control/upgrades', {
      id: 'solo-live',
      targetVersion: '3.0.0',
      nodes: ['solo'],
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'on_first_failure',
      allowInfeasible: true,
      healthCheckNames: ['quorum'],
    });
    assert.equal(live.status, 200, JSON.stringify(live.body));
    await started;
    const blocked = await http(port, 'POST', '/control/upgrades/recover', { planId: 'solo-paused' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body?.['code'], 'E_UPGRADE_IN_PROGRESS');
    release();
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/upgrades/solo-live');
      return (
        reply.status === 200 &&
        (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'completed'
      );
    });
    const explicit = await http(port, 'POST', '/control/upgrades/recover', {
      planId: 'solo-paused',
    });
    assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
    const recovery = resultOf(explicit)['recovery'] as { planId: string; skippedNodes: string[] };
    assert.equal(recovery.planId, 'solo-paused');
    assert.deepEqual(recovery.skippedNodes, []);
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/upgrades/solo-paused');
      return (
        reply.status === 200 &&
        (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'completed'
      );
    });
    assert.deepEqual(ledger.requested, ['solo', 'solo']);
  } finally {
    release();
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface recovery prepends interrupted events and persists the merged trajectory', async () => {
  const dir = tempDir();
  try {
    const priorA: RollingUpgradeEvent = {
      type: 'plan_validated',
      timestamp: 510,
      details: { attempt: 1 },
    };
    const priorB: RollingUpgradeEvent = {
      type: 'batch_started',
      timestamp: 520,
      batchIndex: 1,
      details: { inherited: true },
    };
    const file = join(dir, 'events.jsonl');
    writeLines(file, [
      planLine(1, 500, planOf({ id: 'event-1' })),
      statusLine(2, 600, { ...partialStatus('event-1'), events: [priorA, priorB] }),
    ]);
    const ledger = ledgerOf(['n1', 'n2', 'n3'], { n1: '2.0.0' });
    const surface = new ClusterUpgradeSurface({
      ports: portsFor(ledger),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: file,
    });
    const recovery = surface.recover();
    assert.ok(recovery !== null);
    assert.equal(recovery.inheritedEvents, 2);
    assert.deepEqual(recovery.status.events.slice(0, 2), [priorA, priorB]);
    assert.ok(recovery.status.events.length >= 2);
    await waitFor(() => surface.status('event-1')?.phase === 'completed');
    const live = surface.status('event-1');
    assert.deepEqual(live?.events.slice(0, 2), [priorA, priorB]);
    assert.ok((live?.events.length ?? 0) >= 3);
    const paused = await surface.pause('event-1');
    assert.deepEqual(paused?.events.slice(0, 2), [priorA, priorB]);
    const resumed = await surface.resume('event-1');
    assert.deepEqual(resumed?.events.slice(0, 2), [priorA, priorB]);
    const rolled = await surface.rollback('event-1');
    assert.deepEqual(rolled?.events.slice(0, 2), [priorA, priorB]);
    const durable = new ClusterUpgradeJournal({ file }).status('event-1');
    assert.deepEqual(durable?.events.slice(0, 2), [priorA, priorB]);
    assert.ok((durable?.events.length ?? 0) >= 3);

    // Reusing the plan id for a fresh rollout drops the inherited prefix.
    ledger.versions['n1'] = '1.0.0';
    const fresh = surface.start(planOf({ id: 'event-1', targetVersion: '3.0.0' }));
    assert.equal(fresh.events.some((event) => event.timestamp === priorA.timestamp), false);
    await waitFor(() => surface.status('event-1')?.phase === 'completed');
    const freshLive = surface.status('event-1');
    assert.equal(freshLive?.events.some((event) => event.timestamp === priorA.timestamp), false);

    // A plan recovered from an already-merged snapshot inherits the whole chain.
    const chainedFile = join(dir, 'chained.jsonl');
    writeLines(chainedFile, [
      planLine(1, 500, planOf({ id: 'chain-1' })),
      statusLine(2, 600, {
        ...partialStatus('chain-1'),
        events: [priorA, priorB],
      }),
    ]);
    const chained = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'], { n1: '2.0.0' })),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: chainedFile,
    });
    const second = chained.recover();
    assert.ok(second !== null);
    assert.equal(second.inheritedEvents, 2);
    assert.deepEqual(second.status.events.slice(0, 2), [priorA, priorB]);
    await waitFor(() => chained.status('chain-1')?.phase === 'completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface autoRecover reports absent, idle, recovered and failed attempts', async () => {
  const dir = tempDir();
  try {
    const memory = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: null,
    });
    assert.equal(memory.autoRecover(), null);

    const emptyFile = join(dir, 'empty.jsonl');
    writeLines(emptyFile, []);
    const empty = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: emptyFile,
    });
    assert.deepEqual(empty.autoRecover(), { attempted: true, recovered: false });

    const prior: RollingUpgradeEvent = {
      type: 'plan_validated',
      timestamp: 700,
      details: {},
    };
    const file = join(dir, 'auto.jsonl');
    writeLines(file, [
      planLine(1, 500, planOf({ id: 'auto-1' })),
      statusLine(2, 600, { ...partialStatus('auto-1'), events: [prior] }),
    ]);
    const ledger = ledgerOf(['n1', 'n2', 'n3'], { n1: '2.0.0' });
    const surface = new ClusterUpgradeSurface({
      ports: portsFor(ledger),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: file,
    });
    const report = surface.autoRecover();
    assert.deepEqual(report, {
      attempted: true,
      recovered: true,
      planId: 'auto-1',
      skippedNodes: ['n1'],
      inheritedEvents: 1,
    });
    await waitFor(() => surface.status('auto-1')?.phase === 'completed');
    assert.equal(surface.autoRecover()?.recovered, false);

    const errorFile = join(dir, 'error.jsonl');
    writeLines(errorFile, [
      planLine(1, 500, planOf({ id: 'error-1' })),
      statusLine(2, 600, snapshotOf('error-1', 'rolling')),
    ]);
    const errorSurface = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => {
        throw new Error('member snapshot failed');
      },
      isAlive: () => true,
      journalFile: errorFile,
    });
    assert.deepEqual(errorSurface.autoRecover(), {
      attempted: true,
      recovered: false,
      error: { code: 'E_INTERNAL', message: 'member snapshot failed' },
    });
    const stringErrorSurface = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => {
        throw 'member snapshot exploded';
      },
      isAlive: () => true,
      journalFile: errorFile,
    });
    assert.deepEqual(stringErrorSurface.autoRecover(), {
      attempted: true,
      recovered: false,
      error: { code: 'E_INTERNAL', message: 'member snapshot exploded' },
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const busyFile = join(dir, 'busy.jsonl');
    const busyLedger = ledgerOf(['n1', 'n2', 'n3']);
    const busy = new ClusterUpgradeSurface({
      ports: portsFor(busyLedger, {
        requestUpgrade: async (nodeId, version) => {
          busyLedger.requested.push(nodeId);
          entered();
          await gate;
          const fromVersion = busyLedger.versions[nodeId];
          busyLedger.versions[nodeId] = version;
          return fromVersion === undefined ? {} : { fromVersion };
        },
      }),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: busyFile,
    });
    busy.start(planOf({ id: 'busy-1' }));
    await started;
    const conflict = busy.autoRecover();
    assert.equal(conflict?.attempted, true);
    assert.equal(conflict?.recovered, false);
    assert.equal(conflict?.error?.code, 'E_UPGRADE_IN_PROGRESS');
    release();
    await waitFor(() => busy.status('busy-1')?.phase === 'completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster node validates upgradeAutoRecover and auto-recovers on start', async () => {
  const dir = tempDir();
  try {
    const base: ClusterNodeConfig = {
      nodeId: 'solo',
      host: '127.0.0.1',
      raftPort: 0,
      httpPort: 0,
      peers: [],
      groups: 1,
      dataDir: dir,
      raft: FAST_RAFT,
      operationTimeoutMs: 200,
    };
    assert.throws(
      () =>
        parseClusterNodeConfig({
          ...base,
          upgradeAutoRecover: 'yes' as unknown as boolean,
        }),
      (error: unknown) => error instanceof ClusterConfigError,
    );
    assert.throws(
      () => parseClusterNodeConfig({ ...base, upgradeAutoRecover: true }),
      (error: unknown) => error instanceof ClusterConfigError,
    );
    const parsed = parseClusterNodeConfig({
      ...base,
      upgrade: portsFor(ledgerOf(['solo'])),
      upgradeAutoRecover: true,
    });
    assert.equal(parsed.upgradeAutoRecover, true);
    assert.equal(parseClusterNodeConfig(base).upgradeAutoRecover, undefined);

    const prior: RollingUpgradeEvent = {
      type: 'plan_validated',
      timestamp: 450,
      details: { beforeRestart: true },
    };
    const file = join(dir, CLUSTER_UPGRADE_JOURNAL_FILE);
    writeLines(file, [
      planLine(
        1,
        400,
        planOf({
          id: 'solo-auto',
          nodes: ['solo'],
          allowInfeasible: true,
          healthCheckNames: ['ready'],
        }),
      ),
      statusLine(
        2,
        450,
        snapshotOf('solo-auto', 'rolling', {
          totalNodes: 1,
          totalBatches: 1,
          startedAt: 400,
          events: [prior],
          batches: [
            {
              index: 1,
              isCanary: false,
              status: 'pending',
              nodes: [{ nodeId: 'solo', status: 'pending' }],
            },
          ],
        }),
      ),
    ]);
    const ledger = ledgerOf(['solo']);
    const node = new ClusterNode({
      ...base,
      upgrade: portsFor(ledger, {
        healthChecks: {
          ready: async () => ({ healthy: true, nodes: [], evaluatedAt: 1 }),
        },
      }),
      upgradeAutoRecover: true,
    });
    try {
      const address = await node.start();
      const port = address.httpPort as number;
      const report = await http(port, 'GET', '/control/upgrades/recovery');
      assert.equal(report.status, 200, JSON.stringify(report.body));
      assert.deepEqual(resultOf(report)['recovery'], {
        attempted: true,
        recovered: true,
        planId: 'solo-auto',
        skippedNodes: [],
        inheritedEvents: 1,
      });
      const capabilities = await http(port, 'GET', '/capabilities');
      assert.ok(
        (resultOf(capabilities)['capabilities'] as string[]).includes('upgrade-auto-recovery'),
      );
      await waitFor(async () => {
        const reply = await http(port, 'GET', '/control/upgrades/solo-auto');
        return (
          reply.status === 200 &&
          (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'completed'
        );
      });
      assert.deepEqual(ledger.requested, ['solo']);
      const finished = await http(port, 'GET', '/control/upgrades/solo-auto');
      const status = resultOf(finished)['upgrade'] as RollingUpgradeStatus;
      assert.deepEqual(status.events.slice(0, 1), [prior]);
      assert.ok(status.events.length >= 2);
    } finally {
      await node.close();
    }

    const brokenDir = tempDir();
    const brokenNode = new ClusterNode({
      ...base,
      dataDir: brokenDir,
      upgrade: portsFor(ledgerOf(['solo'])),
      upgradeAutoRecover: true,
    });
    writeLines(join(brokenDir, CLUSTER_UPGRADE_JOURNAL_FILE), [
      planLine(
        1,
        400,
        planOf({
          id: 'broken-auto',
          nodes: ['solo'],
          allowInfeasible: true,
          preScript: 'missing-hook',
        }),
      ),
      statusLine(2, 450, snapshotOf('broken-auto', 'rolling', { totalNodes: 1 })),
    ]);
    try {
      const address = await brokenNode.start();
      const port = address.httpPort as number;
      const report = await http(port, 'GET', '/control/upgrades/recovery');
      assert.equal(report.status, 200, JSON.stringify(report.body));
      const recovery = resultOf(report)['recovery'] as Record<string, unknown>;
      assert.equal(recovery['attempted'], true);
      assert.equal(recovery['recovered'], false);
      assert.equal((recovery['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');
      assert.match(
        String((recovery['error'] as Record<string, unknown>)['message']),
        /missing-hook/,
      );
    } finally {
      await brokenNode.close();
      rmSync(brokenDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
