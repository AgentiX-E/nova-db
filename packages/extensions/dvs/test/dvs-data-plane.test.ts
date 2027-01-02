import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DVS_DECISIONS,
  NovaError,
  createConnectorDataPlane,
  createConnectorRegistry,
} from '../src/index.ts';
import type {
  ConnectorRegistry,
  DvsConnectorDriver,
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
