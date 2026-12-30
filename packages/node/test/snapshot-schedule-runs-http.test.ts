import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { acquireExtensionLedgerLease } from '../src/http/extension-ledger-lease.ts';
import {
  SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY,
  SnapshotScheduleRunLeaseStore,
  snapshotScheduleRunLeaseFile,
  type SnapshotScheduleRunLeaseOptions,
} from '../src/http/snapshot-schedule-runs.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');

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
): Promise<HttpResult> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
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

function resultsOf(result: HttpResult): Record<string, unknown> {
  const json = result.json;
  assert.ok(json !== null);
  const results = json['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results));
  return results as Record<string, unknown>;
}

function assertOk(result: HttpResult, status = 200): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
}

class HookBackend implements IStorageBackend {
  readonly name = 'hook';
  readonly inner: InMemoryStorageBackend;
  onUpload: ((key: string) => Promise<void> | void) | null = null;

  constructor(inner: InMemoryStorageBackend) {
    this.inner = inner;
  }

  async upload(sourcePath: string, destKey: string): Promise<void> {
    if (this.onUpload !== null) await this.onUpload(destKey);
    await this.inner.upload(sourcePath, destKey);
  }

  download(sourceKey: string, destPath: string): Promise<void> {
    return this.inner.download(sourceKey, destPath);
  }

  list(prefix: string): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    return this.inner.list(prefix);
  }

  delete(key: string): Promise<void> {
    return this.inner.delete(key);
  }

  health(): Promise<{ ok: boolean; message?: string }> {
    return this.inner.health();
  }

  getUsageBytes(): Promise<number> {
    return this.inner.getUsageBytes();
  }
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

const TENANT_QUOTA = { concurrency: 8, rows: 100, bytes: 100_000 };

async function startServer(options: {
  clock: () => number;
  runLease: SnapshotScheduleRunLeaseOptions;
  backend: IStorageBackend;
}): Promise<{
  base: string;
  root: string;
  close(): Promise<void>;
}> {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-leases-'));
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false, tiers: S3_ARCHIVE_TIERS },
  });
  const server = createNovaServer(config, {
    objectStoreRegistry: new ObjectStoreRegistry([registration(options.backend)]),
    snapshotSchedules: {
      now: options.clock,
      autoTickMs: null,
      runLease: options.runLease,
    },
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    async close(): Promise<void> {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function seedOrders(base: string): Promise<void> {
  const created = await call(base, 'POST', '/tenants', {
    tenantId: 'default',
    displayName: 'default',
    quota: TENANT_QUOTA,
  });
  assert.ok(created.status === 201 || created.status === 409, JSON.stringify(created.json));
  const table = await call(base, 'POST', '/tables', {
    tableName: 'orders',
    key: { partitionKey: 'pk' },
  });
  assert.equal(table.status, 202, JSON.stringify(table.json));
  const rows = await call(base, 'POST', '/tables/orders/items', {
    items: [{ op: 'PUT', key: { partitionKey: 'a' }, value: { n: 1 } }],
  });
  assertOk(rows);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('ticks and manual runs defer to a run lease held by another node', async () => {
  const inner = new InMemoryStorageBackend();
  let clockMs = BASE_MS;
  const started = await startServer({
    clock: () => clockMs,
    runLease: { leaseMs: 60_000, heartbeatMs: 20_000, holderId: 'node-a' },
    backend: new HookBackend(inner),
  });
  try {
    await seedOrders(started.base);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
    });
    assertOk(created);
    const external = new SnapshotScheduleRunLeaseStore({
      directory: join(started.root, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY),
      holderId: 'node-b',
      leaseMs: 120_000,
      heartbeatMs: 20_000,
      now: () => clockMs,
    });
    const held = external.acquire('default', 'c1');
    assert.equal(held.acquired, true);
    clockMs = BASE_MS + 60_000;

    const tick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tick);
    assert.deepEqual(resultsOf(tick)['runs'], []);
    const deferred = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(deferred);
    assert.equal(resultsOf(deferred)['nextRunAt'], new Date(BASE_MS + 60_000).toISOString());
    assert.equal(resultsOf(deferred)['lastStatus'], 'pending');

    const manual = await call(started.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertProblem(manual, 409, 'E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS');
    assert.ok(JSON.stringify(manual.json).includes('node-b'));
    const jobs = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(jobs);
    assert.deepEqual(resultsOf(jobs)['jobs'], []);
    const events = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_skipped&limit=10',
    );
    assertOk(events);
    const skipped = resultsOf(events)['events'] as Record<string, unknown>[];
    assert.ok(skipped.some((event) => String(event['summary']).includes('node-b')));

    if (held.acquired) held.lease.release();
    const resumed = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(resumed);
    const runs = resultsOf(resumed)['runs'] as Record<string, unknown>[];
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!['status'], 'captured');
    assert.equal(runs[0]!['snapshotId'], 's1');
  } finally {
    await started.close();
  }
});

test('runs that lose their run lease discard captures and record no jobs', async () => {
  const inner = new InMemoryStorageBackend();
  const hook = new HookBackend(inner);
  let clockMs = BASE_MS;
  const started = await startServer({
    clock: () => clockMs,
    runLease: { leaseMs: 100, heartbeatMs: 10, holderId: 'node-a' },
    backend: hook,
  });
  try {
    await seedOrders(started.base);
    const leaseDirectory = join(started.root, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
    const steal = (scheduleId: string): void => {
      const file = snapshotScheduleRunLeaseFile(leaseDirectory, 'default', scheduleId);
      const outcome = acquireExtensionLedgerLease({
        file,
        holderId: 'node-b',
        leaseMs: 60_000,
        now: () => clockMs,
      });
      assert.equal(outcome.acquired, true);
    };

    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
    });
    assertOk(created);
    let releaseUpload: (() => void) | null = null;
    let uploadStarted: (() => void) | null = null;
    const startedUpload = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });
    let firstUpload = true;
    hook.onUpload = async () => {
      if (!firstUpload) return;
      firstUpload = false;
      await new Promise<void>((resolve) => {
        releaseUpload = resolve;
        uploadStarted!();
      });
    };
    const pending = call(started.base, 'POST', '/snapshots/schedules/c1/run', {});
    await startedUpload;
    clockMs = BASE_MS + 5_000;
    steal('c1');
    await sleep(150);
    hook.onUpload = null;
    releaseUpload!();
    const lost = await pending;
    assertProblem(lost, 500, 'E_SNAPSHOT_SCHEDULE_STATE_FAILED');
    assert.ok(JSON.stringify(lost.json).includes('lost its run lease'));
    const snapshots = await call(started.base, 'GET', '/snapshots');
    assertOk(snapshots);
    assert.deepEqual(resultsOf(snapshots)['snapshots'], []);
    const jobs = await call(started.base, 'GET', '/snapshots/schedules/c1/jobs?limit=10');
    assertOk(jobs);
    assert.deepEqual(resultsOf(jobs)['jobs'], []);

    const paused = await call(started.base, 'POST', '/snapshots/schedules/c1/pause', {});
    assertOk(paused);
    const second = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
    });
    assertOk(second);
    assert.equal(resultsOf(second)['scheduleId'], 'c2');
    const extraRow = await call(started.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'PUT', key: { partitionKey: 'b' }, value: { n: 2 } }],
    });
    assertOk(extraRow);
    let rejectUpload: ((error: Error) => void) | null = null;
    const failStarted = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });
    firstUpload = true;
    hook.onUpload = async () => {
      if (!firstUpload) return;
      firstUpload = false;
      await new Promise<void>((_resolve, reject) => {
        rejectUpload = reject;
        uploadStarted!();
      });
    };
    clockMs = BASE_MS + 65_000;
    const pendingTick = call(started.base, 'POST', '/snapshots/schedules/tick', {});
    await failStarted;
    clockMs = BASE_MS + 70_000;
    steal('c2');
    await sleep(150);
    hook.onUpload = null;
    rejectUpload!(new Error('boom'));
    const ticked = await pendingTick;
    assertOk(ticked);
    assert.deepEqual(resultsOf(ticked)['runs'], []);
    const afterSnapshots = await call(started.base, 'GET', '/snapshots');
    assertOk(afterSnapshots);
    assert.deepEqual(resultsOf(afterSnapshots)['snapshots'], []);
    const c2Jobs = await call(started.base, 'GET', '/snapshots/schedules/c2/jobs?limit=10');
    assertOk(c2Jobs);
    assert.deepEqual(resultsOf(c2Jobs)['jobs'], []);
    const skipped = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_skipped&limit=20',
    );
    assertOk(skipped);
    const summaries = (resultsOf(skipped)['events'] as Record<string, unknown>[]).map((event) =>
      String(event['summary']),
    );
    assert.ok(summaries.some((summary) => summary.includes('discarded snapshot s1')));
    assert.ok(summaries.some((summary) => summary.includes('before recording; result discarded')));
  } finally {
    await started.close();
  }
});
