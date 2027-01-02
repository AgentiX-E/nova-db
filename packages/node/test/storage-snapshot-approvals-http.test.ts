import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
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
import {
  SNAPSHOT_APPROVALS_FILE,
  signSnapshotApprovalCallback,
  type SnapshotApprovalsOptions,
} from '../src/http/storage-snapshot-approvals.ts';
import {
  SNAPSHOT_APPROVAL_OUTBOX_FILE,
  type SnapshotApprovalOutboxEntry,
} from '../src/http/storage-snapshot-approval-outbox.ts';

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
    assert.equal(a1['requiredApprovals'], 1);
    assert.deepEqual(a1['votes'], []);
    assert.equal(resultsOf(gatedRestore)['notification'], null);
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
    assert.throws(
      () =>
        createNovaServer(config, {
          objectStoreRegistry: registry,
          snapshotApprovals: { requiredApprovals: 2, approvers: ['ops@acme'] },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.path, 'snapshotApprovals.requiredApprovals');
        return true;
      },
    );
    assert.throws(
      () =>
        createNovaServer(config, {
          objectStoreRegistry: registry,
          snapshotApprovals: { notify: { url: 'ftp://hooks.example.com' } },
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.path, 'snapshotApprovals.notify.url');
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

interface WebhookRecord {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

async function startWebhook(
  status: number,
): Promise<{ url: string; received: WebhookRecord[]; close(): Promise<void> }> {
  const received: WebhookRecord[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(status).end(status === 200 ? 'ok' : 'failed');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${String(address.port)}/webhook`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function webhookHeader(entry: WebhookRecord, name: string): string {
  const value = entry.headers[name];
  assert.equal(typeof value, 'string', `missing header ${name}`);
  return value as string;
}

test('snapshot approvals require quorum votes and mirror signed webhook events', async () => {
  const hook = await startWebhook(200);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const secret = 'approval-hook-secret';
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['restore', 'delete', 'recycle'],
      ttlMs: null,
      approvers: ['ops@acme', 'lead@acme'],
      forbidSelfApproval: true,
      requiredApprovals: 2,
      notify: { url: hook.url, secret, timeoutMs: 2_000, maxAttempts: 1 },
      now: clock,
    },
  });
  const opsHeaders = { 'x-nova-principal': 'ops@acme' };
  const leadHeaders = { 'x-nova-principal': 'lead@acme' };
  try {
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
    const a1 = approvalOf(gated);
    assert.equal(a1['approvalId'], 'a1');
    assert.equal(a1['requiredApprovals'], 2);
    assert.deepEqual(a1['votes'], []);
    const requestedNotification = asRecord(resultsOf(gated)['notification']);
    assert.equal(requestedNotification['event'], 'requested');
    assert.equal(requestedNotification['delivered'], true);
    assert.equal(requestedNotification['attempts'], 1);
    assert.equal(requestedNotification['status'], 200);

    clockMs += 1_000;
    const first = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'first ok' },
      opsHeaders,
    );
    assertOk(first);
    const partial = approvalOf(first);
    assert.equal(partial['state'], 'pending');
    assert.equal(partial['decidedBy'], null);
    assert.equal(asRecord(resultsOf(first)['notification'])['event'], 'voted');
    const partialVotes = partial['votes'] as Array<Record<string, unknown>>;
    assert.deepEqual(partialVotes, [
      {
        principal: 'ops@acme',
        reason: 'first ok',
        decidedAt: new Date(BASE_MS + 1_000).toISOString(),
      },
    ]);
    assertOk(await call(started.base, 'GET', '/snapshots/s1'));

    const duplicate = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      {},
      opsHeaders,
    );
    assertProblem(duplicate, 409, 'E_SNAPSHOT_APPROVAL_STATE');
    assert.equal(asRecord(duplicate.json?.['context'])['actor'], 'ops@acme');

    const listedPending = await call(started.base, 'GET', '/snapshots/approvals?state=pending');
    assertOk(listedPending);
    const pendingList = resultsOf(listedPending)['approvals'] as Array<Record<string, unknown>>;
    assert.equal(pendingList.length, 1);
    assert.equal((pendingList[0]?.['votes'] as unknown[]).length, 1);

    clockMs += 1_000;
    const second = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'second ok' },
      leadHeaders,
    );
    assertOk(second);
    const completed = approvalOf(second);
    assert.equal(completed['state'], 'completed');
    assert.equal(completed['decidedBy'], 'lead@acme');
    assert.equal(completed['reason'], 'second ok');
    assert.equal(asRecord(resultsOf(second)['notification'])['event'], 'completed');
    assert.deepEqual(
      (completed['votes'] as Array<Record<string, unknown>>).map((vote) => vote['principal']),
      ['ops@acme', 'lead@acme'],
    );
    assertProblem(await call(started.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');

    const s2 = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(started.base, 'orders'),
      chunks: 1,
    });
    assertOk(s2);
    assert.equal(resultsOf(s2)['snapshotId'], 's2');
    const gatedDelete = await call(started.base, 'DELETE', '/snapshots/s2');
    assertOk(gatedDelete, 202);
    const a2 = approvalOf(gatedDelete);
    assert.equal(a2['approvalId'], 'a2');
    const partialVote = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a2/approve',
      {},
      opsHeaders,
    );
    assertOk(partialVote);
    const rejected = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a2/reject',
      { reason: 'stop' },
      leadHeaders,
    );
    assertOk(rejected);
    const rejection = approvalOf(rejected);
    assert.equal(rejection['state'], 'rejected');
    assert.equal((rejection['votes'] as unknown[]).length, 1);
    assert.equal(asRecord(resultsOf(rejected)['notification'])['event'], 'rejected');
    assertOk(await call(started.base, 'GET', '/snapshots/s2'));

    assert.deepEqual(
      hook.received.map((entry) => webhookHeader(entry, 'x-nova-event')),
      ['requested', 'voted', 'completed', 'requested', 'voted', 'rejected'],
    );
    for (const entry of hook.received) {
      const expectedSignature = createHmac('sha256', secret)
        .update(entry.body, 'utf8')
        .digest('hex');
      assert.equal(webhookHeader(entry, 'x-nova-signature'), `sha256=${expectedSignature}`);
      const expectedDelivery = createHash('sha256')
        .update(`${webhookHeader(entry, 'x-nova-event')}\n${entry.body}`, 'utf8')
        .digest('hex');
      assert.equal(webhookHeader(entry, 'x-nova-delivery'), expectedDelivery);
    }
    const lastPayload = JSON.parse(hook.received[hook.received.length - 1]!.body) as Record<
      string,
      unknown
    >;
    assert.equal(lastPayload['schema'], 1);
    assert.equal(lastPayload['event'], 'rejected');
    assert.equal(asRecord(lastPayload['approval'])['approvalId'], 'a2');
  } finally {
    await started.close();
    await hook.close();
  }
});

test('snapshot approval webhook failures are reported without blocking decisions', async () => {
  const hook = await startWebhook(500);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const started = await startServer({
    registry,
    approvals: {
      operations: ['delete'],
      ttlMs: null,
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
    },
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
    const gated = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(gated, 202);
    const requested = asRecord(resultsOf(gated)['notification']);
    assert.equal(requested['delivered'], false);
    assert.equal(requested['attempts'], 1);
    assert.equal(requested['status'], 500);
    assert.equal(requested['error'], 'HTTP 500');
    assert.equal(approvalOf(gated)['state'], 'pending');
    const approved = await call(started.base, 'POST', '/snapshots/approvals/a1/approve', {});
    assertOk(approved);
    assert.equal(approvalOf(approved)['state'], 'completed');
    const completedNotification = asRecord(resultsOf(approved)['notification']);
    assert.equal(completedNotification['delivered'], false);
    assert.equal(completedNotification['event'], 'completed');
    assert.equal(hook.received.length, 2);
    assert.equal(hook.received[1]?.headers['x-nova-signature'], undefined);
    assertProblem(await call(started.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');
  } finally {
    await started.close();
    await hook.close();
  }
});

test('snapshot approval quorum votes survive restarts', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-approvals-quorum-restart-'));
  const approvals: SnapshotApprovalsOptions = {
    operations: ['delete'],
    ttlMs: null,
    approvers: ['ops@acme', 'lead@acme'],
    requiredApprovals: 2,
  };
  let started: TestServer | null = null;
  try {
    started = await startServer({ registry, root, keep: true, approvals });
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);
    const gated = await call(started.base, 'DELETE', '/snapshots/s1', undefined, {
      'x-nova-principal': 'ops@acme',
    });
    assertOk(gated, 202);
    const voted = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'first' },
      { 'x-nova-principal': 'ops@acme' },
    );
    assertOk(voted);
    assert.equal(approvalOf(voted)['state'], 'pending');
    await started.closeKeep();

    started = await startServer({ registry, root, keep: true, approvals });
    const reloaded = await call(started.base, 'GET', '/snapshots/approvals/a1');
    assertOk(reloaded);
    const record = approvalOf(reloaded);
    assert.equal(record['state'], 'pending');
    assert.equal(record['requiredApprovals'], 2);
    assert.equal((record['votes'] as unknown[]).length, 1);
    const replay = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      {},
      { 'x-nova-principal': 'ops@acme' },
    );
    assertProblem(replay, 409, 'E_SNAPSHOT_APPROVAL_STATE');
    const completed = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      {},
      { 'x-nova-principal': 'lead@acme' },
    );
    assertOk(completed);
    assert.equal(approvalOf(completed)['state'], 'completed');
    assertProblem(await call(started.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');
    await started.closeKeep();
  } finally {
    if (started !== null) await started.closeKeep().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot approval sweep expires pending requests reminds once and mirrors events', async () => {
  const hook = await startWebhook(200);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['recycle'],
      ttlMs: 10_000,
      remindBeforeMs: 4_000,
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
      now: clock,
    },
  });
  try {
    const requested = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(requested, 202);
    assert.equal(approvalOf(requested)['approvalId'], 'a1');
    await createTenant(started.base, 'other');
    const other = await call(started.base, 'POST', '/snapshots/recycle', {}, {
      'x-nova-tenant': 'other',
    });
    assertOk(other, 202);
    assert.equal(approvalOf(other)['approvalId'], 'a2');
    assert.equal(hook.received.length, 2);

    clockMs = BASE_MS + 6_000;
    const sweep = await call(started.base, 'POST', '/snapshots/approvals/sweep', {});
    assertOk(sweep);
    const swept = resultsOf(sweep);
    assert.deepEqual(swept['expired'], []);
    assert.deepEqual(swept['reminders'], ['a1']);
    const reminderNotification = asRecord((swept['notifications'] as unknown[])[0]);
    assert.equal(reminderNotification['event'], 'reminder');
    assert.equal(reminderNotification['delivered'], true);
    assert.equal(reminderNotification['status'], 200);
    assert.equal(hook.received.length, 3);
    const reminderHook = hook.received[2]!;
    assert.equal(reminderHook.headers['x-nova-event'], 'reminder');
    const reminderBody = asRecord(JSON.parse(reminderHook.body) as unknown);
    assert.equal(reminderBody['event'], 'reminder');
    const reminderApproval = asRecord(reminderBody['approval']);
    assert.equal(reminderApproval['approvalId'], 'a1');
    assert.equal(reminderApproval['remindedAt'], new Date(BASE_MS + 6_000).toISOString());

    const again = await call(started.base, 'POST', '/snapshots/approvals/sweep', {});
    assertOk(again);
    assert.deepEqual(resultsOf(again)['expired'], []);
    assert.deepEqual(resultsOf(again)['reminders'], []);
    assert.deepEqual(resultsOf(again)['notifications'], []);

    const listed = await call(started.base, 'GET', '/snapshots/approvals?state=pending');
    assertOk(listed);
    const pendingList = resultsOf(listed)['approvals'] as Array<Record<string, unknown>>;
    assert.deepEqual(pendingList.map((record) => record['approvalId']), ['a1']);
    assert.equal(pendingList[0]?.['remindedAt'], new Date(BASE_MS + 6_000).toISOString());

    clockMs = BASE_MS + 10_000;
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a1/approve', {}),
      409,
      'E_SNAPSHOT_APPROVAL_STATE',
    );
    const expiredSweep = await call(started.base, 'POST', '/snapshots/approvals/sweep', {});
    assertOk(expiredSweep);
    assert.deepEqual(resultsOf(expiredSweep)['expired'], ['a1']);
    assert.deepEqual(resultsOf(expiredSweep)['reminders'], []);
    const expiredNotification = asRecord((resultsOf(expiredSweep)['notifications'] as unknown[])[0]);
    assert.equal(expiredNotification['event'], 'expired');
    assert.equal(expiredNotification['delivered'], true);
    const after = await call(started.base, 'GET', '/snapshots/approvals/a1');
    assertOk(after);
    assert.equal(approvalOf(after)['state'], 'expired');
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/a1/reject', {}),
      409,
      'E_SNAPSHOT_APPROVAL_STATE',
    );

    const otherSweep = await call(started.base, 'POST', '/snapshots/approvals/sweep', {}, {
      'x-nova-tenant': 'other',
    });
    assertOk(otherSweep);
    assert.deepEqual(resultsOf(otherSweep)['expired'], ['a2']);
    const otherRecord = await call(started.base, 'GET', '/snapshots/approvals/a2', undefined, {
      'x-nova-tenant': 'other',
    });
    assertOk(otherRecord);
    assert.equal(approvalOf(otherRecord)['state'], 'expired');

    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/sweep?dry=1', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/sweep', { dry: true }),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await started.close();
    await hook.close();
  }
});

test('snapshot approval listing supports operation search and cursor pagination', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const started = await startServer({
    registry,
    approvals: {
      operations: ['delete', 'recycle'],
      ttlMs: null,
      now: () => BASE_MS,
    },
  });
  try {
    await createTable(started.base, 'orders');
    const lsn = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn,
      chunks: 1,
    });
    assertOk(captured);
    const deleted = await call(started.base, 'DELETE', '/snapshots/s1', undefined, {
      'x-nova-principal': 'alice@acme',
    });
    assertOk(deleted, 202);
    assert.equal(approvalOf(deleted)['approvalId'], 'a1');
    for (const principal of ['bob@acme', 'carol@acme', 'bob@acme']) {
      const recycled = await call(
        started.base,
        'POST',
        '/snapshots/recycle',
        {},
        { 'x-nova-principal': principal },
      );
      assertOk(recycled, 202);
    }
    const rejected = await call(started.base, 'POST', '/snapshots/approvals/a4/reject', {
      reason: 'Rotate keys first',
    });
    assertOk(rejected);
    assert.equal(approvalOf(rejected)['state'], 'rejected');

    const idsOf = (result: HttpResult): string[] =>
      (resultsOf(result)['approvals'] as Array<Record<string, unknown>>).map((record) =>
        String(record['approvalId']),
      );

    const byOperation = await call(started.base, 'GET', '/snapshots/approvals?operation=delete');
    assertOk(byOperation);
    assert.deepEqual(idsOf(byOperation), ['a1']);
    assert.equal(resultsOf(byOperation)['nextBefore'], null);

    const byReason = await call(started.base, 'GET', '/snapshots/approvals?q=ROTATE');
    assertOk(byReason);
    assert.deepEqual(idsOf(byReason), ['a4']);
    const byRequester = await call(started.base, 'GET', '/snapshots/approvals?q=bob%40acme');
    assertOk(byRequester);
    assert.deepEqual(idsOf(byRequester), ['a2', 'a4']);

    const firstPage = await call(started.base, 'GET', '/snapshots/approvals?limit=2');
    assertOk(firstPage);
    assert.deepEqual(idsOf(firstPage), ['a3', 'a4']);
    assert.equal(resultsOf(firstPage)['nextBefore'], 'a3');
    const olderPage = await call(
      started.base,
      'GET',
      '/snapshots/approvals?limit=2&before=a3',
    );
    assertOk(olderPage);
    assert.deepEqual(idsOf(olderPage), ['a1', 'a2']);
    assert.equal(resultsOf(olderPage)['nextBefore'], null);
    const combined = await call(
      started.base,
      'GET',
      '/snapshots/approvals?operation=delete&limit=1&q=alice',
    );
    assertOk(combined);
    assert.deepEqual(idsOf(combined), ['a1']);
    assert.equal(resultsOf(combined)['nextBefore'], null);

    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?operation=bogus'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?q='),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', `/snapshots/approvals?q=${'x'.repeat(129)}`),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?before=x1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals?cursor=a1'),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await started.close();
  }
});

interface FlakyWebhook {
  readonly url: string;
  readonly received: WebhookRecord[];
  setStatus(status: number): void;
  close(): Promise<void>;
}

async function startFlakyWebhook(status: number): Promise<FlakyWebhook> {
  const received: WebhookRecord[] = [];
  let current = status;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(current).end(current === 200 ? 'ok' : 'failed');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${String(address.port)}/webhook`,
    received,
    setStatus(next: number): void {
      current = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}


interface GatedWebhook {
  readonly url: string;
  count(): number;
  respond(status: number): void;
  close(): Promise<void>;
}

async function startGatedWebhook(): Promise<GatedWebhook> {
  let received = 0;
  const pending: ServerResponse[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      received += 1;
      pending.push(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${String(address.port)}/webhook`,
    count: () => received,
    respond(status: number): void {
      const response = pending.shift();
      assert.ok(response !== undefined, 'no gated webhook request is pending');
      response.writeHead(status).end(status === 200 ? 'ok' : 'failed');
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function outboxDeliveriesOf(result: HttpResult): SnapshotApprovalOutboxEntry[] {
  return resultsOf(result)['deliveries'] as SnapshotApprovalOutboxEntry[];
}

async function waitFor(
  condition: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('condition was not met before the deadline');
}

test('snapshot approval outbox retries dead-letters replays and pages deliveries', async () => {
  const hook = await startFlakyWebhook(200);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['recycle'],
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
      outbox: { maxAttempts: 2, retryBaseMs: 1_000, retryMaxDelayMs: 5_000 },
      now: clock,
    },
  });
  try {
    const first = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(first, 202);
    const firstNotification = asRecord(resultsOf(first)['notification']);
    assert.equal(firstNotification['event'], 'requested');
    assert.equal(firstNotification['delivered'], true);
    assert.equal(firstNotification['attempts'], 1);
    assert.equal(firstNotification['status'], 200);
    assert.equal(hook.received.length, 1);
    const firstDigest = hook.received[0]!.headers['x-nova-delivery'];
    assert.match(String(firstDigest), /^[0-9a-f]{64}$/);

    const listed = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(listed);
    const firstPage = outboxDeliveriesOf(listed);
    assert.equal(firstPage.length, 1);
    assert.equal(firstPage[0]!.deliveryId, 'd1');
    assert.equal(firstPage[0]!.approvalId, 'a1');
    assert.equal(firstPage[0]!.event, 'requested');
    assert.equal(firstPage[0]!.state, 'delivered');
    assert.equal(firstPage[0]!.attempts, 1);
    assert.equal(firstPage[0]!.digest, firstDigest);
    assert.equal(firstPage[0]!.deliveredAt, new Date(BASE_MS).toISOString());
    assert.equal(resultsOf(listed)['nextBefore'], null);

    hook.setStatus(500);
    const second = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(second, 202);
    const secondNotification = asRecord(resultsOf(second)['notification']);
    assert.equal(secondNotification['event'], 'requested');
    assert.equal(secondNotification['delivered'], false);
    assert.equal(secondNotification['status'], 500);
    assert.equal(secondNotification['error'], 'HTTP 500');
    assert.equal(approvalOf(second)['approvalId'], 'a2');
    const pending = await call(started.base, 'GET', '/snapshots/approvals/outbox?state=pending');
    assertOk(pending);
    const pendingList = outboxDeliveriesOf(pending);
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0]!.deliveryId, 'd2');
    assert.equal(pendingList[0]!.attempts, 1);
    assert.equal(pendingList[0]!.nextAttemptAt, new Date(BASE_MS + 1_000).toISOString());
    assert.equal(pendingList[0]!.lastError, 'HTTP 500');
    const failedDigest = hook.received[1]!.headers['x-nova-delivery'];
    assert.equal(pendingList[0]!.digest, failedDigest);

    const paged = await call(started.base, 'GET', '/snapshots/approvals/outbox?limit=1');
    assertOk(paged);
    assert.deepEqual(outboxDeliveriesOf(paged).map((entry) => entry.deliveryId), ['d2']);
    assert.equal(resultsOf(paged)['nextBefore'], 'd2');
    const older = await call(started.base, 'GET', '/snapshots/approvals/outbox?limit=5&before=d2');
    assertOk(older);
    assert.deepEqual(outboxDeliveriesOf(older).map((entry) => entry.deliveryId), ['d1']);
    assert.equal(resultsOf(older)['nextBefore'], null);

    const earlyFlush = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(earlyFlush);
    assert.deepEqual(resultsOf(earlyFlush), { attempted: 0, delivered: 0, retried: 0, dead: 0 });
    clockMs = BASE_MS + 1_000;
    hook.setStatus(200);
    const flushed = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(flushed);
    assert.deepEqual(resultsOf(flushed), { attempted: 1, delivered: 1, retried: 0, dead: 0 });
    assert.equal(hook.received.length, 3);
    assert.equal(hook.received[2]!.headers['x-nova-delivery'], failedDigest);
    assert.equal(hook.received[2]!.body, hook.received[1]!.body);
    const deliveredSecond = await call(started.base, 'GET', '/snapshots/approvals/outbox?state=delivered');
    assertOk(deliveredSecond);
    const deliveredList = outboxDeliveriesOf(deliveredSecond);
    assert.deepEqual(deliveredList.map((entry) => entry.deliveryId), ['d1', 'd2']);
    assert.equal(deliveredList[1]!.attempts, 2);
    assert.equal(deliveredList[1]!.deliveredAt, new Date(BASE_MS + 1_000).toISOString());

    hook.setStatus(503);
    const third = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(third, 202);
    assert.equal(approvalOf(third)['approvalId'], 'a3');
    clockMs = BASE_MS + 2_000;
    const deadFlush = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(deadFlush);
    assert.deepEqual(resultsOf(deadFlush), { attempted: 1, delivered: 0, retried: 0, dead: 1 });
    const deadListed = await call(started.base, 'GET', '/snapshots/approvals/outbox?state=dead');
    assertOk(deadListed);
    const deadEntries = outboxDeliveriesOf(deadListed);
    assert.equal(deadEntries.length, 1);
    assert.equal(deadEntries[0]!.deliveryId, 'd3');
    assert.equal(deadEntries[0]!.attempts, 2);
    assert.equal(deadEntries[0]!.state, 'dead');
    assert.equal(deadEntries[0]!.lastStatus, 503);
    assert.equal(deadEntries[0]!.lastError, 'HTTP 503');
    assert.equal(deadEntries[0]!.nextAttemptAt, null);

    hook.setStatus(200);
    const deadDigest = hook.received[hook.received.length - 1]!.headers['x-nova-delivery'];
    const deadBody = hook.received[hook.received.length - 1]!.body;
    const replayed = await call(
      started.base,
      'POST',
      '/snapshots/approvals/outbox/d3/replay',
      {},
    );
    assertOk(replayed);
    const replayResults = resultsOf(replayed);
    const replayedDelivery = asRecord(replayResults['delivery']);
    assert.equal(replayedDelivery['deliveryId'], 'd3');
    assert.equal(replayedDelivery['state'], 'delivered');
    assert.equal(replayedDelivery['attempts'], 1);
    assert.equal(asRecord(replayResults['notification'])['delivered'], true);
    const replayRequest = hook.received[hook.received.length - 1]!;
    assert.equal(replayRequest.headers['x-nova-delivery'], deadDigest);
    assert.equal(replayRequest.body, deadBody);

    const replayAgain = await call(started.base, 'POST', '/snapshots/approvals/outbox/d3/replay', {});
    assertOk(replayAgain);
    assert.equal(asRecord(resultsOf(replayAgain)['delivery'])['state'], 'delivered');

    hook.setStatus(500);
    const fourth = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(fourth, 202);
    assert.equal(approvalOf(fourth)['approvalId'], 'a4');
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/outbox/d4/replay', {}),
      409,
      'E_SNAPSHOT_APPROVAL_OUTBOX_STATE',
    );

    await createTenant(started.base, 'other');
    const otherList = await call(started.base, 'GET', '/snapshots/approvals/outbox', undefined, {
      'x-nova-tenant': 'other',
    });
    assertOk(otherList);
    assert.deepEqual(outboxDeliveriesOf(otherList), []);
    const otherFlush = await call(
      started.base,
      'POST',
      '/snapshots/approvals/outbox/flush',
      {},
      { 'x-nova-tenant': 'other' },
    );
    assertOk(otherFlush);
    assert.deepEqual(resultsOf(otherFlush), { attempted: 0, delivered: 0, retried: 0, dead: 0 });
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/outbox/d4/replay', {}, {
        'x-nova-tenant': 'other',
      }),
      404,
      'E_NOT_FOUND',
    );
    clockMs = BASE_MS + 3_000;
    hook.setStatus(200);
    const defaultFlush = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(defaultFlush);
    assert.deepEqual(resultsOf(defaultFlush), { attempted: 1, delivered: 1, retried: 0, dead: 0 });

    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox?state=bogus'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox?limit=0'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox?limit=257'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox?limit=abc'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox?before=x1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox?q=requested'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/outbox/flush?dry=1', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', { dry: true }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/outbox/x1/replay', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/outbox/d99/replay', {}),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/outbox/d3/replay', { extra: 1 }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'POST', '/snapshots/approvals/outbox/d3/replay?force=1', {}),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await started.close();
    await hook.close();
  }
});

test('snapshot approval outbox endpoints stay inert without the outbox policy', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const plain = await startServer({ registry });
  try {
    const listed = await call(plain.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(listed);
    assert.deepEqual(resultsOf(listed), { deliveries: [], nextBefore: null });
    const flushed = await call(plain.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(flushed);
    assert.deepEqual(resultsOf(flushed), { attempted: 0, delivered: 0, retried: 0, dead: 0 });
    assertProblem(
      await call(plain.base, 'POST', '/snapshots/approvals/outbox/d1/replay', {}),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(plain.base, 'POST', '/snapshots/approvals/outbox/x1/replay', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(plain.base, 'GET', '/snapshots/approvals/outbox?state=bogus'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(plain.base, 'POST', '/snapshots/approvals/outbox/flush', { dry: true }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(plain.base, 'GET', '/snapshots/approvals/outbox?limit=0'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(plain.base, 'GET', '/snapshots/approvals/outbox?priority=urgent'),
      400,
      'E_VALIDATION_FAILED',
    );
    const plainPolicy = await call(plain.base, 'GET', '/snapshots/approvals/outbox/policy');
    assertOk(plainPolicy);
    assert.deepEqual(resultsOf(plainPolicy), {
      enabled: false,
      deliveryTtlMs: null,
      eventPriorities: null,
    });
  } finally {
    await plain.close();
  }

  const hook = await startWebhook(200);
  const registryInline = new ObjectStoreRegistry([registration(new InMemoryStorageBackend())]);
  const inline = await startServer({
    registry: registryInline,
    approvals: {
      operations: ['recycle'],
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
    },
  });
  try {
    const gated = await call(inline.base, 'POST', '/snapshots/recycle', {});
    assertOk(gated, 202);
    assert.equal(approvalOf(gated)['approvalId'], 'a1');
    assert.equal(asRecord(resultsOf(gated)['notification'])['delivered'], true);
    assert.equal(hook.received.length, 1);
    const listed = await call(inline.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(listed);
    assert.deepEqual(outboxDeliveriesOf(listed), []);
    const flushed = await call(inline.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(flushed);
    assert.deepEqual(resultsOf(flushed), { attempted: 0, delivered: 0, retried: 0, dead: 0 });
    assertProblem(
      await call(inline.base, 'POST', '/snapshots/approvals/outbox/d1/replay', {}),
      404,
      'E_NOT_FOUND',
    );
    const scheduler = await call(inline.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(scheduler);
    assert.deepEqual(resultsOf(scheduler), {
      autoFlushMs: null,
      runs: 0,
      running: false,
      inFlight: [],
      lastRunAt: null,
      lastResult: null,
      lastError: null,
      breakers: [],
      concurrency: [],
    });
    const metrics = await call(inline.base, 'GET', '/snapshots/approvals/outbox/metrics');
    assertOk(metrics);
    assert.deepEqual(resultsOf(metrics), {
      total: 0,
      pending: 0,
      delivered: 0,
      dead: 0,
      expired: 0,
      due: 0,
      inFlight: 0,
      latency: null,
      oldestPendingAgeMs: null,
    });
    const inlinePolicy = await call(inline.base, 'GET', '/snapshots/approvals/outbox/policy');
    assertOk(inlinePolicy);
    assert.deepEqual(resultsOf(inlinePolicy), {
      enabled: false,
      deliveryTtlMs: null,
      eventPriorities: null,
    });
  } finally {
    await inline.close();
    await hook.close();
  }
});

test('snapshot approval outbox write failures keep approvals working and retries survive restart', async () => {
  const hook = await startFlakyWebhook(500);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-approvals-outbox-'));
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const approvals: SnapshotApprovalsOptions = {
    operations: ['recycle'],
    notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
    outbox: { maxAttempts: 2, retryBaseMs: 1_000, retryMaxDelayMs: 5_000 },
    now: clock,
  };
  let started: TestServer | null = null;
  try {
    started = await startServer({ registry, root, clock, approvals, keep: true });
    mkdirSync(join(root, `${SNAPSHOT_APPROVAL_OUTBOX_FILE}.tmp`));
    const blocked = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(blocked, 202);
    assert.equal(approvalOf(blocked)['approvalId'], 'a1');
    const blockedNotification = asRecord(resultsOf(blocked)['notification']);
    assert.equal(blockedNotification['event'], 'requested');
    assert.equal(blockedNotification['delivered'], false);
    assert.equal(blockedNotification['attempts'], 0);
    assert.equal(blockedNotification['status'], null);
    assert.match(String(blockedNotification['error']), /outbox state could not be persisted/);
    assert.equal(hook.received.length, 0);
    const emptyOutbox = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(emptyOutbox);
    assert.deepEqual(outboxDeliveriesOf(emptyOutbox), []);
    assert.equal(approvalOf(await call(started.base, 'GET', '/snapshots/approvals/a1'))['state'], 'pending');
    rmSync(join(root, `${SNAPSHOT_APPROVAL_OUTBOX_FILE}.tmp`), { recursive: true, force: true });

    const gated = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(gated, 202);
    assert.equal(approvalOf(gated)['approvalId'], 'a2');
    const pendingNotification = asRecord(resultsOf(gated)['notification']);
    assert.equal(pendingNotification['delivered'], false);
    assert.equal(pendingNotification['attempts'], 1);
    assert.equal(pendingNotification['status'], 500);
    const pendingList = await call(started.base, 'GET', '/snapshots/approvals/outbox?state=pending');
    assertOk(pendingList);
    const pendingEntries = outboxDeliveriesOf(pendingList);
    assert.equal(pendingEntries.length, 1);
    assert.equal(pendingEntries[0]!.deliveryId, 'd1');
    assert.equal(pendingEntries[0]!.approvalId, 'a2');
    assert.equal(pendingEntries[0]!.attempts, 1);
    assert.equal(pendingEntries[0]!.nextAttemptAt, new Date(BASE_MS + 1_000).toISOString());
    await started.closeKeep();
    started = null;

    clockMs = BASE_MS + 1_000;
    hook.setStatus(200);
    started = await startServer({ registry, root, clock, approvals, keep: true });
    const reloaded = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(reloaded);
    assert.deepEqual(outboxDeliveriesOf(reloaded).map((entry) => entry.deliveryId), ['d1']);
    const flushed = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(flushed);
    assert.deepEqual(resultsOf(flushed), { attempted: 1, delivered: 1, retried: 0, dead: 0 });
    assert.equal(hook.received.length, 2);
    assert.equal(hook.received[1]!.headers['x-nova-delivery'], hook.received[0]!.headers['x-nova-delivery']);
    assert.equal(hook.received[1]!.body, hook.received[0]!.body);
    const after = await call(started.base, 'GET', '/snapshots/approvals/outbox?state=delivered');
    assertOk(after);
    assert.equal(outboxDeliveriesOf(after)[0]!.attempts, 2);
    await started.closeKeep();
    started = null;
  } finally {
    if (started !== null) await started.closeKeep().catch(() => undefined);
    await hook.close();
    rmSync(root, { recursive: true, force: true });
  }
});


test('snapshot approval outbox auto flush retries due deliveries and reports scheduler status', async () => {
  const hook = await startFlakyWebhook(500);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['recycle'],
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
      outbox: {
        maxAttempts: 3,
        retryBaseMs: 100,
        retryMaxDelayMs: 500,
        autoFlushMs: 50,
        retryJitterPercent: 0,
      },
      now: clock,
    },
  });
  try {
    const first = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(first, 202);
    assert.equal(asRecord(resultsOf(first)['notification'])['delivered'], false);
    assert.equal(hook.received.length, 1);
    const listed = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(listed);
    assert.equal(outboxDeliveriesOf(listed)[0]!.state, 'pending');
    assert.equal(outboxDeliveriesOf(listed)[0]!.nextAttemptAt, new Date(BASE_MS + 100).toISOString());

    clockMs = BASE_MS + 100;
    hook.setStatus(200);
    await waitFor(async () => {
      const polled = await call(started.base, 'GET', '/snapshots/approvals/outbox');
      return outboxDeliveriesOf(polled)[0]?.state === 'delivered';
    });
    const delivered = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(delivered);
    const entry = outboxDeliveriesOf(delivered)[0]!;
    assert.equal(entry.attempts, 2);
    assert.equal(entry.deliveredAt, new Date(BASE_MS + 100).toISOString());
    assert.equal(hook.received.length, 2);

    const scheduler = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(scheduler);
    const state = resultsOf(scheduler);
    assert.equal(state['autoFlushMs'], 50);
    assert.ok(typeof state['runs'] === 'number' && (state['runs'] as number) >= 1);
    assert.equal(state['lastRunAt'], new Date(BASE_MS + 100).toISOString());
    assert.equal(state['lastError'], null);
    const lastResult = asRecord(state['lastResult'] ?? null);
    for (const key of ['attempted', 'delivered', 'retried', 'dead']) {
      assert.equal(typeof lastResult[key], 'number');
    }
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler?limit=1'),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await started.close();
    await hook.close();
  }
});

test('snapshot approval outbox auto flush records scheduler errors and keeps approvals working', async () => {
  const hook = await startFlakyWebhook(500);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-snapshot-approvals-scheduler-'));
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    root,
    clock,
    keep: true,
    approvals: {
      operations: ['recycle'],
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
      outbox: {
        maxAttempts: 3,
        retryBaseMs: 100,
        retryMaxDelayMs: 500,
        autoFlushMs: 50,
        retryJitterPercent: 0,
      },
      now: clock,
    },
  });
  try {
    const gated = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(gated, 202);
    // Block the next outbox persistence so the scheduled flush records an error.
    mkdirSync(join(root, `${SNAPSHOT_APPROVAL_OUTBOX_FILE}.tmp`));
    clockMs = BASE_MS + 100;
    await waitFor(async () => {
      const polled = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
      return typeof resultsOf(polled)['lastError'] === 'string';
    });
    const scheduler = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(scheduler);
    const state = resultsOf(scheduler);
    assert.equal(state['autoFlushMs'], 50);
    assert.ok((state['runs'] as number) >= 1);
    assert.match(String(state['lastError']), /could not be persisted/);
    // Approval decisions still succeed while delivery bookkeeping is blocked.
    const approval = approvalOf(gated);
    const approved = await call(
      started.base,
      'POST',
      `/snapshots/approvals/${String(approval['approvalId'])}/approve`,
      {},
    );
    assertOk(approved);
    assert.equal(approvalOf(approved)['state'], 'completed');
  } finally {
    await started.closeKeep();
    await hook.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot approval outbox routes multiple webhook endpoints and exposes breakers', async () => {
  const healthy = await startWebhook(200);
  const flaky = await startFlakyWebhook(500);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['recycle'],
      notify: {
        timeoutMs: 2_000,
        maxAttempts: 1,
        endpoints: [
          { id: 'audit', url: healthy.url, events: ['requested'] },
          { id: 'ops', url: flaky.url },
        ],
      },
      outbox: {
        maxAttempts: 4,
        retryBaseMs: 100,
        retryMaxDelayMs: 500,
        breakerFailureThreshold: 1,
        breakerCooldownMs: 5_000, claimLeaseMs: 60_000,
      },
      now: clock,
    },
  });
  try {
    const gated = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(gated, 202);
    assert.equal(asRecord(resultsOf(gated)['notification'])['delivered'], true);
    assert.equal(healthy.received.length, 1);
    assert.equal(flaky.received.length, 1);
    const listed = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(listed);
    const deliveries = outboxDeliveriesOf(listed);
    assert.deepEqual(
      deliveries.map((entry) => entry.endpointId),
      ['audit', 'ops'],
    );
    assert.equal(deliveries[0]!.state, 'delivered');
    assert.equal(deliveries[1]!.state, 'pending');

    const scheduler = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(scheduler);
    assert.deepEqual(resultsOf(scheduler)['breakers'], [
      { endpointId: 'audit', consecutiveFailures: 0, openUntil: null, blocked: false },
      {
        endpointId: 'ops',
        consecutiveFailures: 1,
        openUntil: new Date(BASE_MS + 5_000).toISOString(),
        blocked: true,
      },
    ]);
    assert.deepEqual(resultsOf(scheduler)['concurrency'], [
      { endpointId: 'audit', maxConcurrent: 4, inFlight: 0 },
      { endpointId: 'ops', maxConcurrent: 4, inFlight: 0 },
    ]);
    clockMs = BASE_MS + 100;
    const blockedFlush = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(blockedFlush);
    assert.deepEqual(resultsOf(blockedFlush), { attempted: 0, delivered: 0, retried: 0, dead: 0 });
    assert.equal(flaky.received.length, 1);

    clockMs = BASE_MS + 5_000;
    const probe = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(probe);
    assert.deepEqual(resultsOf(probe), { attempted: 1, delivered: 0, retried: 1, dead: 0 });
    assert.equal(flaky.received.length, 2);
    const reopened = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    const reopenedBreakers = resultsOf(reopened)['breakers'] as Record<string, unknown>[];
    assert.equal(reopenedBreakers[1]!['consecutiveFailures'], 2);
    assert.equal(reopenedBreakers[1]!['blocked'], true);
    assert.equal(reopenedBreakers[1]!['openUntil'], new Date(BASE_MS + 10_000).toISOString());

    flaky.setStatus(200);
    clockMs = BASE_MS + 10_000;
    const recovered = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(recovered);
    assert.deepEqual(resultsOf(recovered), { attempted: 1, delivered: 1, retried: 0, dead: 0 });
    const closed = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    const closedBreakers = resultsOf(closed)['breakers'] as Record<string, unknown>[];
    assert.deepEqual(closedBreakers[1], {
      endpointId: 'ops',
      consecutiveFailures: 0,
      openUntil: null,
      blocked: false,
    });
  } finally {
    await started.close();
    await healthy.close();
    await flaky.close();
  }
});

test('snapshot approval outbox serializes scheduled flushes and exposes delivery metrics', async () => {
  const hook = await startGatedWebhook();
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['recycle'],
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
      outbox: {
        maxAttempts: 3,
        retryBaseMs: 100,
        retryMaxDelayMs: 500,
        autoFlushMs: 50,
        retryJitterPercent: 0,
      },
      now: clock,
    },
  });
  try {
    const gatedPromise = call(started.base, 'POST', '/snapshots/recycle', {});
    await waitFor(() => hook.count() === 1);
    const heldNotification = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(heldNotification);
    assert.deepEqual(resultsOf(heldNotification)['inFlight'], ['d1']);
    hook.respond(500);
    const gated = await gatedPromise;
    assertOk(gated, 202);
    const notification = asRecord(resultsOf(gated)['notification']);
    assert.equal(notification['delivered'], false);
    assert.equal(notification['attempts'], 1);
    const pending = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(pending);
    assert.equal(outboxDeliveriesOf(pending)[0]!.state, 'pending');
    assert.equal(outboxDeliveriesOf(pending)[0]!.nextAttemptAt, new Date(BASE_MS + 100).toISOString());

    clockMs = BASE_MS + 100;
    await waitFor(() => hook.count() === 2);
    await waitFor(async () => {
      const polled = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
      const state = resultsOf(polled);
      return (
        state['running'] === true &&
        Array.isArray(state['inFlight']) &&
        (state['inFlight'] as string[]).includes('d1')
      );
    });
    const blocked = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(blocked);
    const runsWhileBlocked = resultsOf(blocked)['runs'] as number;
    await new Promise<void>((resolve) => setTimeout(resolve, 180));
    const stillBlocked = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(stillBlocked);
    assert.equal(resultsOf(stillBlocked)['running'], true);
    assert.equal(resultsOf(stillBlocked)['runs'], runsWhileBlocked);
    assert.deepEqual(resultsOf(stillBlocked)['inFlight'], ['d1']);
    const pendingMetrics = await call(started.base, 'GET', '/snapshots/approvals/outbox/metrics');
    assertOk(pendingMetrics);
    assert.deepEqual(resultsOf(pendingMetrics), {
      total: 1,
      pending: 1,
      delivered: 0,
      dead: 0,
      expired: 0,
      due: 1,
      inFlight: 1,
      latency: null,
      oldestPendingAgeMs: 100,
    });

    hook.respond(200);
    await waitFor(async () => {
      const polled = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
      const state = resultsOf(polled);
      return (
        state['running'] === false &&
        Array.isArray(state['inFlight']) &&
        (state['inFlight'] as string[]).length === 0
      );
    });
    const settled = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(settled);
    assert.equal(outboxDeliveriesOf(settled)[0]!.state, 'delivered');
    assert.equal(outboxDeliveriesOf(settled)[0]!.attempts, 2);
    assert.equal(hook.count(), 2);
    const metrics = await call(started.base, 'GET', '/snapshots/approvals/outbox/metrics');
    assertOk(metrics);
    assert.deepEqual(resultsOf(metrics), {
      total: 1,
      pending: 0,
      delivered: 1,
      dead: 0,
      expired: 0,
      due: 0,
      inFlight: 0,
      latency: { minMs: 100, maxMs: 100, averageMs: 100 },
      oldestPendingAgeMs: null,
    });
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox/metrics?limit=1'),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await started.close();
    await hook.close();
  }
});


test('snapshot approval webhook delivery stays off the approval lock and enforces endpoint concurrency', async () => {
  const hook = await startGatedWebhook();
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['recycle'],
      notify: {
        timeoutMs: 2_000,
        maxAttempts: 1,
        endpoints: [{ id: 'ops', url: hook.url, maxConcurrent: 1 }],
      },
      outbox: {
        maxAttempts: 3,
        retryBaseMs: 100,
        retryMaxDelayMs: 500,
        // The timer interval is kept far above the test lifetime: delivery
        // attempts are driven explicitly below so no wall-clock tick can land
        // between a failed attempt and a simulated clock advance.
        autoFlushMs: 3_600_000,
        retryJitterPercent: 0,
      },
      now: clock,
    },
  });
  try {
    const gatedPromise = call(started.base, 'POST', '/snapshots/recycle', {});
    await waitFor(() => hook.count() === 1);
    const held = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(held);
    assert.deepEqual(resultsOf(held)['inFlight'], ['d1']);
    assert.deepEqual(resultsOf(held)['concurrency'], [
      { endpointId: 'ops', maxConcurrent: 1, inFlight: 1 },
    ]);

    // A second approval decision resolves while the first webhook is still
    // gated: the ledger lock is released before the network attempt, and the
    // busy endpoint defers the second delivery instead of sending it.
    const second = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(second, 202);
    assert.equal(asRecord(resultsOf(second)['approval'])['approvalId'], 'a2');
    assert.deepEqual(resultsOf(second)['notification'], {
      event: 'requested',
      delivered: false,
      attempts: 0,
      status: null,
      error: 'endpoint ops concurrency limit reached',
    });
    assert.equal(hook.count(), 1);

    // A reject decision also proceeds while the endpoint is saturated.
    const rejected = await call(started.base, 'POST', '/snapshots/approvals/a2/reject', {
      reason: 'redundant',
    });
    assertOk(rejected);
    assert.equal(asRecord(resultsOf(rejected)['approval'])['state'], 'rejected');
    assert.deepEqual(resultsOf(rejected)['notification'], {
      event: 'rejected',
      delivered: false,
      attempts: 0,
      status: null,
      error: 'endpoint ops concurrency limit reached',
    });
    assert.equal(hook.count(), 1);

    // A flush skips the claimed delivery and the saturated endpoint.
    const skipped = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(skipped);
    assert.deepEqual(resultsOf(skipped), { attempted: 0, delivered: 0, retried: 0, dead: 0 });
    const saturated = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(saturated);
    assert.equal(resultsOf(saturated)['running'], false);
    assert.deepEqual(resultsOf(saturated)['concurrency'], [
      { endpointId: 'ops', maxConcurrent: 1, inFlight: 1 },
    ]);
    assert.equal(hook.count(), 1);
    const pending = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(pending);
    assert.deepEqual(
      outboxDeliveriesOf(pending).map((entry) => [entry.deliveryId, entry.state]),
      [
        ['d1', 'pending'],
        ['d2', 'pending'],
        ['d3', 'pending'],
      ],
    );
    const metrics = await call(started.base, 'GET', '/snapshots/approvals/outbox/metrics');
    assertOk(metrics);
    assert.deepEqual(resultsOf(metrics), {
      total: 3,
      pending: 3,
      delivered: 0,
      dead: 0,
      expired: 0,
      due: 3,
      inFlight: 1,
      latency: null,
      oldestPendingAgeMs: 0,
    });

    hook.respond(500);
    const first = await gatedPromise;
    assertOk(first, 202);
    assert.equal(asRecord(resultsOf(first)['notification'])['delivered'], false);
    assert.equal(asRecord(resultsOf(first)['notification'])['attempts'], 1);
    const retried = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(retried);
    assert.equal(outboxDeliveriesOf(retried)[0]!.nextAttemptAt, new Date(BASE_MS + 100).toISOString());

    // Once the slot frees up one flush delivers d1, d2 and d3 in delivery
    // order, one gated attempt at a time.
    clockMs = BASE_MS + 100;
    const flushPromise = call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    for (let index = 0; index < 3; index += 1) {
      await waitFor(() => hook.count() === 2 + index);
      if (index === 0) {
        const draining = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
        assertOk(draining);
        assert.deepEqual(resultsOf(draining)['inFlight'], ['d1']);
        assert.deepEqual(resultsOf(draining)['concurrency'], [
          { endpointId: 'ops', maxConcurrent: 1, inFlight: 1 },
        ]);
      }
      hook.respond(200);
    }
    const flushed = await flushPromise;
    assertOk(flushed);
    assert.deepEqual(resultsOf(flushed), { attempted: 3, delivered: 3, retried: 0, dead: 0 });
    await waitFor(async () => {
      const polled = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
      const state = resultsOf(polled);
      return Array.isArray(state['inFlight']) && state['inFlight'].length === 0;
    });
    const settled = await call(started.base, 'GET', '/snapshots/approvals/outbox');
    assertOk(settled);
    assert.deepEqual(
      outboxDeliveriesOf(settled).map((entry) => [entry.deliveryId, entry.state, entry.attempts]),
      [
        ['d1', 'delivered', 2],
        ['d2', 'delivered', 1],
        ['d3', 'delivered', 1],
      ],
    );
    const done = await call(started.base, 'GET', '/snapshots/approvals/outbox/metrics');
    assertOk(done);
    assert.deepEqual(resultsOf(done), {
      total: 3,
      pending: 0,
      delivered: 3,
      dead: 0,
      expired: 0,
      due: 0,
      inFlight: 0,
      latency: { minMs: 100, maxMs: 100, averageMs: 100 },
      oldestPendingAgeMs: null,
    });
    const drained = await call(started.base, 'GET', '/snapshots/approvals/outbox/scheduler');
    assertOk(drained);
    assert.deepEqual(resultsOf(drained)['concurrency'], [
      { endpointId: 'ops', maxConcurrent: 1, inFlight: 0 },
    ]);
    assert.equal(hook.count(), 4);
  } finally {
    await started.close();
    await hook.close();
  }
});

test('snapshot approval decisions require signed callbacks when configured', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const secret = 'callback-shared-secret-01';
  const maxSkewMs = 5_000;
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['delete'],
      ttlMs: null,
      approvers: ['ops@acme', 'lead@acme'],
      requiredApprovals: 2,
      callback: { secret, maxSkewMs },
      now: clock,
    },
  });
  const signHeaders = (
    action: 'approve' | 'reject',
    approvalId: string,
    principal: string,
    reason: string | null,
    timestamp: number,
  ): Record<string, string> => ({
    'x-nova-principal': principal,
    'x-nova-callback-timestamp': String(timestamp),
    'x-nova-callback-signature': signSnapshotApprovalCallback(secret, {
      action,
      approvalId,
      tenant: 'default',
      principal,
      reason,
      timestamp: String(timestamp),
    }),
  });
  try {
    const callback = await call(started.base, 'GET', '/snapshots/approvals/callback');
    assertOk(callback);
    assert.deepEqual(resultsOf(callback), {
      enabled: true,
      maxSkewMs,
      keyId: null,
      previousKeyIds: [],
      nonceTtlMs: null,
    });

    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    assertOk(
      await call(started.base, 'POST', '/snapshots', { table: 'orders', lsn: l1, chunks: 1 }),
    );
    const gated = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(gated, 202);
    assert.equal(approvalOf(gated)['approvalId'], 'a1');

    const unsigned = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      { 'x-nova-principal': 'ops@acme' },
    );
    assertProblem(unsigned, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const missingSignature = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      {
        'x-nova-principal': 'ops@acme',
        'x-nova-callback-timestamp': String(clockMs),
      },
    );
    assertProblem(missingSignature, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const expired = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      signHeaders('approve', 'a1', 'ops@acme', 'ok', clockMs - maxSkewMs - 1),
    );
    assertProblem(expired, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_EXPIRED');

    const tampered = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'changed' },
      signHeaders('approve', 'a1', 'ops@acme', 'ok', clockMs),
    );
    assertProblem(tampered, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const wrongAction = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      signHeaders('reject', 'a1', 'ops@acme', 'ok', clockMs),
    );
    assertProblem(wrongAction, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const opsSigned = signHeaders('approve', 'a1', 'ops@acme', 'ok', clockMs);
    const swapped = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      { ...opsSigned, 'x-nova-principal': 'lead@acme' },
    );
    assertProblem(swapped, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const first = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      signHeaders('approve', 'a1', 'ops@acme', 'ok', clockMs - maxSkewMs),
    );
    assertOk(first);
    const partial = approvalOf(first);
    assert.equal(partial['state'], 'pending');
    assert.equal((partial['votes'] as unknown[]).length, 1);

    const replay = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      signHeaders('approve', 'a1', 'ops@acme', 'ok', clockMs - maxSkewMs),
    );
    assertProblem(replay, 409, 'E_SNAPSHOT_APPROVAL_STATE');

    const second = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'second' },
      signHeaders('approve', 'a1', 'lead@acme', 'second', clockMs),
    );
    assertOk(second);
    assert.equal(approvalOf(second)['state'], 'completed');
    assertProblem(await call(started.base, 'GET', '/snapshots/s1'), 404, 'E_NOT_FOUND');

    const l2 = await seedRows(started.base, 'orders', [{ pk: 'b', value: { n: 2 } }]);
    assertOk(
      await call(started.base, 'POST', '/snapshots', { table: 'orders', lsn: l2, chunks: 1 }),
    );
    const gated2 = await call(started.base, 'DELETE', '/snapshots/s2');
    assertOk(gated2, 202);
    assert.equal(approvalOf(gated2)['approvalId'], 'a2');
    const rejected = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a2/reject',
      { reason: 'no' },
      signHeaders('reject', 'a2', 'ops@acme', 'no', clockMs + maxSkewMs),
    );
    assertOk(rejected);
    assert.equal(approvalOf(rejected)['state'], 'rejected');
    assertOk(await call(started.base, 'GET', '/snapshots/s2'));

    const open = await startServer({ registry, clock });
    try {
      const status = await call(open.base, 'GET', '/snapshots/approvals/callback');
      assertOk(status);
      assert.deepEqual(resultsOf(status), {
        enabled: false,
        maxSkewMs: null,
        keyId: null,
        previousKeyIds: [],
        nonceTtlMs: null,
      });
    } finally {
      await open.close();
    }
  } finally {
    await started.close();
  }
});

test('snapshot approval outbox applies event priorities and delivery expiry', async () => {
  const hook = await startFlakyWebhook(500);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['recycle'],
      requiredApprovals: 2,
      approvers: ['ops@acme', 'lead@acme'],
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 4 },
      outbox: {
        maxAttempts: 4,
        retryBaseMs: 5_000,
        retryMaxDelayMs: 10_000,
        eventPriorities: { completed: 'high', reminder: 'low' },
        deliveryTtlMs: 1_000,
        breakerFailureThreshold: 4,
      },
      now: clock,
    },
  });
  const iso = (offsetMs: number): string => new Date(BASE_MS + offsetMs).toISOString();
  try {
    const policy = await call(started.base, 'GET', '/snapshots/approvals/outbox/policy');
    assertOk(policy);
    const policyResults = resultsOf(policy);
    assert.equal(policyResults['enabled'], true);
    assert.equal(policyResults['deliveryTtlMs'], 1_000);
    const priorities = asRecord(policyResults['eventPriorities']);
    assert.equal(priorities['completed'], 'high');
    assert.equal(priorities['reminder'], 'low');
    assert.equal(priorities['requested'], 'normal');
    assert.equal(priorities['voted'], 'normal');

    const gated = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(gated, 202);
    const approvalId = String(approvalOf(gated)['approvalId']);
    assertOk(
      await call(
        started.base,
        'POST',
        `/snapshots/approvals/${approvalId}/approve`,
        {},
        { 'x-nova-principal': 'ops@acme' },
      ),
    );
    const completed = await call(
      started.base,
      'POST',
      `/snapshots/approvals/${approvalId}/approve`,
      {},
      { 'x-nova-principal': 'lead@acme' },
    );
    assertOk(completed);
    assert.equal(approvalOf(completed)['state'], 'completed');

    const listed = await call(started.base, 'GET', '/snapshots/approvals/outbox?state=pending');
    assertOk(listed);
    const deliveries = outboxDeliveriesOf(listed);
    assert.deepEqual(
      deliveries.map((entry) => [
        entry.deliveryId,
        entry.event,
        entry.priority,
        entry.state,
        entry.expiresAt,
        entry.expiredAt,
      ]),
      [
        ['d1', 'requested', 'normal', 'pending', iso(1_000), null],
        ['d2', 'voted', 'normal', 'pending', iso(1_000), null],
        ['d3', 'completed', 'high', 'pending', iso(1_000), null],
      ],
    );
    const high = await call(started.base, 'GET', '/snapshots/approvals/outbox?priority=high');
    assertOk(high);
    assert.deepEqual(
      outboxDeliveriesOf(high).map((entry) => entry.deliveryId),
      ['d3'],
    );
    const normal = await call(started.base, 'GET', '/snapshots/approvals/outbox?priority=normal');
    assertOk(normal);
    assert.deepEqual(
      outboxDeliveriesOf(normal).map((entry) => entry.deliveryId),
      ['d1', 'd2'],
    );
    const low = await call(started.base, 'GET', '/snapshots/approvals/outbox?priority=low');
    assertOk(low);
    assert.deepEqual(outboxDeliveriesOf(low), []);
    assertProblem(
      await call(started.base, 'GET', '/snapshots/approvals/outbox?priority=urgent'),
      400,
      'E_VALIDATION_FAILED',
    );

    clockMs = BASE_MS + 1_000;
    const expired = await call(started.base, 'GET', '/snapshots/approvals/outbox?state=expired');
    assertOk(expired);
    const expiredEntries = outboxDeliveriesOf(expired);
    assert.deepEqual(
      expiredEntries.map((entry) => [entry.deliveryId, entry.state, entry.expiredAt]),
      [
        ['d1', 'expired', iso(1_000)],
        ['d2', 'expired', iso(1_000)],
        ['d3', 'expired', iso(1_000)],
      ],
    );
    const metrics = await call(started.base, 'GET', '/snapshots/approvals/outbox/metrics');
    assertOk(metrics);
    assert.deepEqual(resultsOf(metrics), {
      total: 3,
      pending: 0,
      delivered: 0,
      dead: 0,
      expired: 3,
      due: 0,
      inFlight: 0,
      latency: null,
      oldestPendingAgeMs: null,
    });
    const flushed = await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {});
    assertOk(flushed);
    assert.deepEqual(resultsOf(flushed), { attempted: 0, delivered: 0, retried: 0, dead: 0 });
    assert.equal(hook.received.length, 3);

    hook.setStatus(200);
    const replayed = await call(started.base, 'POST', '/snapshots/approvals/outbox/d1/replay', {});
    assertOk(replayed);
    const replayedResults = resultsOf(replayed);
    const delivery = asRecord(replayedResults['delivery']);
    assert.equal(delivery['state'], 'delivered');
    assert.equal(delivery['priority'], 'normal');
    assert.equal(delivery['expiredAt'], null);
    assert.equal(delivery['expiresAt'], iso(2_000));
    assert.equal(asRecord(replayedResults['notification'])['delivered'], true);
    assert.equal(hook.received.length, 4);
  } finally {
    await started.close();
    await hook.close();
  }
});

test('snapshot approval callbacks rotate keys and reject replayed nonces', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const primarySecret = 'callback-primary-secret-01';
  const previousSecret = 'callback-previous-secret-1';
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['delete'],
      ttlMs: null,
      approvers: ['ops@acme'],
      callback: {
        secret: primarySecret,
        keyId: 'k2',
        previousKeys: [{ keyId: 'k1', secret: previousSecret }],
        maxSkewMs: 5_000,
        nonceTtlMs: 60_000,
      },
      now: clock,
    },
  });
  const signHeaders = (
    action: 'approve' | 'reject',
    approvalId: string,
    principal: string,
    reason: string | null,
    keyId: string | null,
    nonce: string | null,
    secret: string,
    at = clockMs,
  ): Record<string, string> => ({
    'x-nova-principal': principal,
    ...(keyId === null ? {} : { 'x-nova-callback-key-id': keyId }),
    ...(nonce === null ? {} : { 'x-nova-callback-nonce': nonce }),
    'x-nova-callback-timestamp': String(at),
    'x-nova-callback-signature': signSnapshotApprovalCallback(secret, {
      action,
      approvalId,
      tenant: 'default',
      principal,
      reason,
      timestamp: String(at),
      keyId,
      nonce,
    }),
  });
  try {
    const callback = await call(started.base, 'GET', '/snapshots/approvals/callback');
    assertOk(callback);
    assert.deepEqual(resultsOf(callback), {
      enabled: true,
      maxSkewMs: 5_000,
      keyId: 'k2',
      previousKeyIds: ['k1'],
      nonceTtlMs: 60_000,
    });
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    assertOk(
      await call(started.base, 'POST', '/snapshots', { table: 'orders', lsn: l1, chunks: 1 }),
    );
    const first = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(first, 202);
    assert.equal(approvalOf(first)['approvalId'], 'a1');

    const missingNonce = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      signHeaders('approve', 'a1', 'ops@acme', 'ok', 'k2', null, primarySecret),
    );
    assertProblem(missingNonce, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const malformedNonce = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      signHeaders('approve', 'a1', 'ops@acme', 'ok', 'k2', 'short', primarySecret),
    );
    assertProblem(malformedNonce, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const unknownKey = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      signHeaders('approve', 'a1', 'ops@acme', 'ok', 'k9', 'nonce-unknown-01', previousSecret),
    );
    assertProblem(unknownKey, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const wrongSecret = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      signHeaders('approve', 'a1', 'ops@acme', 'ok', 'k2', 'nonce-wrong-0001', previousSecret),
    );
    assertProblem(wrongSecret, 401, 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID');

    const previousKeyHeaders = signHeaders(
      'approve',
      'a1',
      'ops@acme',
      'ok',
      'k1',
      'nonce-old-00001',
      previousSecret,
    );
    const approved = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      previousKeyHeaders,
    );
    assertOk(approved);
    assert.equal(approvalOf(approved)['state'], 'completed');
    const replayedApprove = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      { reason: 'ok' },
      previousKeyHeaders,
    );
    assertProblem(replayedApprove, 409, 'E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED');

    const l2 = await seedRows(started.base, 'orders', [{ pk: 'b', value: { n: 2 } }]);
    assertOk(
      await call(started.base, 'POST', '/snapshots', { table: 'orders', lsn: l2, chunks: 1 }),
    );
    const second = await call(started.base, 'DELETE', '/snapshots/s2');
    assertOk(second, 202);
    assert.equal(approvalOf(second)['approvalId'], 'a2');
    const rejectHeaders = signHeaders(
      'reject',
      'a2',
      'ops@acme',
      'nope',
      'k2',
      'nonce-new-00002',
      primarySecret,
    );
    const rejected = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a2/reject',
      { reason: 'nope' },
      rejectHeaders,
    );
    assertOk(rejected);
    assert.equal(approvalOf(rejected)['state'], 'rejected');
    const replayedReject = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a2/reject',
      { reason: 'nope' },
      rejectHeaders,
    );
    assertProblem(replayedReject, 409, 'E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED');

    // After the nonce window passes, the same nonce is accepted again and the
    // request reaches the approval state check instead of the replay guard.
    clockMs += 60_001;
    const expiredNonceReuse = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a2/reject',
      { reason: 'nope' },
      signHeaders('reject', 'a2', 'ops@acme', 'nope', 'k2', 'nonce-new-00002', primarySecret),
    );
    assertProblem(expiredNonceReuse, 409, 'E_SNAPSHOT_APPROVAL_STATE');
  } finally {
    await started.close();
  }
});
