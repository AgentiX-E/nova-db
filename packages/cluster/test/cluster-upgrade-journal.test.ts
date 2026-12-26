import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClusterMember } from '@agentix-e/db-cluster/assemblers';
import type {
  RollingUpgradePlan,
  RollingUpgradeStatus,
} from '@agentix-e/db-node/rollingupgrade';
import {
  CLUSTER_UPGRADE_JOURNAL_FILE,
  CLUSTER_UPGRADE_JOURNAL_SCHEMA,
  ClusterNode,
  ClusterUpgradeJournal,
  ClusterUpgradeSurface,
  parseClusterNodeConfig,
  toUpgradePlanRecord,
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
  return mkdtempSync(join(tmpdir(), 'novadb-cluster-journal-'));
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
  events: RollingUpgradeStatus['events'] = [],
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

interface JournalLedger {
  readonly versions: Record<string, string>;
  readonly requested: string[];
}

function ledgerOf(ids: readonly string[]): JournalLedger {
  const versions: Record<string, string> = {};
  for (const id of ids) versions[id] = '1.0.0';
  return { versions, requested: [] };
}

function portsFor(
  ledger: JournalLedger,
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
    try {
      const parsed = JSON.parse(line) as { seq?: unknown };
      if (typeof parsed.seq === 'number') seqs.push(parsed.seq);
    } catch {
      // Fixture files intentionally contain malformed lines.
    }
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

test('plan records strip host callbacks and journal round trips plan and status entries', () => {
  const minimalPlan = planOf();
  const minimal = toUpgradePlanRecord(minimalPlan);
  assert.deepEqual(minimal, {
    id: 'plan-1',
    name: 'Plan One',
    targetVersion: '2.0.0',
    nodes: ['n1', 'n2', 'n3'],
    batchStrategy: 'one_by_one',
    rollbackTrigger: 'on_first_failure',
    healthCheckNames: ['quorum'],
  });
  assert.notEqual(minimal.nodes, minimalPlan.nodes);
  assert.notEqual(minimal.healthCheckNames, minimalPlan.healthCheckNames);

  const drainNode = async (): Promise<{ drained: boolean }> => ({ drained: true });
  const fullPlan = planOf({
    batchStrategy: 'fixed_size',
    batchSize: 2,
    canary: { fraction: 0.5, bakeTimeMs: 0, requiredChecks: ['quorum'], maxCanaryNodes: 1 },
    batchFailureThreshold: 0.5,
    drain: {
      timeoutMs: 10_000,
      waitForInflight: false,
      connectionDrainMs: 100,
      drainNode,
      forceStop: async () => undefined,
    },
    preScript: 'preflight',
    postScript: 'postflight',
    allowInfeasible: true,
    maxDurationMs: 60_000,
    upgradeTimeoutMs: 5_000,
    upgradePollIntervalMs: 50,
  });
  const full = toUpgradePlanRecord(fullPlan);
  assert.deepEqual(JSON.parse(JSON.stringify(full)), {
    id: 'plan-1',
    name: 'Plan One',
    targetVersion: '2.0.0',
    nodes: ['n1', 'n2', 'n3'],
    batchStrategy: 'fixed_size',
    batchSize: 2,
    canary: { fraction: 0.5, bakeTimeMs: 0, requiredChecks: ['quorum'], maxCanaryNodes: 1 },
    rollbackTrigger: 'on_first_failure',
    batchFailureThreshold: 0.5,
    drain: { timeoutMs: 10_000, waitForInflight: false, connectionDrainMs: 100 },
    preScript: 'preflight',
    postScript: 'postflight',
    allowInfeasible: true,
    healthCheckNames: ['quorum'],
    maxDurationMs: 60_000,
    upgradeTimeoutMs: 5_000,
    upgradePollIntervalMs: 50,
  });
  assert.equal('drainNode' in (full.drain as object), false);
  assert.notEqual(full.canary, fullPlan.canary);
  assert.notEqual(full.canary?.requiredChecks, fullPlan.canary?.requiredChecks);

  const dir = tempDir();
  try {
    const emptyFile = join(dir, 'missing.jsonl');
    const empty = new ClusterUpgradeJournal({ file: emptyFile });
    assert.equal(empty.status('plan-1'), null);
    assert.deepEqual(empty.summaries(), []);

    const file = join(dir, 'nested', 'journal.jsonl');
    const journal = new ClusterUpgradeJournal({ file });
    assert.equal(journal.appendPlan(minimalPlan), true);
    const event = {
      type: 'upgrade_completed' as const,
      timestamp: 5,
      details: { upgradedNodes: 2 },
    };
    const completed = statusOf('plan-1', 'completed', [event], 100);
    assert.equal(journal.appendStatus(completed), true);
    assert.equal(journal.appendPlan(planOf({ id: 'plan-2', targetVersion: '3.0.0' })), true);
    assert.equal(journal.appendStatus(statusOf('ghost', 'paused', [], 200)), true);

    const rawLines = journalLines(file);
    assert.equal(rawLines.length, 4);
    const first = JSON.parse(rawLines[0] as string) as Record<string, unknown>;
    assert.equal(first['schema'], CLUSTER_UPGRADE_JOURNAL_SCHEMA);
    assert.equal(first['kind'], 'plan');
    assert.equal(first['seq'], 1);
    assert.equal(rawLines.every((line) => line.trim().length > 0), true);
    assert.deepEqual(lineSeqs(file), [1, 2, 3, 4]);

    assert.deepEqual(journal.status('plan-1'), completed);
    assert.equal(journal.status('plan-2'), null);
    assert.equal(journal.status('ghost')?.phase, 'paused');
    assert.equal(journal.status('absent'), null);

    const summaries = journal.summaries();
    assert.equal(summaries.length, 2);
    assert.deepEqual(
      summaries.map((summary) => ({
        planId: summary.planId,
        targetVersion: summary.targetVersion,
        phase: summary.phase,
        startedAt: summary.startedAt,
        eventCount: summary.eventCount,
      })),
      [
        { planId: 'plan-1', targetVersion: '2.0.0', phase: 'completed', startedAt: 100, eventCount: 1 },
        { planId: 'plan-2', targetVersion: '3.0.0', phase: null, startedAt: null, eventCount: 0 },
      ],
    );
    assert.equal(typeof summaries[0]?.recordedAt, 'number');
    assert.equal(typeof summaries[1]?.recordedAt, 'number');

    const reopened = new ClusterUpgradeJournal({ file });
    assert.equal(reopened.appendStatus(statusOf('plan-2', 'paused')), true);
    assert.deepEqual(lineSeqs(file), [1, 2, 3, 4, 5]);
    assert.equal(reopened.summaries()[1]?.phase, 'paused');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed, duplicate and out-of-order journal lines are tolerated', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'journal.jsonl');
    const validStatus = statusOf('kp', 'rolling', [], 90);
    const validPlan = { id: 'kp', targetVersion: '2.0.0', nodes: ['solo'] };
    const lines = [
      '',
      '   ',
      'not json',
      '[]',
      JSON.stringify({ schema: 2, kind: 'plan', seq: 1, at: 1, plan: validPlan }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: '1', at: 1, plan: validPlan }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 0, at: 1, plan: validPlan }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1.5, at: 1, plan: validPlan }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1, at: 'now', plan: validPlan }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1, at: null, plan: validPlan }),
      '{"schema":1,"kind":"plan","seq":1,"at":1e999,"plan":{"id":"kp","targetVersion":"2","nodes":[]}}',
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1, at: 1, plan: 'nope' }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1, at: 1, plan: [] }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1, at: 1, plan: { id: '', targetVersion: '2', nodes: [] } }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1, at: 1, plan: { id: 5, targetVersion: '2', nodes: [] } }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1, at: 1, plan: { id: 'kp', targetVersion: 5, nodes: [] } }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 1, at: 1, plan: { id: 'kp', targetVersion: '2', nodes: 'x' } }),
      JSON.stringify({ schema: 1, kind: 'other', seq: 1, at: 1 }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 5, status: validStatus }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: '', status: validStatus }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'kp', status: 5 }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'kp', status: [] }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'kp', status: { ...validStatus, planId: 5 } }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'kp', status: { ...validStatus, planId: '' } }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'kp', status: { ...validStatus, phase: 'weird' } }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'kp', status: { ...validStatus, phase: 5 } }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'kp', status: { ...validStatus, batches: 'x' } }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'kp', status: { ...validStatus, events: 'x' } }),
      JSON.stringify({ schema: 1, kind: 'status', seq: 2, at: 1, planId: 'other', status: validStatus }),
      // Valid entries intentionally out of order, with one duplicate seq pair.
      JSON.stringify({
        schema: 1,
        kind: 'status',
        seq: 9,
        at: 900,
        planId: 'kp',
        status: {
          ...validStatus,
          phase: 'rolling',
          events: [{ type: 'batch_started', timestamp: 1, details: {} }],
        },
      }),
      JSON.stringify({ schema: 1, kind: 'plan', seq: 8, at: 800, plan: validPlan }),
      JSON.stringify({
        schema: 1,
        kind: 'plan',
        seq: 8,
        at: 801,
        plan: { ...validPlan, targetVersion: '9.9.9' },
      }),
      JSON.stringify({
        schema: 1,
        kind: 'status',
        seq: 10,
        at: 1000,
        planId: 'other-plan',
        status: { ...validStatus, planId: 'other-plan', phase: 'completed' },
      }),
      JSON.stringify({
        schema: 1,
        kind: 'plan',
        seq: 11,
        at: 1100,
        plan: { ...validPlan, targetVersion: '8.8.8' },
      }),
      JSON.stringify({
        schema: 1,
        kind: 'plan',
        seq: 12,
        at: 1200,
        plan: { id: 'only-plan', targetVersion: '3.0.0', nodes: ['x'] },
      }),
    ];
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

    const journal = new ClusterUpgradeJournal({ file });
    const kp = journal.status('kp');
    assert.equal(kp?.phase, 'rolling');
    assert.equal(kp?.events.length, 1);
    assert.equal(journal.status('other-plan')?.phase, 'completed');
    assert.equal(journal.status('only-plan'), null);
    assert.equal(journal.status('absent'), null);

    const summaries = journal.summaries();
    assert.deepEqual(
      summaries.map((summary) => ({
        planId: summary.planId,
        targetVersion: summary.targetVersion,
        phase: summary.phase,
        startedAt: summary.startedAt,
        recordedAt: summary.recordedAt,
        eventCount: summary.eventCount,
      })),
      [
        {
          planId: 'kp',
          targetVersion: '2.0.0',
          phase: 'rolling',
          startedAt: 90,
          recordedAt: 900,
          eventCount: 1,
        },
        {
          planId: 'only-plan',
          targetVersion: '3.0.0',
          phase: null,
          startedAt: null,
          recordedAt: 1200,
          eventCount: 0,
        },
      ],
    );

    assert.equal(journal.appendPlan(planOf({ id: 'next-plan' })), true);
    assert.deepEqual(lineSeqs(file).slice(-1), [13]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('journal rejects an empty path and reports write failures without throwing', () => {
  assert.throws(
    () => new ClusterUpgradeJournal({ file: '' }),
    (error: unknown) => error instanceof ClusterConfigError,
  );
  const dir = tempDir();
  try {
    const directoryJournal = new ClusterUpgradeJournal({ file: dir });
    assert.equal(directoryJournal.appendPlan(planOf()), false);
    assert.equal(directoryJournal.appendStatus(statusOf('plan-1', 'idle')), false);
    assert.equal(directoryJournal.status('plan-1'), null);
    assert.deepEqual(directoryJournal.summaries(), []);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory\n', 'utf8');
    const blocked = new ClusterUpgradeJournal({ file: join(blocker, 'journal.jsonl') });
    assert.equal(blocked.appendPlan(planOf()), false);
    assert.equal(blocked.appendStatus(statusOf('plan-1', 'idle')), false);
    assert.equal(blocked.status('absent'), null);
    assert.deepEqual(blocked.summaries(), []);

    mkdirSync(join(dir, 'nested'), { recursive: true });
    const nested = new ClusterUpgradeJournal({ file: join(dir, 'nested', 'ok', 'journal.jsonl') });
    assert.equal(nested.appendPlan(planOf()), true);
    assert.equal(nested.status('plan-1'), null);
    assert.equal(nested.summaries().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface journals plans and terminal snapshots and answers from the journal after restart', async () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'journal.jsonl');
    const ledger = ledgerOf(['n1', 'n2', 'n3']);
    const surface = new ClusterUpgradeSurface({
      ports: portsFor(ledger),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: file,
    });
    assert.deepEqual(surface.plans(), []);

    const started = surface.start(planOf());
    assert.equal(started.planId, 'plan-1');
    await waitFor(() => new ClusterUpgradeJournal({ file }).status('plan-1')?.phase === 'completed');
    const durable = new ClusterUpgradeJournal({ file }).status('plan-1');
    assert.equal(durable?.phase, 'completed');
    assert.equal(durable?.upgradedNodes, 3);
    assert.equal(durable?.events.some((event) => event.type === 'upgrade_completed'), true);

    const live = surface.status('plan-1');
    assert.equal(live?.phase, 'completed');
    const before = journalLines(file).length;
    assert.equal(surface.status('plan-1')?.phase, 'completed');
    assert.equal(surface.status('plan-1')?.phase, 'completed');
    assert.equal(journalLines(file).length, before);

    const summaries = surface.plans();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]?.planId, 'plan-1');
    assert.equal(summaries[0]?.targetVersion, '2.0.0');
    assert.equal(summaries[0]?.phase, 'completed');
    assert.equal(typeof summaries[0]?.startedAt, 'number');
    assert.equal(summaries[0]?.eventCount, durable?.events.length);

    const restartedLedger = ledgerOf(['n1', 'n2', 'n3']);
    const restarted = new ClusterUpgradeSurface({
      ports: portsFor(restartedLedger),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: file,
    });
    assert.equal(restarted.status('plan-1')?.phase, 'completed');
    assert.equal(restarted.status('absent'), null);
    assert.equal(await restarted.pause('plan-1'), null);
    assert.equal(await restarted.resume('plan-1'), null);
    assert.equal(await restarted.rollback('plan-1'), null);
    assert.equal(restarted.plans().length, 1);

    restarted.start(planOf({ id: 'plan-2', targetVersion: '3.0.0', rollbackTrigger: 'manual_only' }));
    await waitFor(async () => restarted.status('plan-2')?.phase === 'completed');
    const allPlans = restarted.plans();
    assert.deepEqual(
      allPlans.map((summary) => ({ planId: summary.planId, phase: summary.phase })),
      [
        { planId: 'plan-1', phase: 'completed' },
        { planId: 'plan-2', phase: 'completed' },
      ],
    );
    const seqs = lineSeqs(file);
    assert.equal(seqs.every((seq, index) => index === 0 || seq > (seqs[index - 1] as number)), true);

    // Control actions on the live plan still route through the journal.
    const paused = await restarted.pause('plan-2');
    assert.equal(paused?.phase, 'completed');
    const resumed = await restarted.resume('plan-2');
    assert.equal(resumed?.phase, 'completed');
    const rolled = await restarted.rollback('plan-2');
    assert.equal(rolled?.rolledBackNodes, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface journals a refused plan and keeps rolling when the journal is unwritable', async () => {
  const dir = tempDir();
  try {
    const failedFile = join(dir, 'failed.jsonl');
    const soloLedger = ledgerOf(['solo']);
    const soloSurface = new ClusterUpgradeSurface({
      ports: portsFor(soloLedger),
      members: () => SOLO,
      isAlive: () => true,
      journalFile: failedFile,
    });
    soloSurface.start(
      planOf({ id: 'infeasible-1', nodes: ['solo'], batchStrategy: 'one_by_one' }),
    );
    await waitFor(() => new ClusterUpgradeJournal({ file: failedFile }).status('infeasible-1')?.phase === 'failed');
    const failed = new ClusterUpgradeJournal({ file: failedFile }).status('infeasible-1');
    assert.match(String(failed?.error), /infeasible/i);
    const failedSummary = soloSurface.plans()[0];
    assert.equal(failedSummary?.planId, 'infeasible-1');
    assert.equal(failedSummary?.phase, 'failed');
    assert.equal(failedSummary?.eventCount, 0);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x\n', 'utf8');
    const blockedFile = join(blocker, 'journal.jsonl');
    const ledger = ledgerOf(['n1', 'n2', 'n3']);
    const blockedSurface = new ClusterUpgradeSurface({
      ports: portsFor(ledger),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: blockedFile,
    });
    blockedSurface.start(planOf({ id: 'blocked-1' }));
    await waitFor(async () => blockedSurface.status('blocked-1')?.phase === 'completed');
    assert.equal(blockedSurface.status('blocked-1')?.upgradedNodes, 3);
    assert.deepEqual(blockedSurface.plans(), []);
    const blockedRestart = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: blockedFile,
    });
    assert.equal(blockedRestart.status('blocked-1'), null);

    const memoryLedger = ledgerOf(['n1', 'n2', 'n3']);
    const memoryOnly = new ClusterUpgradeSurface({
      ports: portsFor(memoryLedger),
      members: () => MEMBERS,
      isAlive: () => true,
    });
    const nullJournal = new ClusterUpgradeSurface({
      ports: portsFor(ledgerOf(['n1', 'n2', 'n3'])),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: null,
    });
    assert.deepEqual(memoryOnly.plans(), []);
    assert.deepEqual(nullJournal.plans(), []);
    assert.equal(memoryOnly.status('none'), null);
    memoryOnly.start(planOf({ id: 'mem-1' }));
    await waitFor(async () => memoryOnly.status('mem-1')?.phase === 'completed');
    assert.equal(existsSync(join(dir, 'absent.jsonl')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface journals force-stop drain outcomes', async () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'force.jsonl');
    const ledger = ledgerOf(['n1', 'n2', 'n3']);
    const forced: string[] = [];
    const surface = new ClusterUpgradeSurface({
      ports: portsFor(ledger, {
        drainNode: async () => ({ drained: false, inFlight: 2, queueDepth: 1 }),
        forceStop: async (nodeId) => {
          forced.push(nodeId);
        },
      }),
      members: () => MEMBERS,
      isAlive: () => true,
      journalFile: file,
    });
    surface.start(planOf({ id: 'forced-1' }));
    await waitFor(() => new ClusterUpgradeJournal({ file }).status('forced-1')?.phase === 'completed');
    assert.equal(forced.length, 3);
    const durable = new ClusterUpgradeJournal({ file }).status('forced-1');
    assert.equal(durable?.upgradedNodes, 3);
    assert.equal(durable?.events.some((event) => event.type === 'force_stop_applied'), true);
    assert.equal(durable?.events.some((event) => event.type === 'drain_timeout'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cluster node config validates the journal path and routes list and durable plans', async () => {
  const base = {
    nodeId: 'solo',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: '/tmp/novadb-journal-config',
  };
  for (const invalid of ['', 5, true]) {
    assert.throws(
      () => parseClusterNodeConfig({ ...base, upgradeJournalFile: invalid as never }),
      (error: unknown) => error instanceof ClusterConfigError,
    );
  }
  assert.equal(parseClusterNodeConfig({ ...base, upgradeJournalFile: null }).upgradeJournalFile, null);
  assert.equal(
    parseClusterNodeConfig({ ...base, upgradeJournalFile: '/tmp/custom.jsonl' }).upgradeJournalFile,
    '/tmp/custom.jsonl',
  );
  assert.equal('upgradeJournalFile' in parseClusterNodeConfig(base), false);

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
  });
  try {
    const address = await node.start();
    const port = address.httpPort as number;
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return groups[0]?.['leaderId'] === 'solo' && groups[0]?.['role'] === 'leader';
    });

    const initial = await http(port, 'GET', '/control/upgrades');
    assert.equal(initial.status, 200);
    assert.deepEqual(resultOf(initial)['upgrades'], []);

    const refused = await http(port, 'POST', '/control/upgrades', {
      id: 'solo-refused',
      targetVersion: '2.0.0',
      nodes: ['solo'],
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'on_first_failure',
    });
    assert.equal(refused.status, 200);
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/upgrades/solo-refused');
      return reply.status === 200 && (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'failed';
    });
    const failed = assertStatusPhase(
      await http(port, 'GET', '/control/upgrades/solo-refused'),
      'failed',
    );
    assert.match(String(failed.error), /infeasible/i);

    const accepted = await http(port, 'POST', '/control/upgrades', {
      id: 'solo-ok',
      targetVersion: '2.0.0',
      nodes: ['solo'],
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'on_first_failure',
      allowInfeasible: true,
    });
    assert.equal(accepted.status, 200);
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/upgrades/solo-ok');
      return reply.status === 200 && (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'completed';
    });
    assertStatusPhase(await http(port, 'GET', '/control/upgrades/solo-ok'), 'completed');
    assert.equal(existsSync(join(dir, CLUSTER_UPGRADE_JOURNAL_FILE)), true);
    const listed = await http(port, 'GET', '/control/upgrades');
    const upgrades = resultOf(listed)['upgrades'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      upgrades.map((entry) => ({ planId: entry['planId'], phase: entry['phase'] })),
      [
        { planId: 'solo-refused', phase: 'failed' },
        { planId: 'solo-ok', phase: 'completed' },
      ],
    );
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
    assertStatusPhase(await http(restartedPort, 'GET', '/control/upgrades/solo-ok'), 'completed');
    const durableFailed = assertStatusPhase(
      await http(restartedPort, 'GET', '/control/upgrades/solo-refused'),
      'failed',
    );
    assert.match(String(durableFailed.error), /infeasible/i);
    assertProblem(await http(restartedPort, 'GET', '/control/upgrades/absent'), 'E_NOT_FOUND', 404);
    for (const action of ['pause', 'resume', 'rollback']) {
      assertProblem(
        await http(restartedPort, 'POST', `/control/upgrades/solo-ok/${action}`),
        'E_NOT_FOUND',
        404,
      );
    }
    const restartedList = await http(restartedPort, 'GET', '/control/upgrades');
    assert.equal((resultOf(restartedList)['upgrades'] as unknown[]).length, 2);
    await restarted.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const disabledDir = tempDir();
  const disabled = new ClusterNode({
    nodeId: 'solo',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: disabledDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 200,
    upgrade: portsFor(ledgerOf(['solo'])),
    upgradeJournalFile: null,
  });
  try {
    const address = await disabled.start();
    const port = address.httpPort as number;
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return groups[0]?.['leaderId'] === 'solo' && groups[0]?.['role'] === 'leader';
    });
    const started = await http(port, 'POST', '/control/upgrades', {
      id: 'solo-memory',
      targetVersion: '2.0.0',
      nodes: ['solo'],
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'on_first_failure',
      allowInfeasible: true,
    });
    assert.equal(started.status, 200);
    await waitFor(async () => {
      const reply = await http(port, 'GET', '/control/upgrades/solo-memory');
      return reply.status === 200 && (resultOf(reply)['upgrade'] as RollingUpgradeStatus).phase === 'completed';
    });
    const listed = await http(port, 'GET', '/control/upgrades');
    assert.equal(listed.status, 200);
    assert.deepEqual(resultOf(listed)['upgrades'], []);
    assert.equal(existsSync(join(disabledDir, CLUSTER_UPGRADE_JOURNAL_FILE)), false);
    await disabled.close();
  } finally {
    rmSync(disabledDir, { recursive: true, force: true });
  }

  rmSync(dir, { recursive: true, force: true });
  const portlessDir = tempDir();
  const portless = new ClusterNode({
    nodeId: 'solo',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: portlessDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 200,
  });
  try {
    const address = await portless.start();
    assertProblem(
      await http(address.httpPort as number, 'GET', '/control/upgrades'),
      'E_UPGRADE_UNAVAILABLE',
      503,
    );
  } finally {
    await portless.close();
    rmSync(portlessDir, { recursive: true, force: true });
  }
});
