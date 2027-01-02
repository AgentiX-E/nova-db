import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DVS_DATA_PLANE_SNAPSHOT_SCHEMA,
  MAX_DVS_DECISIONS,
  MAX_DVS_USAGE_CONNECTORS,
  NovaError,
  createConnectorDataPlane,
  createConnectorRegistry,
  parseDvsDataPlaneSnapshot,
} from '../src/index.ts';
import type {
  ConnectorRegistry,
  DvsConnectorDriver,
  DvsDataPlaneSnapshot,
  DvsDriverContext,
  DvsSnapshot,
} from '../src/index.ts';

function snapshotOf(table: string): DvsSnapshot {
  return {
    table,
    columns: [{ name: 'id', type: 'bigint' }],
    rows: [[1]],
    watermark: { groupId: 'g', lsn: 1 },
    replayDigest: '0'.repeat(64),
  };
}

function registryWith(ids: readonly { id: string; kind: string }[]): ConnectorRegistry {
  const registry = createConnectorRegistry();
  for (const entry of ids) {
    registry.register({ id: entry.id, kind: entry.kind, location: `${entry.kind}://host` });
  }
  return registry;
}

function errorCodeOf(error: unknown): string {
  assert.ok(error instanceof NovaError);
  return error.code;
}

test('data plane records deterministic decisions, usage and normalizes driver failures', async () => {
  let seenContext: DvsDriverContext | null = null;
  let pulledTable = '';
  const full: DvsConnectorDriver = {
    kind: 'postgres',
    async pull(_registration, table, context) {
      seenContext = context;
      pulledTable = table;
      return snapshotOf(table);
    },
    async push(_registration, items) {
      return { applied: items.length };
    },
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const novadb: DvsConnectorDriver = {
    kind: 'novadb',
    async pull(_registration, table) {
      return snapshotOf(table);
    },
    async push(_registration, items) {
      return { applied: items.length };
    },
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const healthOnly: DvsConnectorDriver = {
    kind: 'mysql',
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const failing: DvsConnectorDriver = {
    kind: 'duckdb',
    async pull() {
      throw new NovaError('E_PEER_REFUSED', 'peer said no');
    },
    async push() {
      throw new Error('boom');
    },
    async health() {
      throw new Error('health exploded');
    },
  };
  const drivers = new Map<string, DvsConnectorDriver>([
    ['novadb', novadb],
    ['postgres', full],
    ['mysql', healthOnly],
    ['duckdb', failing],
  ]);
  const registry = registryWith([
    { id: 'z-nova', kind: 'novadb' },
    { id: 'b-pg', kind: 'postgres' },
    { id: 'c-mysql', kind: 'mysql' },
    { id: 'd-duck', kind: 'duckdb' },
    { id: 'f-acme', kind: 'x-acme' },
  ]);
  const plane = createConnectorDataPlane({ registry, drivers });

  const first = await plane.pull('z-nova', 'orders');
  assert.match(first.decision.decisionId, /^dec-[0-9a-f]{16}$/);
  assert.deepEqual(first.decision, {
    decisionId: first.decision.decisionId,
    operation: 'pull',
    connectorId: 'z-nova',
    kind: 'novadb',
    table: 'orders',
    priority: 100,
  });
  assert.equal(first.snapshot.table, 'orders');
  assert.equal(plane.decision(first.decision.decisionId), first.decision);
  const repeated = await plane.pull('z-nova', 'orders');
  assert.equal(repeated.decision.decisionId, first.decision.decisionId);
  assert.equal(plane.decisions().length, 1);

  const second = await plane.pull('b-pg', 'customers');
  assert.equal(pulledTable, 'customers');
  assert.notEqual(second.decision.decisionId, first.decision.decisionId);
  assert.equal(plane.decisions()[0]!.connectorId, 'b-pg');
  assert.equal(plane.decisions()[1]!.connectorId, 'z-nova');
  assert.deepEqual(plane.usage(), [
    { connectorId: 'b-pg', pull: 1, refusals: 0, lastDecisionId: second.decision.decisionId },
    { connectorId: 'z-nova', pull: 2, refusals: 0, lastDecisionId: first.decision.decisionId },
  ]);
  assert.ok(seenContext !== null);
  assert.equal((seenContext as DvsDriverContext).requestTimeoutMs, 5000);
  assert.equal((seenContext as DvsDriverContext).tokenSource, null);

  await assert.rejects(async () => plane.pull('c-mysql', 't'), (error: unknown) => {
    assert.equal(errorCodeOf(error), 'E_CAPABILITY_UNSUPPORTED');
    assert.equal((error as NovaError).status, 409);
    assert.deepEqual((error as NovaError).context, {
      id: 'c-mysql',
      kind: 'mysql',
      operation: 'pull',
    });
    return true;
  });
  await assert.rejects(
    async () => plane.pull('f-acme', 't'),
    (error: unknown) => errorCodeOf(error) === 'E_CAPABILITY_UNSUPPORTED',
  );
  await assert.rejects(
    async () => plane.pull('missing', 't'),
    (error: unknown) => errorCodeOf(error) === 'E_CONNECTOR_UNKNOWN' && (error as NovaError).status === 404,
  );
  await assert.rejects(
    async () => plane.push('missing', [1]),
    (error: unknown) => errorCodeOf(error) === 'E_CONNECTOR_UNKNOWN',
  );
  await assert.rejects(
    async () => plane.health('missing'),
    (error: unknown) => errorCodeOf(error) === 'E_CONNECTOR_UNKNOWN',
  );
  await assert.rejects(async () => plane.push('z-nova', [1]), (error: unknown) => {
    assert.equal(errorCodeOf(error), 'E_CAPABILITY_UNSUPPORTED');
    assert.deepEqual((error as NovaError).context, { id: 'z-nova', kind: 'novadb', operation: 'push' });
    return true;
  });
  await assert.rejects(
    async () => plane.push('c-mysql', [1]),
    (error: unknown) => errorCodeOf(error) === 'E_CAPABILITY_UNSUPPORTED',
  );
  assert.deepEqual(await plane.push('b-pg', [1, 2]), { applied: 2 });

  await assert.rejects(
    async () => plane.pull('d-duck', 't'),
    (error: unknown) => errorCodeOf(error) === 'E_PEER_REFUSED' && (error as NovaError).detail === 'peer said no',
  );
  await assert.rejects(
    async () => plane.push('d-duck', [1]),
    (error: unknown) =>
      errorCodeOf(error) === 'E_CONNECTOR_UNREACHABLE' &&
      (error as NovaError).status === 502 &&
      (error as NovaError).detail === 'connector driver failed: Error: boom',
  );
  assert.deepEqual(await plane.health('z-nova'), {
    id: 'z-nova',
    kind: 'novadb',
    health: { state: 'up', ok: true },
  });
  assert.deepEqual(await plane.health('f-acme'), {
    id: 'f-acme',
    kind: 'x-acme',
    health: { state: 'down', ok: false, reason: 'no driver is registered for kind x-acme' },
  });
  assert.deepEqual(await plane.health('d-duck'), {
    id: 'd-duck',
    kind: 'duckdb',
    health: { state: 'down', ok: false, reason: 'Error: health exploded' },
  });
  await assert.rejects(
    async () => plane.decision('dec-missing'),
    (error: unknown) =>
      errorCodeOf(error) === 'E_DECISION_UNKNOWN' && (error as NovaError).status === 404,
  );
  assert.deepEqual(plane.usage(), [
    { connectorId: 'b-pg', pull: 1, refusals: 0, lastDecisionId: second.decision.decisionId },
    { connectorId: 'c-mysql', pull: 0, refusals: 2, lastDecisionId: null },
    { connectorId: 'd-duck', pull: 1, refusals: 0, lastDecisionId: plane.decisions()[0]!.decisionId },
    { connectorId: 'f-acme', pull: 0, refusals: 1, lastDecisionId: null },
    { connectorId: 'z-nova', pull: 2, refusals: 1, lastDecisionId: first.decision.decisionId },
  ]);
  assert.equal(plane.decisions().length, 3);
  assert.ok(plane.decisions().some((entry) => entry.connectorId === 'd-duck'));
});

test('data plane applies token source and timeout options and bounds decision history', async () => {
  let seenContext: DvsDriverContext | null = null;
  const driver: DvsConnectorDriver = {
    kind: 'postgres',
    async pull(_registration, table, context) {
      seenContext = context;
      return snapshotOf(table);
    },
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const tokenSource = { getAccessToken: () => 'token-1' };
  const registry = registryWith([{ id: 'pg', kind: 'postgres' }]);
  const plane = createConnectorDataPlane({
    registry,
    drivers: new Map([['postgres', driver]]),
    tokenSource,
    requestTimeoutMs: 1234,
  });
  await plane.pull('pg', 'first');
  assert.ok(seenContext !== null);
  assert.equal((seenContext as DvsDriverContext).requestTimeoutMs, 1234);
  assert.equal((seenContext as DvsDriverContext).tokenSource, tokenSource);

  assert.equal(MAX_DVS_DECISIONS, 500);
  let firstId = '';
  for (let index = 0; index <= MAX_DVS_DECISIONS; index += 1) {
    const result = await plane.pull('pg', `table_${index}`);
    if (index === 0) firstId = result.decision.decisionId;
  }
  assert.equal(plane.decisions().length, MAX_DVS_DECISIONS);
  assert.throws(
    () => plane.decision(firstId),
    (error: unknown) => errorCodeOf(error) === 'E_DECISION_UNKNOWN',
  );
  assert.equal(plane.decision(plane.decisions()[0]!.decisionId).table, `table_${MAX_DVS_DECISIONS}`);
  assert.equal(plane.usage()[0]!.pull, MAX_DVS_DECISIONS + 2);
});

test('data plane snapshots usage and decisions and restores them across restarts', async () => {
  const driver: DvsConnectorDriver = {
    kind: 'postgres',
    async pull(_registration, table) {
      return snapshotOf(table);
    },
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const registry = registryWith([
    { id: 'pg', kind: 'postgres' },
    { id: 'nova', kind: 'novadb' },
  ]);
  const drivers = new Map([['postgres', driver]]);
  const saves: DvsDataPlaneSnapshot[] = [];
  let stored: unknown = null;
  const persist = {
    load: () => stored,
    save: (snapshot: DvsDataPlaneSnapshot) => {
      saves.push(snapshot);
      stored = snapshot;
    },
  };
  const first = createConnectorDataPlane({
    registry,
    drivers,
    snapshot: persist.load(),
    onChange: persist.save,
  });
  assert.equal(first.snapshot().usage.length, 0);
  assert.equal(first.snapshot().decisions.length, 0);

  const pulled = await first.pull('pg', 'orders');
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.schema, DVS_DATA_PLANE_SNAPSHOT_SCHEMA);
  assert.deepEqual(saves[0]!.usage, [
    { connectorId: 'pg', pull: 1, refusals: 0, lastDecisionId: pulled.decision.decisionId },
  ]);
  assert.deepEqual(saves[0]!.decisions, [pulled.decision]);
  await assert.rejects(
    async () => first.push('pg', [1]),
    (error: unknown) => errorCodeOf(error) === 'E_CAPABILITY_UNSUPPORTED',
  );
  assert.equal(saves.length, 2);
  assert.equal(saves[1]!.usage.length, 1);
  assert.equal(saves[1]!.usage[0]!.refusals, 1);

  const second = createConnectorDataPlane({
    registry,
    drivers,
    snapshot: persist.load(),
    onChange: persist.save,
  });
  assert.deepEqual(second.usage(), first.usage());
  assert.deepEqual(second.decisions(), first.decisions());
  assert.deepEqual(second.snapshot(), first.snapshot());
  assert.deepEqual(second.decision(pulled.decision.decisionId), pulled.decision);
  const repeat = await second.pull('pg', 'orders');
  assert.equal(repeat.decision.decisionId, pulled.decision.decisionId);
  assert.equal(second.decisions().length, 1);
  assert.equal(second.usage()[0]!.pull, 2);
  assert.equal(saves.length, 3);
  assert.equal(saves[2]!.usage[0]!.pull, 2);

  const fresh = createConnectorDataPlane({ registry, drivers });
  assert.equal(fresh.snapshot().usage.length, 0);
  assert.equal(fresh.snapshot().decisions.length, 0);
});

test('data plane snapshot parser restores valid entries and rejects malformed ones', () => {
  const validDecision = {
    decisionId: 'dec-00000000000000aa',
    operation: 'pull',
    connectorId: 'pg',
    kind: 'postgres',
    table: 'orders',
    priority: 100,
  };
  assert.deepEqual(parseDvsDataPlaneSnapshot(null), { usage: [], decisions: [] });
  assert.deepEqual(parseDvsDataPlaneSnapshot([]), { usage: [], decisions: [] });
  assert.deepEqual(parseDvsDataPlaneSnapshot({ schema: 2 }), { usage: [], decisions: [] });
  assert.deepEqual(parseDvsDataPlaneSnapshot({ schema: 1 }), { usage: [], decisions: [] });

  const restored = parseDvsDataPlaneSnapshot({
    schema: 1,
    usage: [
      { connectorId: 'z', pull: 2, refusals: 1, lastDecisionId: 'dec-00000000000000aa' },
      { connectorId: 'a', pull: 0, refusals: 0, lastDecisionId: null },
      { connectorId: 'a', pull: 9, refusals: 9, lastDecisionId: null },
      null,
      [],
      { connectorId: '', pull: 1, refusals: 0, lastDecisionId: null },
      { connectorId: 'bad-pull', pull: -1, refusals: 0, lastDecisionId: null },
      { connectorId: 'bad-pull-float', pull: 1.5, refusals: 0, lastDecisionId: null },
      { connectorId: 'bad-refusals', pull: 1, refusals: -2, lastDecisionId: null },
      { connectorId: 'bad-last-num', pull: 1, refusals: 0, lastDecisionId: 7 },
      { connectorId: 'bad-last-pattern', pull: 1, refusals: 0, lastDecisionId: 'dec-nope' },
    ],
    decisions: [
      validDecision,
      validDecision,
      null,
      [],
      { ...validDecision, decisionId: 'dec-nope' },
      { ...validDecision, decisionId: 'dec-00000000000000ff', operation: 'push' },
      { ...validDecision, decisionId: 'dec-00000000000000fe', connectorId: '' },
      { ...validDecision, decisionId: 'dec-00000000000000fd', kind: '' },
      { ...validDecision, decisionId: 'dec-00000000000000fc', table: 'bad;table' },
      { ...validDecision, decisionId: 'dec-00000000000000fb', priority: -1 },
      { ...validDecision, decisionId: 'dec-00000000000000fa', priority: 1001 },
      { ...validDecision, decisionId: 'dec-00000000000000f9', priority: 1.5 },
      { ...validDecision, decisionId: 'dec-00000000000000f8', table: 'events' },
    ],
    extra: 'ignored',
  });
  assert.deepEqual(restored.usage, [
    { connectorId: 'a', pull: 0, refusals: 0, lastDecisionId: null },
    { connectorId: 'z', pull: 2, refusals: 1, lastDecisionId: 'dec-00000000000000aa' },
  ]);
  assert.deepEqual(restored.decisions, [
    validDecision,
    { ...validDecision, decisionId: 'dec-00000000000000f8', table: 'events' },
  ]);

  const manyUsage = Array.from({ length: MAX_DVS_USAGE_CONNECTORS + 5 }, (_value, index) => ({
    connectorId: `c-${String(index).padStart(3, '0')}`,
    pull: index,
    refusals: 0,
    lastDecisionId: null,
  }));
  const manyDecisions = Array.from({ length: MAX_DVS_DECISIONS + 5 }, (_value, index) => ({
    ...validDecision,
    decisionId: `dec-${index.toString(16).padStart(16, '0')}`,
  }));
  const bounded = parseDvsDataPlaneSnapshot({
    schema: 1,
    usage: manyUsage,
    decisions: manyDecisions,
  });
  assert.equal(bounded.usage.length, MAX_DVS_USAGE_CONNECTORS);
  assert.equal(bounded.usage[MAX_DVS_USAGE_CONNECTORS - 1]!.connectorId, 'c-255');
  assert.equal(bounded.decisions.length, MAX_DVS_DECISIONS);
  assert.equal(bounded.decisions[MAX_DVS_DECISIONS - 1]!.decisionId, 'dec-00000000000001f3');

  const nonArrays = parseDvsDataPlaneSnapshot({ schema: 1, usage: 'nope', decisions: 7 });
  assert.deepEqual(nonArrays, { usage: [], decisions: [] });
});
