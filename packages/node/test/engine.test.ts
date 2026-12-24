import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, type CreateTableInput, type EngineLimits } from '../src/store/engine.ts';
import type { ItemKey, JsonValue } from '@agentix-e/novadb-specs';

const LIMITS: EngineLimits = {
  maxItemBytes: 200,
  maxBatchItems: 5,
  defaultPageSize: 2,
  maxPageSize: 4,
};

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-engine-'));
}

function open(dir: string, limits: Partial<EngineLimits> = {}): Engine {
  return Engine.open({ dataDir: dir, fsync: false, limits: { ...LIMITS, ...limits } });
}

function tableInput(name = 'orders'): CreateTableInput {
  return {
    tableName: name,
    key: { partitionKey: 'pk', sortKey: 'sk' },
    indexes: ['byStatus'],
    analyticsPolicy: { sql: 'orders_sql' },
  };
}

function withEngine(fn: (engine: Engine, dir: string) => void): void {
  const dir = makeDir();
  const engine = open(dir);
  try {
    fn(engine, dir);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('engine opens, persists epoch and replays committed WAL', () => {
  const dir = makeDir();
  try {
    const engine = open(dir);
    assert.equal(engine.lsn, 0);
    assert.equal(engine.dataDir, dir);
    assert.ok(engine.epoch.length > 0);
    assert.equal(existsSync(join(dir, 'meta.json')), true);
    assert.equal(existsSync(join(dir, 'wal.log')), true);
    const created = engine.createTable(tableInput());
    assert.equal(created.applied, 1);
    assert.equal(created.duplicate, false);
    assert.equal(created.result.table.createdAtLsn, 1);
    engine.putItem('orders', { partitionKey: 'a', sortKey: '1' }, { amount: 5 });
    engine.putItem('orders', { partitionKey: 'a', sortKey: '2' }, { amount: 7 });
    engine.deleteItem('orders', { partitionKey: 'a', sortKey: '1' });
    const epoch = engine.epoch;
    engine.close();

    const reopened = open(dir);
    assert.equal(reopened.epoch, epoch);
    assert.equal(reopened.lsn, 4);
    assert.deepEqual(reopened.getItem('orders', { partitionKey: 'a', sortKey: '1' }), null);
    assert.deepEqual(reopened.getItem('orders', { partitionKey: 'a', sortKey: '2' })?.value, { amount: 7 });
    assert.equal(reopened.getTable('orders').name, 'orders');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('engine rejects corrupt meta and invalid WAL replay', () => {
  const dir = makeDir();
  try {
    const engine = open(dir);
    engine.close();
    const metaPath = join(dir, 'meta.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { formatVersion: number; epoch: string };

    writeFileSync(metaPath, '{bad json');
    assert.throws(() => open(dir));
    writeFileSync(metaPath, JSON.stringify({ formatVersion: 2, epoch: 'x' }));
    assert.throws(() => open(dir), { message: 'meta.json is invalid' });
    writeFileSync(metaPath, JSON.stringify({ formatVersion: 1, epoch: meta.epoch }));

    const walPath = join(dir, 'wal.log');
    const frame = (record: unknown): Buffer => {
      const payload = Buffer.from(JSON.stringify(record), 'utf8');
      const header = Buffer.alloc(8);
      header.writeUInt32BE(payload.length, 0);
      header.writeUInt32BE(crc32Local(payload), 4);
      return Buffer.concat([header, payload]);
    };
    writeFileSync(walPath, frame({ lsn: 1, epoch: 'other-epoch', mutations: [] }));
    assert.throws(() => open(dir), /WAL epoch/);
    writeFileSync(walPath, frame({ lsn: 2, epoch: meta.epoch, mutations: [] }));
    assert.throws(() => open(dir), /not contiguous/);
    writeFileSync(
      walPath,
      frame({
        lsn: 1,
        epoch: meta.epoch,
        mutations: [{ type: 'PUT_ITEM', table: 'missing', key: { partitionKey: 'a' }, value: 1, version: 1 }],
      }),
    );
    assert.throws(() => open(dir), /unknown table missing/);
    writeFileSync(
      walPath,
      frame({
        lsn: 1,
        epoch: meta.epoch,
        mutations: [{ type: 'DELETE_ITEM', table: 'missing', key: { partitionKey: 'a' }, version: 1 }],
      }),
    );
    assert.throws(() => open(dir), /unknown table missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function crc32Local(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

test('createTable validates names, schemas, indexes and policies', () => {
  withEngine((engine) => {
    const bad = (input: unknown): void => {
      assert.throws(() => engine.createTable(input as CreateTableInput), { name: 'NovaError' });
    };
    bad(null);
    bad({ ...tableInput(), tableName: '__bad' });
    bad({ tableName: 't', key: 'pk' });
    bad({ tableName: 't', key: { partitionKey: 'pk', extra: 1 } });
    bad({ tableName: 't', key: { partitionKey: '1bad' } });
    bad({ tableName: 't', key: { partitionKey: 'pk', sortKey: '9bad' } });
    bad({ tableName: 't', key: { partitionKey: 'pk', sortKey: 'pk' } });
    bad({ tableName: 't', key: { partitionKey: 'pk' }, indexes: 'x' });
    bad({ tableName: 't', key: { partitionKey: 'pk' }, indexes: ['__bad'] });
    bad({ tableName: 't', key: { partitionKey: 'pk' }, indexes: ['i', 'i'] });
    bad({ tableName: 't', key: { partitionKey: 'pk' }, analyticsPolicy: 'x' });
    bad({ tableName: 't', key: { partitionKey: 'pk' }, analyticsPolicy: { sql: '__bad' } });
    bad({ tableName: 't', key: { partitionKey: 'pk' }, analyticsPolicy: { cypher: 5 } });
    const created = engine.createTable({ tableName: 'simple', key: { partitionKey: 'pk' } });
    assert.deepEqual(created.result.table.indexes, []);
    assert.deepEqual(created.result.table.analyticsPolicy, {});
    assert.deepEqual(created.result.table.key, { partitionKey: 'pk' });
    assert.throws(() => engine.createTable({ tableName: 'simple', key: { partitionKey: 'pk' } }), {
      code: 'E_TABLE_ALREADY_EXISTS',
    });
    const policy = engine.createTable({
      tableName: 'cy',
      key: { partitionKey: 'pk' },
      analyticsPolicy: { cypher: 'cy_view' },
    });
    assert.equal(policy.result.table.analyticsPolicy.cypher, 'cy_view');
  });
});

test('idempotency deduplicates identical requests and rejects conflicts', () => {
  withEngine((engine, dir) => {
    const idem = { scope: 'tenant:default', key: 'k1', digest: 'd1' };
    const first = engine.createTable(tableInput('idem_t'), idem);
    assert.equal(first.duplicate, false);
    const second = engine.createTable(tableInput('idem_t'), idem);
    assert.equal(second.duplicate, true);
    assert.equal(second.applied, first.applied);
    assert.equal(engine.lsn, 1);
    assert.throws(() => engine.createTable(tableInput('other'), { ...idem, digest: 'd2' }), {
      code: 'E_IDEMPOTENCY_CONFLICT',
    });
    const put = engine.putItem(
      'idem_t',
      { partitionKey: 'a', sortKey: '1' },
      { n: 1 },
      { idem: { ...idem, key: 'k2', digest: 'd3' } },
    );
    const putDup = engine.putItem(
      'idem_t',
      { partitionKey: 'a', sortKey: '1' },
      { n: 2 },
      { idem: { ...idem, key: 'k2', digest: 'd3' } },
    );
    assert.equal(putDup.duplicate, true);
    assert.deepEqual(putDup.result, put.result);
    assert.equal(engine.lsn, 2);
    engine.close();

    const reopened = open(dir);
    const replay = reopened.putItem(
      'idem_t',
      { partitionKey: 'a', sortKey: '1' },
      { n: 99 },
      { idem: { ...idem, key: 'k2', digest: 'd3' } },
    );
    assert.equal(replay.duplicate, true);
    assert.deepEqual(replay.result.item.value, { n: 1 });
    assert.equal(reopened.lsn, 2);
    reopened.close();
  });
});

test('listTables paginates and rejects malformed or stale cursors', () => {
  withEngine((engine) => {
    for (const name of ['alpha', 'beta', 'gamma']) {
      engine.createTable(tableInput(name));
    }
    const first = engine.listTables(2);
    assert.deepEqual(first.tables.map((t) => t.tableName), ['alpha', 'beta']);
    assert.equal(first.tables[0]!.state, 'ACTIVE');
    assert.equal(first.tables[0]!.key.sortKey, 'sk');
    assert.ok(first.nextCursor !== null);
    const second = engine.listTables(2, first.nextCursor!);
    assert.deepEqual(second.tables.map((t) => t.tableName), ['gamma']);
    assert.equal(second.nextCursor, null);
    const all = engine.listTables(4);
    assert.equal(all.tables.length, 3);
    const defaultPage = engine.listTables(undefined);
    assert.equal(defaultPage.tables.length, 2);
    assert.throws(() => engine.listTables('x' as unknown as number), { code: 'E_VALIDATION_FAILED' });
    assert.throws(() => engine.listTables(5), { code: 'E_VALIDATION_FAILED' });
    assert.throws(() => engine.listTables(1, 'not-base64'), { code: 'E_VALIDATION_FAILED' });
    const badShape = Buffer.from(JSON.stringify({ v: 2 })).toString('base64url');
    assert.throws(() => engine.listTables(1, badShape), { code: 'E_VALIDATION_FAILED' });
    const wrongAfter = Buffer.from(JSON.stringify({ v: 1, epoch: engine.epoch, after: 5 })).toString('base64url');
    assert.throws(() => engine.listTables(1, wrongAfter), { code: 'E_VALIDATION_FAILED' });
    const stale = Buffer.from(JSON.stringify({ v: 1, epoch: 'stale', after: 'a' })).toString('base64url');
    assert.throws(() => engine.listTables(1, stale), { code: 'E_EPOCH_FENCED' });
  });
});

test('putItem and getItem enforce keys, values, preconditions and versions', () => {
  withEngine((engine) => {
    engine.createTable(tableInput());
    engine.createTable({ tableName: 'simple', key: { partitionKey: 'id' } });
    const key: ItemKey = { partitionKey: 'a', sortKey: '1' };
    assert.throws(() => engine.getTable('missing'), { code: 'E_TABLE_NOT_FOUND' });

    const badKey = (table: string, value: unknown): void => {
      assert.throws(() => engine.getItem(table, value as ItemKey), { code: 'E_VALIDATION_FAILED' });
    };
    badKey('orders', 'x');
    badKey('orders', { partitionKey: 'a', sortKey: '1', extra: 1 });
    badKey('orders', { partitionKey: '' });
    badKey('orders', { partitionKey: 'a' });
    badKey('orders', { partitionKey: 'x'.repeat(1025), sortKey: '1' });
    badKey('orders', { partitionKey: 'a', sortKey: '' });
    badKey('simple', { partitionKey: 'a', sortKey: '1' });
    assert.equal(engine.getItem('simple', { partitionKey: 'a' }), null);

    const badValue = (value: unknown): void => {
      assert.throws(
        () => engine.putItem('orders', key, value as JsonValue),
        { code: 'E_VALIDATION_FAILED' },
      );
    };
    badValue(Number.NaN);
    badValue({ nested: undefined });
    badValue({ fn: () => 1 });
    badValue({ big: 1n });
    badValue([1, undefined]);
    badValue('x'.repeat(300));
    for (const ok of [null, true, 3, 'text', [1, 2], { nested: { a: 1 } }]) {
      engine.putItem('simple', { partitionKey: 'v' }, ok as JsonValue);
    }

    const first = engine.putItem('orders', key, { amount: 1 });
    assert.equal(first.result.item.version, 1);
    assert.equal(first.result.item.lsn, engine.lsn);
    assert.deepEqual(engine.getItem('orders', key), first.result.item);
    assert.throws(() => engine.putItem('orders', key, { amount: 2 }, { ifNoneMatch: true }), {
      code: 'E_PRECONDITION_FAILED',
    });
    assert.throws(() => engine.putItem('orders', key, { amount: 2 }, { ifMatch: 2 }), {
      code: 'E_PRECONDITION_FAILED',
    });
    assert.throws(() => engine.putItem('orders', key, { amount: 2 }, { ifMatch: -1 }), {
      code: 'E_VALIDATION_FAILED',
    });
    assert.throws(() => engine.putItem('orders', key, { amount: 2 }, { ifMatch: 1.5 }), {
      code: 'E_VALIDATION_FAILED',
    });
    const second = engine.putItem('orders', key, { amount: 2 }, { ifMatch: 1 });
    assert.equal(second.result.item.version, 2);
    engine.putItem('simple', { partitionKey: 'fresh' }, { ok: true }, { ifNoneMatch: true });
  });
});

test('patchItem merges objects and honours If-Match', () => {
  withEngine((engine) => {
    engine.createTable({ tableName: 'docs', key: { partitionKey: 'id' } });
    const key = { partitionKey: 'doc1' };
    assert.throws(() => engine.patchItem('docs', key, { a: 1 }), { code: 'E_ITEM_NOT_FOUND' });
    engine.putItem('docs', key, { a: 1, nested: { keep: true, drop: 2 } });
    assert.throws(() => engine.patchItem('docs', key, 'bad'), { code: 'E_VALIDATION_FAILED' });
    assert.throws(() => engine.patchItem('docs', key, { a: 2 }, { ifMatch: 9 }), {
      code: 'E_PRECONDITION_FAILED',
    });
    const patched = engine.patchItem('docs', key, { nested: { drop: null }, b: 3 }, { ifMatch: 1 });
    assert.deepEqual(patched.result.item.value, { a: 1, nested: { keep: true }, b: 3 });
    assert.equal(patched.result.item.version, 2);
    const idem = { scope: 'tenant:default', key: 'patch', digest: 'd' };
    const dup = engine.patchItem('docs', key, { b: 3 }, { idem });
    const dup2 = engine.patchItem('docs', key, { b: 3 }, { idem });
    assert.equal(dup.duplicate, false);
    assert.equal(dup2.duplicate, true);
    assert.deepEqual(dup2.result, dup.result);
  });
});

test('deleteItem writes tombstones and preserves version monotonicity', () => {
  withEngine((engine) => {
    engine.createTable({ tableName: 'docs', key: { partitionKey: 'id' } });
    const key = { partitionKey: 'k' };
    const none = engine.deleteItem('docs', key);
    assert.equal(none.result.deleted, false);
    assert.equal(none.applied, 1);
    const idem = { scope: 'tenant:default', key: 'del-empty', digest: 'd' };
    const emptyIdem = engine.deleteItem('docs', key, { idem });
    const emptyIdem2 = engine.deleteItem('docs', key, { idem });
    assert.equal(emptyIdem.result.deleted, false);
    assert.equal(emptyIdem2.duplicate, true);
    assert.equal(emptyIdem2.applied, emptyIdem.applied);

    const put = engine.putItem('docs', key, { a: 1 });
    assert.equal(put.result.item.version, 1);
    assert.throws(() => engine.deleteItem('docs', key, { ifMatch: 9 }), { code: 'E_PRECONDITION_FAILED' });
    const deleted = engine.deleteItem('docs', key, { ifMatch: 1 });
    assert.equal(deleted.result.deleted, true);
    assert.equal(engine.getItem('docs', key), null);
    const afterDelete = engine.deleteItem('docs', key, { ifMatch: 2 });
    assert.equal(afterDelete.result.deleted, false);
    const recreated = engine.putItem('docs', key, { a: 2 }, { ifNoneMatch: true });
    assert.equal(recreated.result.item.version, 3);
    const diag = engine.diagnostics('docs');
    assert.equal(diag.liveItemCount, 1);
    assert.equal(diag.tombstoneCount, 0);
  });
});

test('batchWrite is atomic, evaluates conditions and handles repeated keys', () => {
  withEngine((engine) => {
    engine.createTable(tableInput('t'));
    const k1: ItemKey = { partitionKey: 'p', sortKey: '1' };
    const k2: ItemKey = { partitionKey: 'p', sortKey: '2' };
    const badInput = (input: unknown): void => {
      assert.throws(
        () => engine.batchWrite('t', input as { mutations: [] }),
        { code: 'E_VALIDATION_FAILED' },
      );
    };
    badInput(null);
    badInput({ mutations: 'x' });
    badInput({ mutations: [] });
    badInput({ mutations: Array.from({ length: 6 }, () => ({ op: 'PUT', key: k1, value: 1 })) });
    badInput({ mutations: [null] });
    badInput({ mutations: [{ op: 'NOPE', key: k1 }] });
    badInput({ mutations: [{ op: 'PUT', key: k1 }] });
    badInput({ mutations: [{ op: 'DELETE', key: k1, value: 1 }] });
    badInput({ mutations: [{ op: 'DELETE', key: k1 }], conditions: 'x' });
    badInput({ mutations: [{ op: 'DELETE', key: k1 }], conditions: [null] });
    badInput({ mutations: [{ op: 'DELETE', key: k1 }], conditions: [{ key: k1, kind: 'NOPE' }] });
    badInput({ mutations: [{ op: 'DELETE', key: k1 }], conditions: [{ key: k1, kind: 'VERSION_EQ' }] });

    const ok = engine.batchWrite('t', {
      mutations: [
        { op: 'PUT', key: k1, value: { n: 1 } },
        { op: 'PUT', key: k1, value: { n: 2 } },
        { op: 'PUT', key: k2, value: { n: 3 } },
        { op: 'DELETE', key: { partitionKey: 'p', sortKey: 'none' } },
      ],
      conditions: [{ key: k1, kind: 'NOT_EXISTS' }],
    });
    assert.equal(ok.result.entriesAdded, 3);
    assert.equal(ok.result.committed, true);
    assert.equal(engine.getItem('t', k1)?.version, 2);
    assert.deepEqual(engine.getItem('t', k1)?.value, { n: 2 });
    assert.equal(engine.lsn, 2);

    assert.throws(
      () =>
        engine.batchWrite('t', {
          mutations: [{ op: 'PUT', key: k2, value: { n: 9 } }],
          conditions: [
            { key: k1, kind: 'EXISTS' },
            { key: k2, kind: 'NOT_EXISTS' },
          ],
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as unknown as { code: string }).code, 'E_CONDITIONAL_CHECK_FAILED');
        return true;
      },
    );
    assert.equal(engine.lsn, 2);
    assert.deepEqual(engine.getItem('t', k2)?.value, { n: 3 });

    engine.batchWrite('t', {
      mutations: [{ op: 'PUT', key: k2, value: { n: 4 } }],
      conditions: [{ key: k2, kind: 'VERSION_EQ', version: 1 }],
    });
    assert.deepEqual(engine.getItem('t', k2)?.value, { n: 4 });
    const del = engine.batchWrite('t', {
      mutations: [{ op: 'DELETE', key: k2 }],
      conditions: [{ key: k2, kind: 'EXISTS' }],
    });
    assert.equal(del.result.entriesAdded, 0);
    assert.equal(engine.getItem('t', k2), null);
    assert.throws(
      () => engine.batchWrite('t', { mutations: [{ op: 'DELETE', key: k2 }], conditions: [{ key: k2, kind: 'EXISTS' }] }),
      { code: 'E_CONDITIONAL_CHECK_FAILED' },
    );
    const idem = { scope: 'tenant:default', key: 'batch', digest: 'd' };
    const b1 = engine.batchWrite('t', { mutations: [{ op: 'PUT', key: k1, value: { n: 5 } }] }, idem);
    const b2 = engine.batchWrite('t', { mutations: [{ op: 'PUT', key: k1, value: { n: 6 } }] }, idem);
    assert.equal(b2.duplicate, true);
    assert.equal(b2.applied, b1.applied);
    assert.deepEqual(engine.getItem('t', k1)?.value, { n: 5 });
  });
});

test('readAll returns live items in key order and isolates tenants', () => {
  withEngine((engine) => {
    engine.createTable(tableInput('t'));
    engine.putItem('t', { partitionKey: 'p', sortKey: '2' }, { n: 2 });
    engine.putItem('t', { partitionKey: 'p', sortKey: '1' }, { n: 1 });
    engine.putItem('t', { partitionKey: 'q', sortKey: '1' }, { n: 3 });
    engine.deleteItem('t', { partitionKey: 'q', sortKey: '1' });
    const all = engine.readAll('t');
    assert.deepEqual(
      all.map((item) => [item.key.partitionKey, item.key.sortKey, item.value]),
      [
        ['p', '1', { n: 1 }],
        ['p', '2', { n: 2 }],
      ],
    );
    engine.createTable({ tableName: 't', key: { partitionKey: 'pk' } }, undefined, 'tenant-b');
    engine.putItem('t', { partitionKey: 'only-b' }, { n: 9 }, { tenant: 'tenant-b' });
    assert.deepEqual(engine.readAll('t', 'tenant-b').map((item) => item.value), [{ n: 9 }]);
    assert.equal(engine.readAll('t').length, 2);
    assert.throws(() => engine.readAll('missing'), { code: 'E_TABLE_NOT_FOUND' });
  });
});

test('scan paginates deterministically in both orders with range filters', () => {
  withEngine((engine) => {
    engine.createTable(tableInput('t'));
    engine.createTable({ tableName: 'one', key: { partitionKey: 'pk' } });
    const put = (p: string, s: string, n: number): void => {
      engine.putItem('t', { partitionKey: p, sortKey: s }, { n });
    };
    put('a', '1', 1);
    put('a', '2', 2);
    put('a', '3', 3);
    put('b', '1', 4);
    engine.deleteItem('t', { partitionKey: 'a', sortKey: '2' });

    const asc = engine.scan('t', { partitionValue: 'a' });
    assert.deepEqual(asc.rows.map((r) => r.key.sortKey), ['1', '3']);
    assert.equal(asc.nextCursor, null);
    assert.equal(asc.applied, engine.lsn);
    const range = engine.scan('t', { partitionValue: 'a', sortFrom: '2', sortTo: '3' });
    assert.deepEqual(range.rows.map((r) => r.key.sortKey), ['3']);
    const desc = engine.scan('t', { order: 'desc', limit: 2 });
    assert.deepEqual(desc.rows.map((r) => r.key.partitionKey), ['b', 'a']);
    assert.ok(desc.nextCursor !== null);
    const desc2 = engine.scan('t', { order: 'desc', limit: 2, cursor: desc.nextCursor! });
    assert.deepEqual(desc2.rows.map((r) => r.value), [{ n: 1 }]);
    assert.equal(desc2.nextCursor, null);
    const page1 = engine.scan('t', { limit: 2 });
    assert.equal(page1.rows.length, 2);
    const page2 = engine.scan('t', { limit: 2, cursor: page1.nextCursor! });
    assert.equal(page2.rows.length, 1);

    const bad = (query: unknown): void => {
      assert.throws(() => engine.scan('t', query as Record<string, never>), { code: 'E_VALIDATION_FAILED' });
    };
    bad({ limit: 0 });
    bad({ limit: 9 });
    bad({ order: 'up' });
    bad({ partitionValue: 1 });
    bad({ sortFrom: 2 });
    bad({ sortTo: 2 });
    bad({ sortFrom: '1' });
    bad({ partitionValue: 'a', sortFrom: '3', sortTo: '1' });
    bad({ cursor: 'bad' });
    const wrongTable = engine.scan('t', { limit: 1 }).nextCursor!;
    assert.throws(() => engine.scan('one', { cursor: wrongTable }), { code: 'E_VALIDATION_FAILED' });
    assert.throws(() => engine.scan('one', { partitionValue: 'a', sortFrom: 'x' }), {
      code: 'E_VALIDATION_FAILED',
    });
    const stale = Buffer.from(JSON.stringify({ v: 1, epoch: 'old', t: 't', p: 'a', s: null })).toString('base64url');
    assert.throws(() => engine.scan('t', { cursor: stale }), { code: 'E_EPOCH_FENCED' });
    const badShape = Buffer.from(JSON.stringify({ v: 1, epoch: engine.epoch, t: 't', p: 1, s: null })).toString('base64url');
    assert.throws(() => engine.scan('t', { cursor: badShape }), { code: 'E_VALIDATION_FAILED' });
    const badSort = Buffer.from(JSON.stringify({ v: 1, epoch: engine.epoch, t: 't', p: 'a', s: 5 })).toString('base64url');
    assert.throws(() => engine.scan('t', { cursor: badSort }), { code: 'E_VALIDATION_FAILED' });
    assert.throws(() => engine.scan('missing'), { code: 'E_TABLE_NOT_FOUND' });
  });
});

test('diagnostics reports counts and closed engine refuses writes', () => {
  withEngine((engine, dir) => {
    engine.createTable({ tableName: 'd', key: { partitionKey: 'pk' } });
    engine.putItem('d', { partitionKey: 'a' }, { x: 1 });
    engine.putItem('d', { partitionKey: 'b' }, { x: 2 });
    engine.deleteItem('d', { partitionKey: 'b' });
    assert.throws(() => engine.diagnostics('missing'), { code: 'E_TABLE_NOT_FOUND' });
    const diag = engine.diagnostics('d');
    assert.equal(diag.itemCount, 2);
    assert.equal(diag.liveItemCount, 1);
    assert.equal(diag.tombstoneCount, 1);
    assert.equal(diag.walBytes > 0, true);
    assert.equal(diag.epoch, engine.epoch);
    assert.equal(diag.lsn, engine.lsn);
    engine.close();
    assert.throws(() => engine.putItem('d', { partitionKey: 'c' }, { x: 3 }), { message: 'WAL writer is closed' });
  });
});
