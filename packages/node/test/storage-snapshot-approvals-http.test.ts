import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';
import { SNAPSHOT_APPROVALS_FILE, type SnapshotApprovalsOptions } from '../src/http/storage-snapshot-approvals.ts';

const BASE_MS = Date.parse('2026-12-29T00:00:00.000Z');

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers = { ...headers, 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  return asRecord(result.json?.['results'] ?? null);
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
}

function assertOk(result: HttpResult, status = 200): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
}

function registration(backend: IStorageBackend): ObjectStoreBackendRegistration {
  return {
    name: 'aws-s3',
    package: '@agentix-e/novadb-extension-aws',
    schemes: ['s3'],
    priority: 100,
    configEpoch: 1,
    globalEpoch: 1,
    backend,
  };
}

const S3_ARCHIVE_TIERS = [
  { tier: 'archive', location: 's3://novadb-archive/snapshots?region=us-east-1' },
];

interface TestServer {
  base: string;
  root: string;
  server: ReturnType<typeof createNovaServer>;
  close(): Promise<void>;
  closeKeep(): Promise<void>;
}

async function startServer(options: {
  registry: ObjectStoreRegistry;
  root?: string;
  clock?: () => number;
  approvals?: SnapshotApprovalsOptions;
  keep?: boolean;
}): Promise<TestServer> {
  const owned = options.root === undefined;
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'novadb-snapshot-approvals-'));
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false, tiers: S3_ARCHIVE_TIERS },
  });
  const server = createNovaServer(config, {
    objectStoreRegistry: options.registry,
    snapshotSchedules: {
      ...(options.clock === undefined ? {} : { now: options.clock }),
      autoTickMs: null,
    },
    ...(options.approvals === undefined ? {} : { snapshotApprovals: options.approvals }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    server,
    async close(): Promise<void> {
      await server.close();
      if (owned) rmSync(root, { recursive: true, force: true });
    },
    async closeKeep(): Promise<void> {
      await server.close();
    },
  };
}

const TENANT_QUOTA = { concurrency: 8, rows: 100, bytes: 100_000 };

async function createTenant(base: string, tenantId: string): Promise<void> {
  const created = await call(base, 'POST', '/tenants', {
    tenantId,
    displayName: tenantId,
    quota: TENANT_QUOTA,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
}

async function createTable(
  base: string,
  name: string,
  lifecycleRule?: Record<string, number | boolean>,
): Promise<void> {
  const response = await call(base, 'POST', '/tables', {
    tableName: name,
    key: { partitionKey: 'pk' },
    ...(lifecycleRule === undefined ? {} : { lifecycleRule }),
  });
  assert.equal(response.status, 202, JSON.stringify(response.json));
}

async function seedRows(
  base: string,
  table: string,
  rows: ReadonlyArray<{ readonly pk: string; readonly value: unknown }>,
): Promise<number> {
  const response = await call(base, 'POST', `/tables/${table}/items`, {
    items: rows.map((row) => ({
      op: 'PUT',
      key: { partitionKey: row.pk },
      value: row.value,
    })),
  });
  assertOk(response);
  const applied = response.json?.['applied'];
  assert.equal(typeof applied, 'number');
  return applied as number;
}

async function readRows(base: string, table: string): Promise<Record<string, unknown>[]> {
  const response = await call(base, 'GET', `/tables/${table}/items?limit=100`);
  assertOk(response);
  const rows = resultsOf(response)['rows'];
  assert.ok(Array.isArray(rows));
  return rows as Record<string, unknown>[];
}

async function rowPairs(
  base: string,
  table: string,
): Promise<Array<[unknown, unknown]>> {
  const rows = await readRows(base, table);
  return rows.map((row) => [asRecord(row['key'])['partitionKey'], row['value']]);
}

async function currentLsn(base: string, table: string): Promise<number> {
  const response = await call(base, 'GET', `/tables/${table}`);
  assertOk(response);
  const applied = response.json?.['applied'];
  assert.equal(typeof applied, 'number');
  return applied as number;
}

function approvalOf(result: HttpResult): Record<string, unknown> {
  return asRecord(resultsOf(result)['approval']);
}

test('snapshot approvals gate restore delete and recycle until approved', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: { operations: ['restore', 'delete', 'recycle'], now: clock },
  });
  try {
    await createTable(started.base, 'orders', { archiveRetentionSeconds: 3600 });
    const l1 = await seedRows(started.base, 'orders', [
      { pk: 'a', value: { n: 1 } },
      { pk: 'b', value: { n: 2 } },
    ]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);
    assert.equal(resultsOf(captured)['snapshotId'], 's1');
    const l2 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 10 } }]);

    assertProblem(
      await call(started.base, 'POST', '/snapshots/missing/restore', {}),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l1 - 1 }),
      409,
      'E_SNAPSHOT_PITR_TARGET_INVALID',
    );

    const gatedRestore = await call(started.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(gatedRestore, 202);
    const a1 = approvalOf(gatedRestore);
    assert.equal(a1['approvalId'], 'a1');
    assert.equal(a1['tenant'], 'default');
    assert.equal(a1['operation'], 'restore');
    assert.equal(a1['snapshotId'], 's1');
    assert.equal(a1['targetLsn'], null);
    assert.equal(a1['state'], 'pending');
    assert.equal(a1['requestedBy'], 'root@platform');
    assert.equal(a1['decidedAt'], null);
    assert.equal(a1['decidedBy'], null);
    assert.equal(a1['expiresAt'], new Date(BASE_MS + 86_400_000).toISOString());
    assert.equal(a1['error'], null);
    assert.equal(a1['result'], null);
    assert.match(String(a1['requestDigest']), /^[0-9a-f]{64}$/);
    assert.deepEqual(await rowPairs(started.base, 'orders'), [
      ['a', { n: 10 }],
      ['b', { n: 2 }],
    ]);

    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?state=bogus'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?state=completed&foo=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?limit=abc'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?limit=0'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?limit=129'),
      400,
      'E_VALIDATION_FAILED',
    );
    const listed = await call(started.base, 'GET', '/snapshots/approvals');
    assertOk(listed);
    assert.equal((resultsOf(listed)['approvals'] as unknown[]).length, 1);
    const filtered = await call(started.base, 'GET', '/snapshots/approvals?state=pending&limit=1');
    assertOk(filtered);
    assert.equal((resultsOf(filtered)['approvals'] as unknown[]).length, 1);
    const noneCompleted = await call(started.base, 'GET', '/snapshots/approvals?state=completed');
    assertOk(noneCompleted);
    assert.deepEqual(resultsOf(noneCompleted)['approvals'], []);
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/a1?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    const one = await call(started.base, 'GET', '/snapshots/approvals/a1');
    assertOk(one);
    assert.equal(approvalOf(one)['approvalId'], 'a1');
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/a999'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/not-an-id'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a999/approve'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a999/reject'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a1/approve', { extra: true }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a1/reject', { reason: '' }),
      400,
      'E_VALIDATION_FAILED',
    );

    const approved = await call(started.base, 'POST', '/snapshots/approvals/a1/approve', {
      reason: 'planned restore',
    });
    assertOk(approved);
    const settled = approvalOf(approved);
    assert.equal(settled['state'], 'completed');
    assert.equal(settled['decidedBy'], 'root@platform');
    assert.equal(settled['decidedAt'], new Date(BASE_MS).toISOString());
    assert.equal(settled['reason'], 'planned restore');
    assert.equal(settled['error'], null);
    const result = asRecord(settled['result']);
    assert.equal(result['restoredTier'], 'hot');
    assert.equal(result['replayedRecords'], 0);
    assert.equal(result['targetLsn'], l1);
    assert.equal(typeof result['applied'], 'number');
    assert.deepEqual(await rowPairs(started.base, 'orders'), [
      ['a', { n: 1 }],
      ['b', { n: 2 }],
    ]);

    const replay = await call(started.base, 'POST', '/snapshots/approvals/a1/approve', {});
    assertProblem(replay, 409, 'E_SNAPSHOT_APPROVAL_STATE');
    assert.equal(asRecord(replay.json?.['context'])['state'], 'completed');
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a1/reject', {}),
      409,
      'E_SNAPSHOT_APPROVAL_STATE',
    );

    const l3 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 100 } }]);
    const gatedPitr = await call(started.base, 'POST', '/snapshots/s1/restore', {
      targetLsn: l2,
    });
    assertOk(gatedPitr, 202);
    const a2 = approvalOf(gatedPitr);
    assert.equal(a2['approvalId'], 'a2');
    assert.equal(a2['targetLsn'], l2);
    const approvedPitr = await call(started.base, 'POST', '/snapshots/approvals/a2/approve');
    assertOk(approvedPitr);
    const pitr = approvalOf(approvedPitr);
    assert.equal(pitr['state'], 'completed');
    assert.equal(pitr['reason'], null);
    const pitrResult = asRecord(pitr['result']);
    assert.equal(pitrResult['targetLsn'], l2);
    assert.equal(pitrResult['replayedRecords'], 1);
    assert.deepEqual(await rowPairs(started.base, 'orders'), [
      ['a', { n: 10 }],
      ['b', { n: 2 }],
    ]);
    assert.ok(typeof l3 === 'number');

    const gatedDelete = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(gatedDelete, 202);
    const a3 = approvalOf(gatedDelete);
    assert.equal(a3['approvalId'], 'a3');
    assert.equal(a3['operation'], 'delete');
    assert.equal(a3['snapshotId'], 's1');
    assertOk(await call(started.base, 'GET', '/snapshots/s1'));
    const rejected = await call(started.base, 'POST', '/snapshots/approvals/a3/reject', {
      reason: 'keep it',
    });
    assertOk(rejected);
    const rejection = approvalOf(rejected);
    assert.equal(rejection['state'], 'rejected');
    assert.equal(rejection['reason'], 'keep it');
    assert.equal(rejection['result'], null);
    assert.equal(rejection['error'], null);
    assertOk(await call(started.base, 'GET', '/snapshots/s1'));

    const gatedDelete2 = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(gatedDelete2, 202);
    const a4 = approvalOf(gatedDelete2);
    assert.equal(a4['approvalId'], 'a4');
    const deleted = await call(started.base, 'POST', '/snapshots/approvals/a4/approve', {});
    assertOk(deleted);
    const deleteOutcome = approvalOf(deleted);
    assert.equal(deleteOutcome['state'], 'completed');
    assert.deepEqual(deleteOutcome['result'], {
      applied: asRecord(deleteOutcome['result'])['applied'],
      physicalRecycle: false,
    });
    assertProblem(await call(started.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');
    assertProblem(
      await call(started.base, 'DELETE', '/snapshots/s1'),
      404,
      'E_NOT_FOUND',
    );

    const s2 = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(started.base, 'orders'),
      chunks: 1,
    });
    assertOk(s2);
    assert.equal(resultsOf(s2)['snapshotId'], 's2');
    clockMs += 3_601_000;
    const gatedRecycle = await call(started.base, 'POST', '/snapshots/recycle');
    assertOk(gatedRecycle, 202);
    const a5 = approvalOf(gatedRecycle);
    assert.equal(a5['approvalId'], 'a5');
    assert.equal(a5['operation'], 'recycle');
    assert.equal(a5['snapshotId'], null);
    const recycledOutcome = await call(started.base, 'POST', '/snapshots/approvals/a5/approve', {});
    assertOk(recycledOutcome);
    const recycleApproval = approvalOf(recycledOutcome);
    assert.equal(recycleApproval['state'], 'completed');
    const recycleResult = asRecord(recycleApproval['result']);
    assert.deepEqual(recycleResult['recycled'], ['s1']);
    assert.deepEqual(recycleResult['failed'], []);
  } finally {
    await started.close();
  }
});

test('snapshot approvals enforce allowlists self-approval bans expiry and tenant isolation', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['restore', 'delete', 'recycle'],
      ttlMs: 1_000,
      approvers: ['dev@acme', 'ops@acme'],
      forbidSelfApproval: true,
      now: clock,
    },
  });
  try {
    await createTenant(started.base, 'beta');
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);

    const devHeaders = { 'x-nova-principal': 'dev@acme' };
    const outsiderHeaders = { 'x-nova-principal': 'outsider@acme' };
    const opsHeaders = { 'x-nova-principal': 'ops@acme' };

    const gated = await call(started.base, 'DELETE', '/snapshots/s1', undefined, devHeaders);
    assertOk(gated, 202);
    const a1 = approvalOf(gated);
    assert.equal(a1['requestedBy'], 'dev@acme');
    assert.equal(a1['expiresAt'], new Date(BASE_MS + 1_000).toISOString());

    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a1/approve', {}, devHeaders),
      403,
      'E_SNAPSHOT_APPROVAL_FORBIDDEN',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a1/approve', {}, outsiderHeaders),
      403,
      'E_SNAPSHOT_APPROVAL_FORBIDDEN',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/a1', undefined, {
        'x-nova-tenant': 'beta',
      }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a1/approve', {}, {
        'x-nova-tenant': 'beta',
      }),
      404,
      'E_NOT_FOUND',
    );
    const betaList = await call(started.base, 'GET', '/snapshots/approvals', undefined, {
      'x-nova-tenant': 'beta',
    });
    assertOk(betaList);
    assert.deepEqual(resultsOf(betaList)['approvals'], []);
    const opsApproved = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'checked' },
      opsHeaders,
    );
    assertOk(opsApproved);
    assert.equal(approvalOf(opsApproved)['state'], 'completed');
    assert.equal(approvalOf(opsApproved)['decidedBy'], 'ops@acme');
    assertProblem(await call(started.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');

    const pending = await call(started.base, 'POST', '/snapshots/recycle', undefined, devHeaders);
    assertOk(pending, 202);
    const a2 = approvalOf(pending);
    assert.equal(a2['approvalId'], 'a2');
    clockMs += 1_000;
    const expiredList = await call(started.base, 'GET', '/snapshots/approvals?state=expired');
    assertOk(expiredList);
    assert.equal((resultsOf(expiredList)['approvals'] as unknown[]).length, 1);
    const expired = await call(started.base, 'POST', '/snapshots/approvals/a2/approve', {}, opsHeaders);
    assertProblem(expired, 409, 'E_SNAPSHOT_APPROVAL_STATE');
    assert.equal(asRecord(expired.json?.['context'])['state'], 'expired');
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a2/reject', {}, opsHeaders),
      409,
      'E_SNAPSHOT_APPROVAL_STATE',
    );

    const fresh = await call(started.base, 'POST', '/snapshots/recycle', undefined, devHeaders);
    assertOk(fresh, 202);
    const a3 = approvalOf(fresh);
    assert.equal(a3['approvalId'], 'a3');
    const rejected = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a3/reject',
      { reason: 'denied' },
      opsHeaders,
    );
    assertOk(rejected);
    assert.equal(approvalOf(rejected)['state'], 'rejected');
    const pendingAfter = await call(started.base, 'GET', '/snapshots/approvals?state=pending');
    assertOk(pendingAfter);
    assert.deepEqual(resultsOf(pendingAfter)['approvals'], []);
  } finally {
    await started.close();
  }
});

test('snapshot approval failures are recorded and decisions serialize', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const started = await startServer({
    registry,
    approvals: { operations: ['delete', 'restore'], ttlMs: null },
  });
  try {
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);
    const l2 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 2 } }]);

    const lockedGate = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(lockedGate, 202);
    const a1 = approvalOf(lockedGate);
    assert.equal(a1['approvalId'], 'a1');
    const locked = await call(started.base, 'POST', '/snapshots/s1/lock', { seconds: 300 });
    assertOk(locked);
    assertProblem(
      await call(started.base, 'DELETE', '/snapshots/s1'),
      409,
      'E_SNAPSHOT_LOCKED',
    );
    const failedDelete = await call(started.base, 'POST', '/snapshots/approvals/a1/approve', {});
    assertOk(failedDelete);
    const failed = approvalOf(failedDelete);
    assert.equal(failed['state'], 'failed');
    assert.equal(failed['result'], null);
    const failure = asRecord(failed['error']);
    assert.equal(failure['code'], 'E_SNAPSHOT_LOCKED');
    assert.ok(typeof failure['message'] === 'string' && failure['message'].length > 0);
    assertOk(await call(started.base, 'GET', '/snapshots/s1'));

    const raceGate = await call(started.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(raceGate, 202);
    const a2 = approvalOf(raceGate);
    assert.equal(a2['approvalId'], 'a2');
    const [first, second] = await Promise.all([
      call(started.base, 'POST', '/snapshots/approvals/a2/approve', {}),
      call(started.base, 'POST', '/snapshots/approvals/a2/approve', {}),
    ]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const winner = first.status === 200 ? first : second;
    const loser = first.status === 200 ? second : first;
    assert.equal(approvalOf(winner)['state'], 'completed');
    assertProblem(loser, 409, 'E_SNAPSHOT_APPROVAL_STATE');

    const persistGate = await call(started.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(persistGate, 202);
    const a3 = approvalOf(persistGate);
    assert.equal(a3['approvalId'], 'a3');
    const tmpDirectory = join(started.root, `${SNAPSHOT_APPROVALS_FILE}.tmp`);
    mkdirSync(tmpDirectory);
    assertProblem(
      await call(started.base, 'POST', '/snapshots/s1/restore', {}),
      500,
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a3/approve', {}),
      500,
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
    );
    rmSync(tmpDirectory, { recursive: true, force: true });
    const afterFailure = await call(started.base, 'GET', '/snapshots/approvals/a3');
    assertOk(afterFailure);
    assert.equal(approvalOf(afterFailure)['state'], 'pending');
    assertOk(await call(started.base, 'POST', '/snapshots/approvals/a3/reject', {}));

    const pitrGate = await call(started.base, 'POST', '/snapshots/s1/restore', { targetLsn: l2 });
    assertOk(pitrGate, 202);
    const a4 = approvalOf(pitrGate);
    assert.equal(a4['approvalId'], 'a4');
    appendFileSync(join(started.root, 'wal.log'), Buffer.from([0, 0, 0, 9, 0, 0, 0, 0, 1]));
    const failedRestore = await call(started.base, 'POST', '/snapshots/approvals/a4/approve', {});
    assertOk(failedRestore);
    const restoreFailure = approvalOf(failedRestore);
    assert.equal(restoreFailure['state'], 'failed');
    assert.equal(asRecord(restoreFailure['error'])['code'], 'E_SNAPSHOT_READ_FAILED');
  } finally {
    await started.close().catch(() => undefined);
  }
});

test('snapshot approval state survives restarts and rejects corrupt startup state', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-approvals-restart-'));
  try {
    let started = await startServer({
      registry,
      root,
      approvals: { operations: ['delete', 'recycle'], ttlMs: null },
    });
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);
    const gated = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(gated, 202);
    assert.equal(approvalOf(gated)['approvalId'], 'a1');
    await started.closeKeep();

    started = await startServer({
      registry,
      root,
      approvals: { operations: ['delete', 'recycle'], ttlMs: null },
    });
    const restored = await call(started.base, 'GET', '/snapshots/approvals/a1');
    assertOk(restored);
    assert.equal(approvalOf(restored)['state'], 'pending');
    const next = await call(started.base, 'POST', '/snapshots/recycle');
    assertOk(next, 202);
    assert.equal(approvalOf(next)['approvalId'], 'a2');
    await started.closeKeep();

    const corruptFile = join(root, SNAPSHOT_APPROVALS_FILE);
    writeFileSync(corruptFile, '{oops');
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false, tiers: S3_ARCHIVE_TIERS },
    });
    assert.throws(
      () =>
        createNovaServer(config, {
          objectStoreRegistry: registry,
          snapshotApprovals: { operations: ['delete'], ttlMs: null },
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { code?: string }).code, 'E_SNAPSHOT_APPROVAL_STORE_CORRUPT');
        return true;
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createNovaServer rejects invalid snapshot approval options without touching the data dir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-approvals-config-'));
  try {
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () =>
        createNovaServer(config, {
          snapshotApprovals: { operations: ['bogus' as 'restore'] },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.path, 'snapshotApprovals.operations');
        return true;
      },
    );
    const inner = new InMemoryStorageBackend();
    const registry = new ObjectStoreRegistry([registration(inner)]);
    assert.throws(
      () =>
        createNovaServer(config, {
          objectStoreRegistry: registry,
          snapshotApprovals: { ttlMs: 1 },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.path, 'snapshotApprovals.ttlMs');
        return true;
      },
    );
    const entries: string[] = [];
    for (const entry of (await import('node:fs')).readdirSync(root)) entries.push(entry);
    assert.deepEqual(entries.filter((entry) => entry.endsWith('.json')), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot operations execute immediately when no approval gate is configured', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const started = await startServer({ registry });
  try {
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 2 } }]);
    const restored = await call(started.base, 'POST', '/snapshots/s1/restore', {});
    assertOk(restored);
    assert.equal(resultsOf(restored)['restoredTier'], 'hot');
    const deleted = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(deleted);
    const recycled = await call(started.base, 'POST', '/snapshots/recycle');
    assertOk(recycled);
    assert.deepEqual(resultsOf(recycled)['recycled'], []);
    const approvals = await call(started.base, 'GET', '/snapshots/approvals');
    assertOk(approvals);
    assert.deepEqual(resultsOf(approvals)['approvals'], []);
  } finally {
    await started.close();
  }
});
