import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Engine,
  TABLE_CHANGE_LOG_LIMIT,
  type EngineLimits,
} from '../src/store/engine.ts';

const LIMITS: EngineLimits = {
  maxItemBytes: 4096,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 1000,
};

function tableInput(name: string) {
  return {
    tableName: name,
    key: { partitionKey: 'id' },
    indexes: [],
    analyticsPolicy: {},
  };
}

test('engine table changes report inserts and invalidations between revisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-engine-changes-'));
  const engine = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    engine.createTable(tableInput('t'));
    engine.putItem('t', { partitionKey: 'a' }, { n: 1 });
    engine.putItem('t', { partitionKey: 'b' }, { n: 2 });
    assert.equal(engine.tableRevision('t'), 3);
    assert.deepEqual(engine.tableChangesSince('t'), [
      { revision: 1, kind: 'invalidate' },
      { revision: 2, kind: 'insert', key: { partitionKey: 'a' }, value: { n: 1 } },
      { revision: 3, kind: 'insert', key: { partitionKey: 'b' }, value: { n: 2 } },
    ]);
    assert.deepEqual(engine.tableChangesSince('t', 'default', 1), [
      { revision: 2, kind: 'insert', key: { partitionKey: 'a' }, value: { n: 1 } },
      { revision: 3, kind: 'insert', key: { partitionKey: 'b' }, value: { n: 2 } },
    ]);
    assert.deepEqual(engine.tableChangesSince('t', 'default', 3), []);
    assert.equal(engine.tableChangesSince('t', 'default', 4), null);
    assert.equal(engine.tableChangesSince('t', 'default', -1), null);

    engine.putItem('t', { partitionKey: 'a' }, { n: 9 });
    engine.deleteItem('t', { partitionKey: 'b' });
    assert.deepEqual(engine.tableChangesSince('t', 'default', 3), [
      { revision: 4, kind: 'invalidate' },
      { revision: 5, kind: 'invalidate' },
    ]);
    engine.updateTable('t', { analyticsPolicy: { sql: 'select_t' } }, 'default');
    assert.deepEqual(engine.tableChangesSince('t', 'default', 5), [
      { revision: 6, kind: 'invalidate' },
    ]);
    assert.throws(() => engine.tableChangesSince('missing'), /does not exist/);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('engine table change log is bounded and rebuilt by WAL replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-engine-changes-'));
  let engine = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
  try {
    engine.createTable(tableInput('t'));
    const total = TABLE_CHANGE_LOG_LIMIT + 1000;
    for (let start = 0; start < total; start += 1000) {
      const end = Math.min(total, start + 1000);
      const mutations = [];
      for (let index = start; index < end; index += 1) {
        mutations.push({ op: 'PUT' as const, key: { partitionKey: `k${index}` }, value: { i: index } });
      }
      engine.batchWrite('t', { mutations, conditions: [] });
    }
    const current = engine.tableRevision('t');
    assert.equal(current, total + 1);
    assert.equal(engine.tableChangesSince('t', 'default', current - TABLE_CHANGE_LOG_LIMIT - 1), null);
    const retained = engine.tableChangesSince('t', 'default', current - TABLE_CHANGE_LOG_LIMIT);
    assert.equal(retained?.length, TABLE_CHANGE_LOG_LIMIT);
    assert.equal(retained?.[0]?.revision, current - TABLE_CHANGE_LOG_LIMIT + 1);
    assert.equal(retained?.[0]?.kind, 'insert');
    engine.close();

    engine = Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
    assert.deepEqual(engine.tableChangesSince('t', 'default', current), []);
    const last = engine.tableChangesSince('t', 'default', current - 1);
    assert.equal(last?.length, 1);
    assert.deepEqual(last?.[0], {
      revision: current,
      kind: 'insert',
      key: { partitionKey: `k${total - 1}` },
      value: { i: total - 1 },
    });
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
