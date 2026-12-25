import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '@agentix-e/novadb-node';
import {
  UpgradeControlError,
  type BatchHealth,
  type RollingUpgradeStatus,
} from '@agentix-e/db-node/rollingupgrade';
import {
  ClusterNode,
  ClusterUpgradeSurface,
  parseClusterNodeConfig,
  parseClusterUpgradePorts,
  parseRollingUpgradePlanRequest,
  translateUpgradeControlError,
  type ClusterNodeConfig,
  type ClusterUpgradePorts,
} from '../src/index.ts';
import { ClusterConfigError, type RaftConfig } from '../src/raft.ts';

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

interface RequestOptions {
  readonly body?: unknown;
}

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 400,
  heartbeatIntervalMs: 40,
  leaseDurationMs: 120,
  rpcTimeoutMs: 200,
  snapshotThresholdEntries: 8,
  tickIntervalMs: 10,
};

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-cluster-upgrade-'));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

async function http(
  port: number,
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<Reply> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: payload === undefined ? {} : { 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  const parsed = text.length === 0 ? null : (JSON.parse(text) as unknown);
  return { status: response.status, body: parsed as Record<string, unknown> | null };
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
  throw new Error('condition was not met before timeout');
}

function assertProblem(reply: Reply, code: string, status: number): void {
  assert.equal(reply.status, status);
  assert.ok(reply.body !== null);
  assert.equal(reply.body['type'], `urn:novadb:error:${code}`);
  assert.equal(reply.body['code'], code);
}

function resultOf(reply: Reply): Record<string, unknown> {
  assert.ok(reply.body !== null);
  return reply.body['results'] as Record<string, unknown>;
}

function upgradeOf(reply: Reply): RollingUpgradeStatus {
  return resultOf(reply)['upgrade'] as RollingUpgradeStatus;
}

interface UpgradeLedger {
  readonly versions: Record<string, string>;
  readonly requested: Array<{ nodeId: string; version: string }>;
  readonly drained: string[];
  readonly rolledBack: Array<{ nodeId: string; version: string | undefined }>;
  readonly gates: Set<string>;
  readonly pending: Array<() => void>;
}

function createLedger(ids: readonly string[], version = '1.0.0'): UpgradeLedger {
  const versions: Record<string, string> = {};
  for (const id of ids) versions[id] = version;
  return { versions, requested: [], drained: [], rolledBack: [], gates: new Set(), pending: [] };
}

function releaseGated(ledger: UpgradeLedger): void {
  ledger.gates.clear();
  while (ledger.pending.length > 0) ledger.pending.shift()?.();
}

function portsFor(
  ledger: UpgradeLedger,
  overrides: Partial<ClusterUpgradePorts> = {},
): ClusterUpgradePorts {
  return {
    reportedVersion: async (nodeId) => ledger.versions[nodeId] ?? null,
    requestUpgrade: async (nodeId, version) => {
      const fromVersion = ledger.versions[nodeId];
      ledger.requested.push({ nodeId, version });
      if (ledger.gates.has(nodeId)) {
        await new Promise<void>((resolve) => {
          ledger.pending.push(resolve);
        });
      }
      ledger.versions[nodeId] = version;
      return fromVersion === undefined ? {} : { fromVersion };
    },
    rollback: async (nodeId, version) => {
      ledger.rolledBack.push({ nodeId, version });
      if (version !== undefined) ledger.versions[nodeId] = version;
    },
    drainNode: async (nodeId) => {
      ledger.drained.push(nodeId);
      return { drained: true, inFlight: 0, queueDepth: 0 };
    },
    ...overrides,
  };
}

interface UpgradeMember {
  readonly id: string;
  readonly node: ClusterNode;
  readonly dir: string;
  readonly httpPort: number;
}

async function startCluster(
  ids: readonly string[],
  portsForNode: (id: string) => ClusterUpgradePorts,
): Promise<{ readonly members: UpgradeMember[]; readonly portOf: (id: string) => number }> {
  const raftPorts: number[] = [];
  for (let index = 0; index < ids.length; index += 1) raftPorts.push(await freePort());
  const dirs = ids.map(() => tempDir());
  const pending = ids.map((id, index) => {
    const peers = ids
      .filter((other) => other !== id)
      .map((other) => ({
        nodeId: other,
        host: '127.0.0.1',
        port: raftPorts[ids.indexOf(other)] as number,
      }));
    return new ClusterNode({
      nodeId: id,
      host: '127.0.0.1',
      raftPort: raftPorts[index] as number,
      httpPort: 0,
      peers,
      groups: 1,
      dataDir: dirs[index] as string,
      raft: FAST_RAFT,
      operationTimeoutMs: 1000,
      upgrade: portsForNode(id),
    });
  });
  const httpPorts = await Promise.all(pending.map(async (node) => (await node.start()).httpPort));
  const members = pending.map((node, index) => ({
    id: ids[index] as string,
    node,
    dir: dirs[index] as string,
    httpPort: httpPorts[index] as number,
  }));
  return {
    members,
    portOf: (id) => members.find((member) => member.id === id)!.httpPort,
  };
}

async function closeCluster(members: readonly UpgradeMember[]): Promise<void> {
  for (const member of members) {
    await member.node.close();
    rmSync(member.dir, { recursive: true, force: true });
  }
}

async function settledLeader(
  members: readonly UpgradeMember[],
  portOf: (id: string) => number,
  timeoutMs = 12_000,
): Promise<string> {
  let leader: string | null = null;
  await waitFor(async () => {
    const seen = new Set<string>();
    for (const member of members) {
      const reply = await http(portOf(member.id), 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      if (groups.length !== 1) return false;
      const row = groups[0] as Record<string, unknown>;
      const leaderId = row['leaderId'];
      const role = row['role'];
      if (typeof leaderId !== 'string') return false;
      if (role !== (leaderId === member.id ? 'leader' : 'follower')) return false;
      seen.add(leaderId);
    }
    if (seen.size !== 1) return false;
    leader = [...seen][0] as string;
    return true;
  }, timeoutMs);
  assert.ok(leader !== null);
  return leader;
}

function errorCodeOf(error: unknown): string | null {
  if (error instanceof NovaError) return error.code;
  return null;
}

async function statusOf(port: number, planId: string): Promise<RollingUpgradeStatus> {
  return upgradeOf(await http(port, 'GET', `/control/upgrades/${planId}`));
}

async function waitForPhase(
  port: number,
  planId: string,
  phases: readonly string[],
  timeoutMs = 10_000,
): Promise<RollingUpgradeStatus> {
  let last: RollingUpgradeStatus | null = null;
  await waitFor(async () => {
    last = await statusOf(port, planId);
    return phases.includes(last.phase);
  }, timeoutMs);
  assert.ok(last !== null);
  return last;
}

const MINIMAL_PORTS: ClusterUpgradePorts = { reportedVersion: async () => null };

test('upgrade ports and plan requests enforce their closed contracts', () => {
  const minimal = parseClusterUpgradePorts({ reportedVersion: () => null });
  assert.equal(Object.isFrozen(minimal), true);
  assert.deepEqual(Object.keys(minimal), ['reportedVersion']);

  const customCheck = async (): Promise<BatchHealth> => ({
    healthy: true,
    nodes: [],
    evaluatedAt: 1,
  });
  const hook = () => undefined;
  const full = parseClusterUpgradePorts({
    reportedVersion: async () => '1.0.0',
    requestUpgrade: async () => undefined,
    rollback: async () => undefined,
    drainNode: async () => ({ drained: true }),
    forceStop: async () => undefined,
    isAlive: () => true,
    sleep: async () => undefined,
    healthChecks: { custom: customCheck },
    hooks: { preflight: hook },
    minBakeMs: 0,
  });
  assert.equal(typeof full.requestUpgrade, 'function');
  assert.equal(typeof full.rollback, 'function');
  assert.equal(typeof full.drainNode, 'function');
  assert.equal(typeof full.forceStop, 'function');
  assert.equal(typeof full.isAlive, 'function');
  assert.equal(typeof full.sleep, 'function');
  assert.equal(full.healthChecks?.['custom'], customCheck);
  assert.equal(full.hooks?.['preflight'], hook);
  assert.equal(full.minBakeMs, 0);
  assert.equal(parseClusterUpgradePorts({ reportedVersion: () => null, minBakeMs: 600_000 }).minBakeMs, 600_000);

  const invalidPorts: unknown[] = [
    'ports',
    [],
    {},
    { reportedVersion: 'nope' },
    { reportedVersion: () => null, unknown: true },
    { reportedVersion: () => null, requestUpgrade: 'nope' },
    { reportedVersion: () => null, rollback: 5 },
    { reportedVersion: () => null, drainNode: true },
    { reportedVersion: () => null, forceStop: [] },
    { reportedVersion: () => null, isAlive: 'nope' },
    { reportedVersion: () => null, sleep: {} },
    { reportedVersion: () => null, healthChecks: 'nope' },
    { reportedVersion: () => null, healthChecks: { '': () => true } },
    { reportedVersion: () => null, healthChecks: { custom: 'nope' } },
    { reportedVersion: () => null, healthChecks: { quorum: () => true } },
    { reportedVersion: () => null, hooks: 'nope' },
    { reportedVersion: () => null, hooks: { '': hook } },
    { reportedVersion: () => null, hooks: { preflight: 'nope' } },
    { reportedVersion: () => null, minBakeMs: -1 },
    { reportedVersion: () => null, minBakeMs: 600_001 },
    { reportedVersion: () => null, minBakeMs: 1.5 },
    { reportedVersion: () => null, minBakeMs: '10' },
  ];
  for (const candidate of invalidPorts) {
    assert.throws(() => parseClusterUpgradePorts(candidate), ClusterConfigError);
  }

  const config = parseClusterNodeConfig({
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: '/tmp/novadb-upgrade-config',
  });
  assert.equal(config.upgrade, undefined);
  const withUpgrade = parseClusterNodeConfig({
    nodeId: 'n1',
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 1,
    dataDir: '/tmp/novadb-upgrade-config',
    upgrade: minimal,
  });
  assert.equal(withUpgrade.upgrade?.reportedVersion, minimal.reportedVersion);
  assert.throws(
    () =>
      parseClusterNodeConfig({
        nodeId: 'n1',
        host: '127.0.0.1',
        raftPort: 0,
        httpPort: 0,
        peers: [],
        groups: 1,
        dataDir: '/tmp/novadb-upgrade-config',
        upgrade: 'nope' as never,
      }),
    ClusterConfigError,
  );

  assert.equal(translateUpgradeControlError(new Error('boom')) instanceof Error, true);
  const plain = new Error('plain');
  assert.equal(translateUpgradeControlError(plain), plain);
  const translated = translateUpgradeControlError(new UpgradeControlError('E_UPGRADE_IN_PROGRESS', 'busy'));
  assert.equal(translated instanceof NovaError, true);
  assert.equal(errorCodeOf(translated), 'E_UPGRADE_IN_PROGRESS');
  assert.equal((translated as NovaError).status, 409);

  const members = [
    { id: 'n1', role: 'leader' as const, zone: 'a' },
    { id: 'n2', role: 'follower' as const, zone: 'b' },
  ];
  const context = {
    members: () => members,
    healthChecks: new Set(['quorum', 'custom']),
    hooks: new Set(['preflight', 'postflight']),
    ports: { drainNode: async () => ({ drained: true }), forceStop: async () => undefined },
    minBakeMs: 100,
  };
  const minimalPlan = parseRollingUpgradePlanRequest(
    {
      id: 'rollout-1',
      targetVersion: '2.0.0',
      nodes: ['n1', 'n2'],
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'manual_only',
    },
    context,
  );
  assert.equal(minimalPlan.name, 'rollout-1');
  assert.deepEqual(minimalPlan.healthCheckNames, ['quorum']);
  assert.deepEqual(minimalPlan.drain, {
    timeoutMs: 30_000,
    waitForInflight: true,
    connectionDrainMs: 5_000,
    drainNode: context.ports.drainNode,
    forceStop: context.ports.forceStop,
  });
  assert.equal('batchSize' in minimalPlan, false);
  assert.equal('canary' in minimalPlan, false);
  assert.equal('preScript' in minimalPlan, false);
  assert.equal('allowInfeasible' in minimalPlan, false);

  const richPlan = parseRollingUpgradePlanRequest(
    {
      id: 'rollout_2',
      name: 'Release 2',
      targetVersion: '2.0.0',
      nodes: ['n2', 'n1'],
      batchStrategy: 'percentage',
      batchSize: 50,
      canary: {
        fraction: 0.5,
        bakeTimeMs: 100,
        requiredChecks: ['custom', 'custom'],
        maxCanaryNodes: 1,
      },
      rollbackTrigger: 'on_batch_threshold',
      batchFailureThreshold: 0.5,
      drain: { timeoutMs: 1000, waitForInflight: false, connectionDrainMs: 0 },
      preScript: 'preflight',
      postScript: 'postflight',
      allowInfeasible: true,
      healthCheckNames: ['quorum', 'custom', 'quorum'],
      maxDurationMs: 60_000,
      upgradeTimeoutMs: 500,
      upgradePollIntervalMs: 10,
    },
    context,
  );
  assert.equal(richPlan.name, 'Release 2');
  assert.equal(richPlan.batchStrategy, 'percentage');
  assert.equal(richPlan.batchSize, 50);
  assert.deepEqual(richPlan.canary, {
    fraction: 0.5,
    bakeTimeMs: 100,
    requiredChecks: ['custom'],
    maxCanaryNodes: 1,
  });
  assert.equal(richPlan.batchFailureThreshold, 0.5);
  assert.deepEqual(richPlan.drain, {
    timeoutMs: 1000,
    waitForInflight: false,
    connectionDrainMs: 0,
    drainNode: context.ports.drainNode,
    forceStop: context.ports.forceStop,
  });
  assert.equal(richPlan.preScript, 'preflight');
  assert.equal(richPlan.postScript, 'postflight');
  assert.equal(richPlan.allowInfeasible, true);
  assert.deepEqual(richPlan.healthCheckNames, ['quorum', 'custom']);
  assert.equal(richPlan.maxDurationMs, 60_000);
  assert.equal(richPlan.upgradeTimeoutMs, 500);
  assert.equal(richPlan.upgradePollIntervalMs, 10);
  const plainDrainPlan = parseRollingUpgradePlanRequest(
    {
      id: 'rollout-3',
      targetVersion: '2.0.0',
      nodes: ['n1'],
      batchStrategy: 'fixed_size',
      batchSize: 1,
      rollbackTrigger: 'on_first_failure',
      drain: { timeoutMs: 1000 },
      canary: { fraction: 1, bakeTimeMs: 100, requiredChecks: [] },
    },
    { ...context, ports: {} },
  );
  assert.deepEqual(plainDrainPlan.drain, {
    timeoutMs: 1000,
    waitForInflight: true,
    connectionDrainMs: 5_000,
  });
  assert.equal(plainDrainPlan.canary?.maxCanaryNodes, undefined);
  const sparseDrainPlan = parseRollingUpgradePlanRequest(
    {
      id: 'rollout-4',
      targetVersion: '2.0.0',
      nodes: ['n1'],
      batchStrategy: 'all_at_once',
      rollbackTrigger: 'on_first_failure',
      drain: { waitForInflight: false, connectionDrainMs: 10 },
    },
    { ...context, ports: {} },
  );
  assert.deepEqual(sparseDrainPlan.drain, {
    timeoutMs: 30_000,
    waitForInflight: false,
    connectionDrainMs: 10,
  });

  const badBodies: unknown[] = [
    null,
    [],
    'plan',
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', extra: 1 },
    { id: '', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'bad id', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', name: '', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', name: ' padded ', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: 5, nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: 'n1', batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: [], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    {
      id: 'rollout-1',
      targetVersion: '2.0.0',
      nodes: Array.from({ length: 257 }, (_value, index) => `n${index}`),
      batchStrategy: 'one_by_one',
      rollbackTrigger: 'manual_only',
    },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: [5], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n9'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1', 'n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'nope', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 5, rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'fixed_size', rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'fixed_size', batchSize: 0, rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'fixed_size', batchSize: 1025, rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'percentage', batchSize: 101, rollbackTrigger: 'manual_only' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'nope' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', batchFailureThreshold: 0 },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', batchFailureThreshold: 1.5 },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', batchFailureThreshold: 'half' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', preScript: 'missing' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', postScript: 5 },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', allowInfeasible: 'yes' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', healthCheckNames: 'quorum' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', healthCheckNames: [''] },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', healthCheckNames: [] },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', healthCheckNames: ['missing'] },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: 'yes' },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: { fraction: 0.5, bakeTimeMs: 100, requiredChecks: [], extra: 1 } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: { fraction: 0, bakeTimeMs: 100, requiredChecks: [] } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: { fraction: 1.5, bakeTimeMs: 100, requiredChecks: [] } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: { fraction: 0.5, bakeTimeMs: 99, requiredChecks: [] } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: { fraction: 0.5, bakeTimeMs: 3_600_001, requiredChecks: [] } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: { fraction: 0.5, bakeTimeMs: 100, requiredChecks: 'custom' } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: { fraction: 0.5, bakeTimeMs: 100, requiredChecks: ['missing'] } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', canary: { fraction: 0.5, bakeTimeMs: 100, requiredChecks: [], maxCanaryNodes: 0 } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', drain: 5 },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', drain: { extra: 1 } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', drain: { timeoutMs: 0 } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', drain: { timeoutMs: 600_001 } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', drain: { waitForInflight: 'yes' } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', drain: { connectionDrainMs: -1 } },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', maxDurationMs: 0 },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', maxDurationMs: 86_400_001 },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', upgradeTimeoutMs: 0 },
    { id: 'rollout-1', targetVersion: '2.0.0', nodes: ['n1'], batchStrategy: 'one_by_one', rollbackTrigger: 'manual_only', upgradePollIntervalMs: 60_001 },
  ];
  for (const body of badBodies) {
    assert.throws(
      () => parseRollingUpgradePlanRequest(body, context),
      (error: unknown) => errorCodeOf(error) === 'E_VALIDATION_FAILED',
    );
  }

  const surface = new ClusterUpgradeSurface({
    ports: MINIMAL_PORTS,
    members: () => members,
    isAlive: () => true,
  });
  assert.deepEqual(surface.status('missing'), null);
  assert.throws(
    () => surface.start({ id: 'bad' }),
    (error: unknown) => errorCodeOf(error) === 'E_VALIDATION_FAILED',
  );
  assert.equal(surface.status('bad'), null);
});

test('cluster node without upgrade ports refuses upgrade control and exposes no capability', async () => {
  const dir = tempDir();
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
  });
  try {
    const address = await node.start();
    const capabilities = await http(address.httpPort, 'GET', '/capabilities');
    assert.equal(capabilities.status, 200);
    assert.equal((resultOf(capabilities)['capabilities'] as string[]).includes('rolling-upgrade'), false);

    const started = await http(address.httpPort, 'POST', '/control/upgrades', {
      body: { id: 'rollout-1' },
    });
    assertProblem(started, 'E_UPGRADE_UNAVAILABLE', 503);
    assertProblem(await http(address.httpPort, 'GET', '/control/upgrades/rollout-1'), 'E_UPGRADE_UNAVAILABLE', 503);
    for (const action of ['pause', 'resume', 'rollback']) {
      assertProblem(
        await http(address.httpPort, 'POST', `/control/upgrades/rollout-1/${action}`),
        'E_UPGRADE_UNAVAILABLE',
        503,
      );
    }
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rolling upgrade orders followers before the leader and verifies reported versions', async () => {
  const ids = ['n1', 'n2', 'n3'];
  const ledger = createLedger(ids);
  const cluster = await startCluster(ids, () => portsFor(ledger));
  try {
    const leaderId = await settledLeader(cluster.members, cluster.portOf);
    const controlPort = cluster.portOf(ids.find((id) => id !== leaderId) as string);

    const capabilities = await http(controlPort, 'GET', '/capabilities');
    assert.equal((resultOf(capabilities)['capabilities'] as string[]).includes('rolling-upgrade'), true);

    const started = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'rollout-1',
        targetVersion: '2.0.0',
        nodes: ids,
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
      },
    });
    assert.equal(started.status, 200);
    assert.equal(upgradeOf(started).planId, 'rollout-1');

    const completed = await waitForPhase(controlPort, 'rollout-1', ['completed']);
    assert.equal(completed.phase, 'completed');
    assert.equal(completed.totalNodes, 3);
    assert.equal(completed.upgradedNodes, 3);
    assert.equal(completed.failedNodes, 0);
    assert.equal(completed.rolledBackNodes, 0);
    assert.equal(completed.totalBatches, 3);
    assert.equal(completed.completedBatches, 3);
    assert.equal(typeof completed.durationMs, 'number');
    const order = completed.batches.flatMap((batch) => batch.nodes.map((node) => node.nodeId));
    assert.equal(order.length, 3);
    assert.deepEqual([...order.slice(0, 2)].sort(), ids.filter((id) => id !== leaderId).sort());
    assert.equal(order[2], leaderId);
    for (const batch of completed.batches) {
      for (const node of batch.nodes) {
        assert.equal(node.status, 'completed');
        assert.equal(node.reportedVersion, '2.0.0');
        assert.equal(node.fromVersion, '1.0.0');
      }
    }
    for (const id of ids) assert.equal(ledger.versions[id], '2.0.0');
    assert.deepEqual(
      ledger.requested.map((entry) => entry.nodeId),
      order,
    );
    assert.deepEqual([...ledger.drained].sort(), [...ids].sort());
    const eventTypes = new Set(completed.events.map((event) => event.type));
    assert.equal(eventTypes.has('plan_validated'), true);
    assert.equal(eventTypes.has('node_version_confirmed'), true);
    assert.equal(eventTypes.has('batch_promoted'), true);
    assert.equal(eventTypes.has('upgrade_completed'), true);

    const unknownNode = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'rollout-2',
        targetVersion: '2.0.0',
        nodes: ['n1', 'n9'],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
      },
    });
    assertProblem(unknownNode, 'E_VALIDATION_FAILED', 400);

    const missing = await http(controlPort, 'GET', '/control/upgrades/absent');
    assertProblem(missing, 'E_NOT_FOUND', 404);
    assert.equal(missing.body?.['context'] !== undefined || missing.body?.['code'] === 'E_NOT_FOUND', true);
    for (const action of ['pause', 'resume', 'rollback']) {
      assertProblem(
        await http(controlPort, 'POST', `/control/upgrades/absent/${action}`),
        'E_NOT_FOUND',
        404,
      );
    }
  } finally {
    await closeCluster(cluster.members);
  }
});

test('concurrent plans conflict and pause/resume take effect at batch boundaries', async () => {
  const ids = ['n1', 'n2', 'n3'];
  const ledger = createLedger(ids);
  const cluster = await startCluster(ids, () => portsFor(ledger));
  try {
    const leaderId = await settledLeader(cluster.members, cluster.portOf);
    const controlPort = cluster.portOf(ids.find((id) => id !== leaderId) as string);
    const followerIds = ids.filter((id) => id !== leaderId);
    ledger.gates.add(followerIds[0] as string);

    const started = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'rollout-a',
        targetVersion: '2.0.0',
        nodes: ids,
        batchStrategy: 'fixed_size',
        batchSize: 1,
        rollbackTrigger: 'on_first_failure',
      },
    });
    assert.equal(started.status, 200);
    await waitFor(() => ledger.requested.length === 1);
    assert.equal(ledger.requested[0]?.nodeId, followerIds[0]);

    const concurrent = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'rollout-b',
        targetVersion: '2.0.0',
        nodes: followerIds,
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
      },
    });
    assertProblem(concurrent, 'E_UPGRADE_IN_PROGRESS', 409);

    const paused = await http(controlPort, 'POST', '/control/upgrades/rollout-a/pause');
    assert.equal(paused.status, 200);
    assert.equal(upgradeOf(paused).phase, 'paused');

    releaseGated(ledger);
    await waitFor(async () => {
      const status = await statusOf(controlPort, 'rollout-a');
      return (
        status.phase === 'paused' &&
        status.batches[0]?.status === 'completed' &&
        status.batches[1]?.status === 'pending'
      );
    });
    const gated = await statusOf(controlPort, 'rollout-a');
    assert.equal(ledger.requested.length, 1);
    assert.equal(gated.completedBatches, 1);

    const resumed = await http(controlPort, 'POST', '/control/upgrades/rollout-a/resume');
    assert.equal(resumed.status, 200);
    const completed = await waitForPhase(controlPort, 'rollout-a', ['completed']);
    assert.equal(completed.upgradedNodes, 3);
    assert.equal(completed.batches[2]?.nodes[0]?.nodeId, leaderId);

    const second = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'rollout-c',
        targetVersion: '2.1.0',
        nodes: [leaderId],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
      },
    });
    assert.equal(second.status, 200);
    await waitForPhase(controlPort, 'rollout-c', ['completed']);
    assert.equal(ledger.versions[leaderId], '2.1.0');
  } finally {
    releaseGated(ledger);
    await closeCluster(cluster.members);
  }
});

test('single-voter plans are infeasible until allowInfeasible is set', async () => {
  const ledger = createLedger(['solo']);
  const dir = tempDir();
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
    await waitFor(async () => {
      const reply = await http(address.httpPort, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return groups[0]?.['leaderId'] === 'solo' && groups[0]?.['role'] === 'leader';
    });

    const refused = await http(address.httpPort, 'POST', '/control/upgrades', {
      body: {
        id: 'solo-1',
        targetVersion: '2.0.0',
        nodes: ['solo'],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
      },
    });
    assert.equal(refused.status, 200);
    const failed = await waitForPhase(address.httpPort, 'solo-1', ['failed']);
    assert.match(String(failed.error), /infeasible/i);
    assert.equal(failed.failedNodes, 0);
    assert.equal(ledger.requested.length, 0);
    assert.equal(ledger.versions['solo'], '1.0.0');
    assert.equal(failed.events.some((event) => event.type === 'plan_validated'), false);

    const allowed = await http(address.httpPort, 'POST', '/control/upgrades', {
      body: {
        id: 'solo-2',
        targetVersion: '2.0.0',
        nodes: ['solo'],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
        allowInfeasible: true,
      },
    });
    assert.equal(allowed.status, 200);
    const completed = await waitForPhase(address.httpPort, 'solo-2', ['completed']);
    assert.equal(completed.upgradedNodes, 1);
    assert.equal(ledger.requested.length, 1);
    assert.equal(ledger.versions['solo'], '2.0.0');
  } finally {
    await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quorum health gates on partitions by default and honours a host liveness port', async () => {
  const ids = ['n1', 'n2', 'n3'];
  const ledger = createLedger(ids);
  const cluster = await startCluster(ids, () => portsFor(ledger));
  let lonePort = 0;
  let loneDir = '';
  let loneNode: ClusterNode | null = null;
  let alive = true;
  try {
    const leaderId = await settledLeader(cluster.members, cluster.portOf);
    const coordinator = ids.find((id) => id !== leaderId) as string;
    const peers = ids.filter((id) => id !== coordinator);
    const partition = await http(cluster.portOf(coordinator), 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: peers, on: true },
    });
    assert.equal(partition.status, 200);

    const gated = await http(cluster.portOf(coordinator), 'POST', '/control/upgrades', {
      body: {
        id: 'quorum-1',
        targetVersion: '2.0.0',
        nodes: [coordinator],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
        healthCheckNames: ['quorum'],
      },
    });
    assert.equal(gated.status, 200);
    const failed = await waitForPhase(cluster.portOf(coordinator), 'quorum-1', ['failed']);
    assert.equal(failed.failedNodes, 1);
    assert.equal(failed.rolledBackNodes, 0);
    const healthEvent = failed.events.find((event) => event.type === 'batch_health_checked');
    assert.equal(healthEvent?.details['healthy'], false);
    assert.equal(failed.events.some((event) => event.type === 'batch_failed'), true);
    assert.equal(failed.events.some((event) => event.type === 'rollback_triggered'), true);

    const cleared = await http(cluster.portOf(coordinator), 'POST', '/control/cluster/partitions', {
      body: { groupId: '1', nodeIds: peers, on: false },
    });
    assert.equal(cleared.status, 200);
    const healthy = await http(cluster.portOf(coordinator), 'POST', '/control/upgrades', {
      body: {
        id: 'quorum-2',
        targetVersion: '2.1.0',
        nodes: [coordinator],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
      },
    });
    assert.equal(healthy.status, 200);
    const completed = await waitForPhase(cluster.portOf(coordinator), 'quorum-2', ['completed']);
    assert.equal(completed.upgradedNodes, 1);
    assert.equal(ledger.versions[coordinator], '2.1.0');

    const honest = ledger.rolledBack.length;

    loneDir = tempDir();
    loneNode = new ClusterNode({
      nodeId: 'lone',
      host: '127.0.0.1',
      raftPort: 0,
      httpPort: 0,
      peers: [],
      groups: 1,
      dataDir: loneDir,
      raft: FAST_RAFT,
      operationTimeoutMs: 200,
      upgrade: portsFor(ledger, {
        isAlive: () => alive,
      }),
    });
    const address = await loneNode.start();
    lonePort = address.httpPort;
    await waitFor(async () => {
      const reply = await http(lonePort, 'GET', '/control/cluster/groups');
      const groups = resultOf(reply)['groups'] as Array<Record<string, unknown>>;
      return groups[0]?.['leaderId'] === 'lone' && groups[0]?.['role'] === 'leader';
    });

    const reachable = await http(lonePort, 'POST', '/control/upgrades', {
      body: {
        id: 'lone-1',
        targetVersion: '2.0.0',
        nodes: ['lone'],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
        allowInfeasible: true,
      },
    });
    assert.equal(reachable.status, 200);
    assert.equal((await waitForPhase(lonePort, 'lone-1', ['completed'])).upgradedNodes, 1);

    alive = false;
    const unreachable = await http(lonePort, 'POST', '/control/upgrades', {
      body: {
        id: 'lone-2',
        targetVersion: '2.2.0',
        nodes: ['lone'],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
        allowInfeasible: true,
      },
    });
    assert.equal(unreachable.status, 200);
    const dead = await waitForPhase(lonePort, 'lone-2', ['failed']);
    assert.equal(dead.failedNodes, 1);
    assert.equal(ledger.rolledBack.length, honest);
  } finally {
    await loneNode?.close();
    if (loneDir.length > 0) rmSync(loneDir, { recursive: true, force: true });
    await closeCluster(cluster.members);
  }
});

test('failed version verification rolls back completed batches and manual rollback reverts a finished plan', async () => {
  const ids = ['n1', 'n2', 'n3'];
  const ledger = createLedger(ids);
  const stuck = new Set<string>();
  const portsForNode = (): ClusterUpgradePorts =>
    portsFor(ledger, {
      reportedVersion: async (nodeId) => ledger.versions[nodeId] ?? null,
      requestUpgrade: async (nodeId, version) => {
        const fromVersion = ledger.versions[nodeId];
        ledger.requested.push({ nodeId, version });
        if (!stuck.has(nodeId)) ledger.versions[nodeId] = version;
        return fromVersion === undefined ? {} : { fromVersion };
      },
      sleep: async () => undefined,
    });
  const cluster = await startCluster(ids, portsForNode);
  try {
    const leaderId = await settledLeader(cluster.members, cluster.portOf);
    const controlPort = cluster.portOf(ids.find((id) => id !== leaderId) as string);
    const followers = ids.filter((id) => id !== leaderId);

    // The first follower upgrades; the second never reports the target.
    stuck.add(followers[1] as string);
    const started = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'rollback-1',
        targetVersion: '2.0.0',
        nodes: [followers[0], followers[1]],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'on_first_failure',
        upgradeTimeoutMs: 2,
        upgradePollIntervalMs: 1,
      },
    });
    assert.equal(started.status, 200);
    const failed = await waitForPhase(controlPort, 'rollback-1', ['failed']);
    assert.equal(failed.failedNodes, 1);
    assert.equal(failed.rolledBackNodes, 1);
    assert.equal(failed.upgradedNodes, 0);
    assert.deepEqual(ledger.rolledBack, [{ nodeId: followers[0], version: '1.0.0' }]);
    assert.equal(ledger.versions[followers[0] as string], '1.0.0');
    assert.equal(ledger.versions[followers[1] as string], '1.0.0');
    const failedNode = failed.batches[1]?.nodes[0];
    assert.equal(failedNode?.status, 'failed');
    assert.match(String(failedNode?.error), /did not report version/);
    assert.equal(failed.events.some((event) => event.type === 'rollback_triggered'), true);
    assert.equal(failed.events.some((event) => event.type === 'node_rollback_completed'), true);

    // A fully successful plan can still be rolled back by id afterwards.
    stuck.clear();
    const next = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'rollback-2',
        targetVersion: '2.0.0',
        nodes: [followers[0], leaderId],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'manual_only',
      },
    });
    assert.equal(next.status, 200);
    const done = await waitForPhase(controlPort, 'rollback-2', ['completed']);
    assert.equal(done.upgradedNodes, 2);
    const manual = await http(controlPort, 'POST', '/control/upgrades/rollback-2/rollback');
    assert.equal(manual.status, 200);
    const reverted = upgradeOf(manual);
    assert.equal(reverted.rolledBackNodes, 2);
    assert.equal(reverted.upgradedNodes, 0);
    assert.equal(ledger.versions[followers[0] as string], '1.0.0');
    assert.equal(ledger.versions[leaderId], '1.0.0');
    assert.equal(
      ledger.rolledBack.filter((entry) => entry.nodeId === leaderId).at(-1)?.version,
      '1.0.0',
    );
  } finally {
    await closeCluster(cluster.members);
  }
});

test('canary, hooks and custom health checks run through the control surface', async () => {
  const ids = ['n1', 'n2', 'n3'];
  const ledger = createLedger(ids);
  const hookCalls: Array<{ name: string; planId: string; targetVersion: string }> = [];
  const checkCalls: string[] = [];
  const cluster = await startCluster(ids, () =>
    portsFor(ledger, {
      minBakeMs: 0,
      hooks: {
        preflight: (context) => {
          hookCalls.push({ name: 'preflight', planId: context.planId, targetVersion: context.targetVersion });
        },
        postflight: (context) => {
          hookCalls.push({ name: 'postflight', planId: context.planId, targetVersion: context.targetVersion });
        },
      },
      healthChecks: {
        audit: async (nodeId) => {
          checkCalls.push(nodeId);
          return { healthy: true, nodes: [], evaluatedAt: 1 };
        },
      },
    }),
  );
  try {
    const leaderId = await settledLeader(cluster.members, cluster.portOf);
    const controlPort = cluster.portOf(ids.find((id) => id !== leaderId) as string);

    const started = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'canary-1',
        name: 'Release with canary',
        targetVersion: '3.0.0',
        nodes: ids,
        batchStrategy: 'all_at_once',
        canary: { fraction: 0.4, bakeTimeMs: 0, requiredChecks: ['audit'], maxCanaryNodes: 1 },
        rollbackTrigger: 'on_canary_failure',
        preScript: 'preflight',
        postScript: 'postflight',
        healthCheckNames: ['quorum', 'audit'],
        maxDurationMs: 60_000,
      },
    });
    assert.equal(started.status, 200);
    const completed = await waitForPhase(controlPort, 'canary-1', ['completed']);
    assert.equal(completed.phase, 'completed');
    assert.equal(completed.upgradedNodes, 3);
    // One voter of tolerance keeps every non-canary batch to a single node.
    assert.equal(completed.totalBatches, 3);
    assert.equal(completed.batches[0]?.isCanary, true);
    assert.equal(completed.batches[0]?.nodes.length, 1);
    assert.equal(completed.batches[1]?.isCanary, false);
    assert.equal(completed.batches[1]?.nodes.length, 1);
    assert.equal(completed.batches[2]?.isCanary, false);
    assert.equal(completed.batches[2]?.nodes.length, 1);
    assert.deepEqual(hookCalls, [
      { name: 'preflight', planId: 'canary-1', targetVersion: '3.0.0' },
      { name: 'postflight', planId: 'canary-1', targetVersion: '3.0.0' },
    ]);
    assert.equal(checkCalls.length, 3);
    assert.equal(completed.events.some((event) => event.type === 'canary_promoted'), true);
    assert.equal(completed.events.some((event) => event.type === 'hook_started'), true);
    assert.equal(completed.events.some((event) => event.type === 'hook_completed'), true);

    const tooShort = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'canary-2',
        targetVersion: '3.0.0',
        nodes: ids,
        batchStrategy: 'all_at_once',
        canary: { fraction: 0.4, bakeTimeMs: 0, requiredChecks: [] },
        rollbackTrigger: 'on_canary_failure',
        healthCheckNames: ['quorum'],
      },
    });
    assert.equal(tooShort.status, 200);
    await waitForPhase(controlPort, 'canary-2', ['completed']);
    const emptyCanary = await http(controlPort, 'POST', '/control/upgrades', {
      body: {
        id: 'canary-3',
        targetVersion: '3.0.0',
        nodes: ids,
        batchStrategy: 'all_at_once',
        rollbackTrigger: 'on_canary_failure',
        healthCheckNames: ['quorum'],
        preScript: 'missing',
      },
    });
    assertProblem(emptyCanary, 'E_VALIDATION_FAILED', 400);
  } finally {
    await closeCluster(cluster.members);
  }
});

test('surface validates nodes against the live membership snapshot', () => {
  const surface = new ClusterUpgradeSurface({
    ports: { reportedVersion: async () => '1.0.0' },
    members: () => [{ id: 'n1', role: 'leader', zone: 'z' }],
    isAlive: () => true,
  });
  assert.throws(
    () =>
      surface.start({
        id: 'surface-1',
        targetVersion: '2.0.0',
        nodes: ['n2'],
        batchStrategy: 'one_by_one',
        rollbackTrigger: 'manual_only',
      }),
    (error: unknown) => errorCodeOf(error) === 'E_VALIDATION_FAILED',
  );
});
