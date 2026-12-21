import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Engine,
  decodeReplicaSnapshot,
  type EngineLimits,
  type EngineReplicaSnapshot,
} from '../src/index.ts';
import { readWalFile } from '../src/store/wal.ts';

const LIMITS: EngineLimits = {
  maxItemBytes: 512,
  maxBatchItems: 10,
  defaultPageSize: 10,
  maxPageSize: 100,
};

const QUOTA = { concurrency: 4, rows: 100, bytes: 10_000 };

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-replica-'));
}

function populate(engine: Engine): void {
  engine.createTable({ tableName: 'orders', key: { partitionKey: 'pk', sortKey: 'sk' } });
  engine.createTableJob({ tableName: 'events', key: { partitionKey: 'pk' } }, 'default');
  engine.putItem(
    'orders',
    { partitionKey: 'a', sortKey: '1' },
    { amount: 5, tags: ['x'] },
    { idem: { scope: 'test', key: 'put-1', digest: 'dig-1' } },
  );
  engine.patchItem('orders', { partitionKey: 'a', sortKey: '1' }, { amount: 6 });
  engine.batchWrite('orders', {
    mutations: [
      { op: 'PUT', key: { partitionKey: 'a', sortKey: '2' }, value: { amount: 7 } },
      { op: 'DELETE', key: { partitionKey: 'a', sortKey: '1' } },
    ],
  });
  engine.createView({ name: 'orders_sql', lang: 'sql', columns: { id: 'INT64' } });
  engine.createTenant({ tenantId: 'acme', displayName: 'Acme', quota: QUOTA }, 'root@platform');
  engine.bindTenantAdmin('acme', 'admin@acme', 'root@platform');
  engine.putRole('acme', 'reader', { operations: ['novadb.table:read'] }, 'root@platform');
  engine.putBinding('acme', 'alice@acme', 'reader', { effect: 'ALLOW' }, 'root@platform');
  engine.putQuota('acme', 'table.orders', { limits: { concurrency: 2, rows: 50, bytes: 5_000 } }, 'root@platform');
  engine.createSupportGrant(
    'acme',
    { operations: ['novadb.table:read'], ttlSeconds: 60, reason: 'support', approverId: 'admin@acme' },
    'root@platform',
  );
  engine.createJob(
    {
      kind: 'ONTOLOGY_LOAD',
      ruleSetId: 'rules',
      encodingTag: 'nt',
      content: '<http://example.org/a> <http://example.org/b> <http://example.org/c> .',
    },
    'default',
  );
}

test('replica engine rebuilding from the shared record stream matches the single-node engine', () => {
  const dir = makeDir();
  const local = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    populate(local);
    const records = readWalFile(join(dir, 'wal.log'));
    assert.ok(records.length > 5);
    const replica = Engine.openReplica({ limits: LIMITS, epoch: local.epoch });
    assert.equal(replica.walBytes, 0);
    for (const record of records) {
      const outcome = replica.applyCommitted(record);
      assert.equal(outcome.duplicate, false);
    }
    assert.equal(replica.lsn, local.lsn);
    assert.deepEqual(replica.exportReplicaSnapshot(), local.exportReplicaSnapshot());
    assert.deepEqual(
      replica.getItem('orders', { partitionKey: 'a', sortKey: '2' })?.value,
      { amount: 7 },
    );
    replica.close();
  } finally {
    local.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('staging planner captures one record per write and never writes a WAL', () => {
  const staging = Engine.openStaging({ limits: LIMITS });
  assert.equal(staging.walBytes, 0);
  const created = staging.createTable({ tableName: 't', key: { partitionKey: 'pk' } });
  const first = staging.takeStagedRecords();
  assert.equal(first.length, 1);
  assert.equal(first[0]!.lsn, created.applied);
  assert.equal(staging.takeStagedRecords().length, 0);
  const absent = staging.deleteItem('t', { partitionKey: 'missing' });
  assert.equal(absent.result.deleted, false);
  assert.equal(staging.takeStagedRecords().length, 0);
  const idem = { scope: 's', key: 'k', digest: 'd' };
  staging.putItem('t', { partitionKey: 'a' }, { v: 1 }, { idem });
  assert.equal(staging.takeStagedRecords().length, 1);
  const duplicate = staging.putItem('t', { partitionKey: 'a' }, { v: 1 }, { idem });
  assert.equal(duplicate.duplicate, true);
  assert.equal(staging.takeStagedRecords().length, 0);
  staging.close();
});

test('replica engines reject local commits and validate committed records', () => {
  const replica = Engine.openReplica({ limits: LIMITS });
  assert.equal(replica.epoch, 'replicated');
  assert.equal(replica.dataDir, '');
  assert.equal(replica.walBytes, 0);
  assert.throws(
    () => replica.createTable({ tableName: 't', key: { partitionKey: 'pk' } }),
    (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === 'E_INTERNAL',
  );
  assert.throws(() => replica.takeStagedRecords(), /not a staging planner/);
  const planner = Engine.openStaging({ limits: LIMITS });
  planner.createTable({ tableName: 't', key: { partitionKey: 'pk' } });
  const record = planner.takeStagedRecords()[0]!;
  assert.throws(() => replica.applyCommitted({ ...record, epoch: 'other' }), /replica record epoch/);
  assert.throws(() => replica.applyCommitted({ ...record, lsn: 2 }), /not contiguous/);
  const first = replica.applyCommitted(record);
  assert.deepEqual(first, { duplicate: false, applied: 1, result: null });
  assert.throws(() => replica.applyCommitted({ ...record, lsn: 3 }), /not contiguous/);
  planner.putItem(
    't',
    { partitionKey: 'k' },
    { v: 1 },
    { idem: { scope: 's', key: 'idem-1', digest: 'd1' } },
  );
  const idemRecord = planner.takeStagedRecords()[0]!;
  const applied = replica.applyCommitted(idemRecord);
  assert.equal(applied.duplicate, false);
  assert.equal(applied.applied, 2);
  assert.deepEqual(applied.result, idemRecord.idempotency!.result);
  const replay = replica.applyCommitted({
    ...idemRecord,
    lsn: 3,
    mutations: [],
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.applied, 2);
  assert.deepEqual(replay.result, applied.result);
  const snapshot = replica.exportReplicaSnapshot();
  assert.equal(snapshot.tables.length, 1);
  assert.equal(snapshot.usage.length, 1);
  assert.equal(snapshot.lsn, 3);
  assert.throws(
    () =>
      replica.applyCommitted({
        ...idemRecord,
        lsn: 4,
        idempotency: { ...idemRecord.idempotency!, digest: 'd2' },
      }),
    /conflicts with its recorded entry/,
  );
  replica.close();
  planner.close();
});

test('replica snapshot round-trips every collection and keeps applying records', () => {
  const dir = makeDir();
  const local = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    populate(local);
    const snapshot = local.exportReplicaSnapshot();
    assert.equal(snapshot.tables.length, 2);
    assert.equal(snapshot.views.length, 1);
    assert.equal(snapshot.tenants.length, 1);
    assert.equal(snapshot.grants.length, 1);
    assert.equal(snapshot.ontologies.length, 1);
    assert.ok(snapshot.idempotency.length >= 1);
    assert.ok(snapshot.manifests.length >= 1);
    assert.ok(snapshot.audit.length >= 1);
    const encoded = JSON.parse(JSON.stringify(snapshot)) as unknown;
    assert.deepEqual(decodeReplicaSnapshot(encoded), snapshot);
    const replica = Engine.openReplica({ limits: LIMITS, epoch: local.epoch });
    replica.restoreReplicaSnapshot(encoded);
    assert.deepEqual(replica.exportReplicaSnapshot(), snapshot);
    assert.deepEqual(
      replica.getItem('orders', { partitionKey: 'a', sortKey: '2' })?.value,
      { amount: 7 },
    );
    assert.throws(() => replica.getTable('missing'), /does not exist/);
    local.putItem('orders', { partitionKey: 'b', sortKey: '1' }, { amount: 9 });
    const next = readWalFile(join(dir, 'wal.log')).at(-1)!;
    const outcome = replica.applyCommitted(next);
    assert.equal(outcome.duplicate, false);
    assert.deepEqual(replica.exportReplicaSnapshot(), local.exportReplicaSnapshot());
    const planner = Engine.openStaging({ limits: LIMITS, epoch: local.epoch });
    planner.restoreReplicaSnapshot(snapshot);
    planner.createTable({ tableName: 'tmp', key: { partitionKey: 'pk' } });
    assert.equal(planner.takeStagedRecords().length, 1);
    planner.restoreReplicaSnapshot(snapshot);
    assert.equal(planner.takeStagedRecords().length, 0);
    replica.close();
    planner.close();
  } finally {
    local.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decodeReplicaSnapshot rejects malformed snapshots for every field family', () => {
  const dir = makeDir();
  const local = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    populate(local);
    const valid: EngineReplicaSnapshot = local.exportReplicaSnapshot();
    const reject = (mutate: (copy: Record<string, any>) => void, pattern: RegExp): void => {
      const copy = JSON.parse(JSON.stringify(valid)) as Record<string, any>;
      mutate(copy);
      assert.throws(() => decodeReplicaSnapshot(copy), pattern);
    };
    assert.throws(() => decodeReplicaSnapshot(null), /must be an object/);
    assert.throws(() => decodeReplicaSnapshot([]), /must be an object/);
    reject((copy) => {
      copy.formatVersion = 2;
    }, /formatVersion must be 1/);
    reject((copy) => {
      copy.tables = {};
    }, /tables must be an array/);
    reject((copy) => {
      copy.tables[0] = 'bad';
    }, /tables\[0\] must be an object/);
    reject((copy) => {
      copy.tables[0].tenant = '';
    }, /tables\[0\]\.tenant must be a non-empty string/);
    reject((copy) => {
      copy.tables[0].tenant = 5;
    }, /tables\[0\]\.tenant must be a non-empty string/);
    reject((copy) => {
      copy.tables[0].entries = null;
    }, /tables\[0\]\.entries must be an array/);
    reject((copy) => {
      copy.tables[0].entries[0] = 1;
    }, /entries\[0\] must be an object/);
    reject((copy) => {
      copy.tables[0].entries[0].id = '';
    }, /entries\[0\]\.id must be a non-empty string/);
    reject((copy) => {
      copy.tables[0].entries[0].item = 7;
    }, /entries\[0\]\.item must be an object/);
    reject((copy) => {
      copy.tables[0].entries[0].item = null;
      copy.tables[0].entries[0].version = -1;
    }, /version must be a non-negative integer/);
    reject((copy) => {
      copy.tables[0].entries[0].version = 1.5;
    }, /version must be a non-negative integer/);
    reject((copy) => {
      copy.tables[0].entries[0].version = '2';
    }, /version must be a non-negative integer/);
    reject((copy) => {
      copy.tables[0].entries[0].lsn = -1;
    }, /lsn must be a non-negative integer/);
    reject((copy) => {
      copy.views[0].tenant = 5;
    }, /views\[0\]\.tenant must be a non-empty string/);
    reject((copy) => {
      copy.views[0].view = null;
    }, /views\[0\]\.view must be an object/);
    reject((copy) => {
      copy.jobs[0] = 0;
    }, /jobs\[0\] must be an object/);
    reject((copy) => {
      copy.tenants[0].record = null;
    }, /tenants\[0\]\.record must be an object/);
    reject((copy) => {
      copy.tenants[0].admins = [1];
    }, /admins\[0\] must be a non-empty string/);
    reject((copy) => {
      copy.tenants[0].roles[0] = null;
    }, /roles\[0\] must be an object/);
    reject((copy) => {
      copy.tenants[0].bindings[0] = null;
    }, /bindings\[0\] must be an object/);
    reject((copy) => {
      copy.tenants[0].quotas[0] = null;
    }, /quotas\[0\] must be an object/);
    reject((copy) => {
      copy.grants[0] = 'bad';
    }, /grants\[0\] must be an object/);
    reject((copy) => {
      copy.audit[0].writer = '';
    }, /audit\[0\]\.writer must be a non-empty string/);
    reject((copy) => {
      copy.audit[0].entries[0] = null;
    }, /entries\[0\] must be an object/);
    reject((copy) => {
      copy.manifests[0].manifest = 1;
    }, /manifests\[0\]\.manifest must be an object/);
    reject((copy) => {
      copy.ontologies[0].record = 1;
    }, /ontologies\[0\]\.record must be an object/);
    reject((copy) => {
      copy.usage[0].rows = -1;
    }, /usage\[0\]\.rows must be a non-negative integer/);
    reject((copy) => {
      copy.idempotency[0].digest = '';
    }, /idempotency\[0\]\.digest must be a non-empty string/);
    reject((copy) => {
      copy.idempotency[0].applied = -1;
    }, /idempotency\[0\]\.applied must be a non-negative integer/);
    reject((copy) => {
      copy.lsn = -1;
    }, /lsn must be a non-negative integer/);
    reject((copy) => {
      copy.governanceEpoch = -1;
    }, /governanceEpoch must be a non-negative integer/);
  } finally {
    local.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
