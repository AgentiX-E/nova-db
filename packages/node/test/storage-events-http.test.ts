import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';
import type { SnapshotApprovalsOptions } from '../src/http/storage-snapshot-approvals.ts';
import { UPLOAD_PART_CHECKSUM_HEADER } from '../src/http/storage-uploads.ts';

const BASE_MS = Date.parse('2026-12-29T00:00:00.000Z');

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

interface SseFrame {
  readonly id: string | null;
  readonly event: string | null;
  readonly data: string | null;
}

interface StreamEvent {
  readonly eventId: string;
  readonly sequence: number;
  readonly type: string;
  readonly tenant: string;
  readonly at: string;
  readonly subjectId: string | null;
  readonly summary: string;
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

function assertOk(result: HttpResult, status = 200): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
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
  close(): Promise<void>;
}

async function startServer(options: {
  registry: ObjectStoreRegistry;
  clock?: () => number;
  approvals?: SnapshotApprovalsOptions;
  uploadsTtlMs?: number;
  root?: string;
  keepRoot?: boolean;
  limits?: Record<string, unknown>;
  storageEvents?: {
    capacity?: number;
    maxAgeMs?: number;
    maxBytes?: number;
    pruneIntervalMs?: number;
    queueMaxBytes?: number;
  };
}): Promise<TestServer> {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'novadb-storage-events-http-'));
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false, tiers: S3_ARCHIVE_TIERS },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  const server = createNovaServer(config, {
    objectStoreRegistry: options.registry,
    snapshotSchedules: {
      ...(options.clock === undefined ? {} : { now: options.clock }),
      autoTickMs: null,
    },
    ...(options.approvals === undefined ? {} : { snapshotApprovals: options.approvals }),
    ...(options.uploadsTtlMs === undefined
      ? {}
      : { storageUploads: { sessionTtlMs: options.uploadsTtlMs } }),
    ...(options.storageEvents === undefined ? {} : { storageEvents: options.storageEvents }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    async close(): Promise<void> {
      await server.close();
      if (options.keepRoot !== true) rmSync(root, { recursive: true, force: true });
    },
  };
}

async function createTenant(base: string, tenantId: string): Promise<void> {
  const created = await call(base, 'POST', '/tenants', {
    tenantId,
    displayName: tenantId,
    quota: { concurrency: 8, rows: 100, bytes: 100_000 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
}

async function createTable(
  base: string,
  name: string,
  lifecycleRule?: Record<string, number | boolean>,
  headers: Record<string, string> = {},
): Promise<void> {
  const response = await call(
    base,
    'POST',
    '/tables',
    {
      tableName: name,
      key: { partitionKey: 'pk' },
      ...(lifecycleRule === undefined ? {} : { lifecycleRule }),
    },
    headers,
  );
  assert.equal(response.status, 202, JSON.stringify(response.json));
}

async function seedRows(
  base: string,
  table: string,
  rows: ReadonlyArray<{ readonly pk: string; readonly value: unknown }>,
  headers: Record<string, string> = {},
): Promise<number> {
  const response = await call(
    base,
    'POST',
    `/tables/${table}/items`,
    {
      items: rows.map((row) => ({
        op: 'PUT',
        key: { partitionKey: row.pk },
        value: row.value,
      })),
    },
    headers,
  );
  assertOk(response);
  const applied = response.json?.['applied'];
  assert.equal(typeof applied, 'number');
  return applied as number;
}

async function currentLsn(base: string, table: string): Promise<number> {
  const response = await call(base, 'GET', `/tables/${table}`);
  assertOk(response);
  const applied = response.json?.['applied'];
  assert.equal(typeof applied, 'number');
  return applied as number;
}

function parseSseFrame(raw: string): SseFrame {
  let id: string | null = null;
  let event: string | null = null;
  let data: string | null = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('id: ')) id = line.slice(4);
    else if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data = line.slice(6);
  }
  return { id, event, data };
}

async function readAllFrames(response: Response): Promise<SseFrame[]> {
  assert.equal(response.status, 200);
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let buffer = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (raw.length > 0) frames.push(parseSseFrame(raw));
      index = buffer.indexOf('\n\n');
    }
  }
  return frames;
}

async function readFramesUntil(
  url: string,
  headers: Record<string, string>,
  stop: (frame: SseFrame) => boolean,
): Promise<SseFrame[]> {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  assert.equal(response.status, 200);
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (raw.length > 0) {
          const frame = parseSseFrame(raw);
          frames.push(frame);
          if (stop(frame)) {
            controller.abort();
            return frames;
          }
        }
        index = buffer.indexOf('\n\n');
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  }
  return frames;
}

function streamEvents(frames: readonly SseFrame[]): StreamEvent[] {
  return frames
    .filter((frame) => frame.event === 'storage' && frame.data !== null)
    .map((frame) => JSON.parse(frame.data!) as StreamEvent);
}

async function startWebhook(): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${String(address.port)}/webhook`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

class FlakyBackend extends InMemoryStorageBackend {
  failUploads = false;
  override async upload(sourcePath: string, destKey: string): Promise<void> {
    if (this.failUploads) throw new Error('upload unavailable');
    await super.upload(sourcePath, destKey);
  }
}

test('storage activity stream replays, streams live, resumes and rejects bad markers', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const started = await startServer({ registry });
  try {
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const s1 = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(s1);
    assertOk(await call(started.base, 'POST', '/snapshots/s1/verify'));
    assertOk(await call(started.base, 'POST', '/snapshots/s1/lock', { seconds: 300 }));

    const replayed = await fetch(`${started.base}/snapshots/events?limit=2&maxEvents=2`, {
      headers: { 'x-nova-tenant': 'default' },
    });
    assert.equal(replayed.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(replayed.headers.get('cache-control'), 'no-store');
    assert.equal(replayed.headers.get('x-nova-storage-stream'), 'sse');
    const replayFrames = await readAllFrames(replayed);
    const replayEvents = streamEvents(replayFrames);
    assert.deepEqual(
      replayEvents.map((event) => [event.eventId, event.type]),
      [
        ['storage-2', 'snapshot.verified'],
        ['storage-3', 'snapshot.locked'],
      ],
    );
    assert.equal(replayEvents[0]?.tenant, 'default');
    assert.equal(replayEvents[1]?.subjectId, 's1');
    assert.match(replayFrames.at(-1)?.data ?? '', /"reason":"max_events"/);

    const liveResponse = await fetch(
      `${started.base}/snapshots/events?maxEvents=1&timeoutMs=5000&heartbeatMs=1000`,
      {
        headers: { 'x-nova-tenant': 'default', 'last-event-id': 'storage-3' },
      },
    );
    assert.equal(liveResponse.status, 200);
    const second = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(started.base, 'orders'),
      chunks: 1,
    });
    assertOk(second);
    assert.equal(resultsOf(second)['snapshotId'], 's2');
    const liveFrames = await readAllFrames(liveResponse);
    const liveEvents = streamEvents(liveFrames);
    assert.deepEqual(
      liveEvents.map((event) => [event.eventId, event.type, event.subjectId]),
      [['storage-4', 'snapshot.created', 's2']],
    );
    assert.match(liveFrames.at(-1)?.data ?? '', /"reason":"max_events"/);

    const resumedResponse = await fetch(
      `${started.base}/snapshots/events?maxEvents=2&timeoutMs=5000&heartbeatMs=1000`,
      {
        headers: { 'x-nova-tenant': 'default', 'last-event-id': 'storage-4' },
      },
    );
    assert.equal(resumedResponse.status, 200);
    assertOk(await call(started.base, 'POST', '/snapshots/s2/verify'));
    assertOk(await call(started.base, 'POST', '/snapshots/s2/verify'));
    const resumedEvents = streamEvents(await readAllFrames(resumedResponse));
    assert.deepEqual(
      resumedEvents.map((event) => [event.eventId, event.type]),
      [
        ['storage-5', 'snapshot.verified'],
        ['storage-6', 'snapshot.verified'],
      ],
    );
    // A shorter lock request keeps the existing deadline and records a non-extending lock.
    assertOk(await call(started.base, 'POST', '/snapshots/s1/lock', { seconds: 60 }));

    assertProblem(
      await fetch(`${started.base}/snapshots/events`, {
        headers: { 'x-nova-tenant': 'default', 'last-event-id': 'bogus' },
      }).then(async (response) => ({
        status: response.status,
        headers: response.headers,
        json: (await response.json()) as Record<string, unknown>,
      })),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await fetch(`${started.base}/snapshots/events`, {
        headers: { 'x-nova-tenant': 'default', 'last-event-id': 'storage-99' },
      }).then(async (response) => ({
        status: response.status,
        headers: response.headers,
        json: (await response.json()) as Record<string, unknown>,
      })),
      409,
      'E_RESUME_UNAVAILABLE',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/events?limit=201'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/events?bogus=1'),
      400,
      'E_VALIDATION_FAILED',
    );

    await createTenant(started.base, 'beta');
    const betaHeaders = { 'x-nova-tenant': 'beta' };
    await createTable(started.base, 'orders', undefined, betaHeaders);
    const betaLsn = await seedRows(
      started.base,
      'orders',
      [{ pk: 'b', value: { n: 2 } }],
      betaHeaders,
    );
    const betaSnapshot = await call(
      started.base,
      'POST',
      '/snapshots',
      { table: 'orders', lsn: betaLsn, chunks: 1 },
      betaHeaders,
    );
    assertOk(betaSnapshot);
    const betaResponse = await fetch(`${started.base}/snapshots/events?limit=5&maxEvents=1`, {
      headers: betaHeaders,
    });
    const betaEvents = streamEvents(await readAllFrames(betaResponse));
    assert.deepEqual(
      betaEvents.map((event) => [event.eventId, event.sequence, event.tenant, event.type]),
      [['storage-1', 1, 'beta', 'snapshot.created']],
    );
  } finally {
    await started.close();
  }
});

test('storage activity covers uploads, retention, schedules and snapshot restore lifecycle', async () => {
  const inner = new FlakyBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({ registry, clock, uploadsTtlMs: 1000 });
  try {
    await createTable(started.base, 'orders', { archiveRetentionSeconds: 1 });
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const captured = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: l1,
      chunks: 1,
    });
    assertOk(captured);

    assertOk(
      await call(started.base, 'POST', '/snapshots/retention', {
        table: 'orders',
        retention: { keepLast: 1, maxAgeSeconds: null },
      }),
    );
    assertOk(await call(started.base, 'POST', '/snapshots/s1/restore', {}));
    assertOk(await call(started.base, 'DELETE', '/snapshots/s1'));

    const second = await call(started.base, 'POST', '/snapshots', {
      table: 'orders',
      lsn: await currentLsn(started.base, 'orders'),
      chunks: 1,
    });
    assertOk(second);
    clockMs += 2_000;
    const recycled = await call(started.base, 'POST', '/snapshots/recycle');
    assertOk(recycled);
    assert.deepEqual(resultsOf(recycled)['recycled'], ['s1']);

    const schedule = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 1,
      retention: { keepLast: 1 },
    });
    assertOk(schedule);
    const scheduleId = resultsOf(schedule)['scheduleId'];
    assert.equal(typeof scheduleId, 'string');
    clockMs += 2_000;
    const tick = await call(started.base, 'POST', '/snapshots/schedules/tick');
    assertOk(tick);
    const runs = resultsOf(tick)['runs'];
    assert.ok(Array.isArray(runs));
    assert.equal(runs.length, 1);
    assert.equal(asRecord(runs[0])['status'], 'captured');

    inner.failUploads = true;
    await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 3 } }]);
    clockMs += 2_000;
    const failedTick = await call(started.base, 'POST', '/snapshots/schedules/tick');
    assertOk(failedTick);
    const failedRuns = resultsOf(failedTick)['runs'];
    assert.ok(Array.isArray(failedRuns));
    assert.equal(failedRuns.length, 1);
    assert.equal(asRecord(failedRuns[0])['status'], 'failed');
    inner.failUploads = false;
    assertOk(await call(started.base, 'DELETE', `/snapshots/schedules/${scheduleId}`));

    const upload = await call(started.base, 'POST', '/admin/storage/uploads', {
      backendId: 'aws-s3',
      key: 'archives/bin.dat',
      partCount: 1,
      ifNoneMatch: true,
    });
    assertOk(upload);
    const uploadId = resultsOf(upload)['uploadId'];
    assert.equal(typeof uploadId, 'string');
    const part = Buffer.from('payload');
    const checksum = createHash('sha256').update(part).digest('hex');
    const partResponse = await fetch(
      `${started.base}/admin/storage/uploads/${uploadId}/parts/1`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          [UPLOAD_PART_CHECKSUM_HEADER]: checksum,
        },
        body: new Uint8Array(part),
      },
    );
    assert.equal(partResponse.status, 200, await partResponse.text());
    assertOk(await call(started.base, 'POST', `/admin/storage/uploads/${uploadId}/complete`));

    const abortable = await call(started.base, 'POST', '/admin/storage/uploads', {
      backendId: 'aws-s3',
      key: 'archives/abort.dat',
      partCount: 1,
    });
    assertOk(abortable);
    const abortId = resultsOf(abortable)['uploadId'];
    assertOk(await call(started.base, 'DELETE', `/admin/storage/uploads/${abortId}`));

    const expiring = await call(started.base, 'POST', '/admin/storage/uploads', {
      backendId: 'aws-s3',
      key: 'archives/expire.dat',
      partCount: 1,
    });
    assertOk(expiring);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const uploadRecycle = await call(started.base, 'POST', '/admin/storage/uploads/recycle');
    assertOk(uploadRecycle);
    assert.deepEqual(resultsOf(uploadRecycle)['recycled'], [resultsOf(expiring)['uploadId']]);

    const frames = await readFramesUntil(
      `${started.base}/snapshots/events?limit=200`,
      { 'x-nova-tenant': 'default' },
      (frame) => frame.event === 'storage' && frame.data?.includes('upload.recycled') === true,
    );
    const events = streamEvents(frames);
    const types = new Set(events.map((event) => event.type));
    for (const expected of [
      'snapshot.created',
      'snapshot.restored',
      'snapshot.deleted',
      'snapshot.recycled',
      'retention.applied',
      'schedule.created',
      'schedule.deleted',
      'schedule.ticked',
      'schedule.ran',
      'upload.created',
      'upload.completed',
      'upload.aborted',
      'upload.recycled',
    ]) {
      assert.ok(types.has(expected), `missing storage activity ${expected}`);
    }
    const scheduleRuns = events.filter((event) => event.type === 'schedule.ran');
    assert.equal(scheduleRuns.length, 2);
    assert.match(scheduleRuns[0]!.summary, /captured snapshot/);
    assert.match(scheduleRuns[1]!.summary, /failed for table orders: E_SNAPSHOT_WRITE_FAILED/);
  } finally {
    await started.close();
  }
});

test('storage activity records approval votes, decisions, failures, sweeps and outbox delivery', async () => {
  const hook = await startWebhook();
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const started = await startServer({
    registry,
    clock,
    approvals: {
      operations: ['restore', 'delete', 'recycle'],
      ttlMs: 60_000,
      requiredApprovals: 2,
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
      outbox: { maxAttempts: 2, retryBaseMs: 1_000, retryMaxDelayMs: 5_000 },
      now: clock,
    },
  });
  try {
    await createTable(started.base, 'orders');
    const l1 = await seedRows(started.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    for (const expectedId of ['s1', 's2']) {
      const captured = await call(started.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: l1,
        chunks: 1,
      });
      assertOk(captured);
      assert.equal(resultsOf(captured)['snapshotId'], expectedId);
    }
    const ops = { 'x-nova-principal': 'ops@acme' };
    const lead = { 'x-nova-principal': 'lead@acme' };

    const deleteGate = await call(started.base, 'DELETE', '/snapshots/s1');
    assertOk(deleteGate, 202);
    const deleteApproval = asRecord(resultsOf(deleteGate)['approval'])['approvalId'];
    assert.equal(deleteApproval, 'a1');
    const voted = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      {},
      ops,
    );
    assertOk(voted);
    assert.equal(asRecord(resultsOf(voted)['approval'])['state'], 'pending');
    const approved = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a1/approve',
      {},
      lead,
    );
    assertOk(approved);
    assert.equal(asRecord(resultsOf(approved)['approval'])['state'], 'completed');

    const restoreGate = await call(started.base, 'POST', '/snapshots/s2/restore', {});
    assertOk(restoreGate, 202);
    const rejected = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a2/reject',
      {},
      ops,
    );
    assertOk(rejected);
    assert.equal(asRecord(resultsOf(rejected)['approval'])['state'], 'rejected');

    const failingGate = await call(started.base, 'DELETE', '/snapshots/s2');
    assertOk(failingGate, 202);
    const locked = await call(started.base, 'POST', '/snapshots/s2/lock', { seconds: 300 });
    assertOk(locked);
    assertOk(
      await call(started.base, 'POST', '/snapshots/approvals/a3/approve', {}, ops),
    );
    const failedDecision = await call(
      started.base,
      'POST',
      '/snapshots/approvals/a3/approve',
      {},
      lead,
    );
    assertOk(failedDecision);
    assert.equal(asRecord(resultsOf(failedDecision)['approval'])['state'], 'failed');

    const pendingRecycle = await call(started.base, 'POST', '/snapshots/recycle', {});
    assertOk(pendingRecycle, 202);
    assert.equal(asRecord(resultsOf(pendingRecycle)['approval'])['approvalId'], 'a4');

    const deliveries = await call(
      started.base,
      'GET',
      '/snapshots/approvals/outbox?state=delivered',
    );
    assertOk(deliveries);
    const listed = resultsOf(deliveries)['deliveries'];
    assert.ok(Array.isArray(listed) && listed.length > 0);
    const deliveryId = asRecord(listed[0])['deliveryId'];
    assert.equal(typeof deliveryId, 'string');
    assertOk(await call(started.base, 'POST', '/snapshots/approvals/outbox/flush', {}));
    assertOk(
      await call(
        started.base,
        'POST',
        `/snapshots/approvals/outbox/${deliveryId}/replay`,
        {},
      ),
    );

    clockMs += 61_000;
    const swept = await call(started.base, 'POST', '/snapshots/approvals/sweep');
    assertOk(swept);
    assert.deepEqual(resultsOf(swept)['expired'], ['a4']);

    const frames = await readFramesUntil(
      `${started.base}/snapshots/events?limit=200`,
      { 'x-nova-tenant': 'default' },
      (frame) => frame.event === 'storage' && frame.data?.includes('approval.swept') === true,
    );
    const events = streamEvents(frames);
    const types = new Set(events.map((event) => event.type));
    for (const expected of [
      'approval.requested',
      'approval.voted',
      'approval.approved',
      'approval.rejected',
      'approval.failed',
      'approval.swept',
      'outbox.flushed',
      'outbox.replayed',
      'snapshot.deleted',
      'snapshot.locked',
    ]) {
      assert.ok(types.has(expected), `missing storage activity ${expected}`);
    }
  } finally {
    await started.close();
    await hook.close();
  }
});

test('storage activity history filters, paginates, exports NDJSON and survives restart', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-storage-events-history-'));
  let first: TestServer | null = await startServer({
    registry,
    root,
    keepRoot: true,
    storageEvents: { capacity: 3 },
  });
  let reopened: TestServer | null = null;
  try {
    await createTable(first.base, 'orders');
    const l1 = await seedRows(first.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    assertOk(
      await call(first.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: l1,
        chunks: 1,
      }),
    );
    assertOk(await call(first.base, 'POST', '/snapshots/s1/verify'));
    assertOk(await call(first.base, 'POST', '/snapshots/s1/lock', { seconds: 300 }));
    assertOk(
      await call(first.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(first.base, 'orders'),
        chunks: 1,
      }),
    );

    const page1 = await call(
      first.base,
      'GET',
      '/snapshots/events/history?limit=2',
      undefined,
      { 'x-nova-tenant': 'default' },
    );
    assertOk(page1);
    const results1 = resultsOf(page1);
    assert.deepEqual(
      (results1['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-3', 'storage-4'],
    );
    assert.equal(results1['latestSequence'], 4);
    assert.equal(results1['oldestSequence'], 2);
    assert.equal(results1['nextBefore'], 'storage-3');

    const page2 = await call(
      first.base,
      'GET',
      '/snapshots/events/history?limit=2&before=storage-3',
      undefined,
      { 'x-nova-tenant': 'default' },
    );
    assertOk(page2);
    const results2 = resultsOf(page2);
    assert.deepEqual(
      (results2['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-2'],
    );
    assert.equal(results2['nextBefore'], null);

    const filtered = await call(
      first.base,
      'GET',
      '/snapshots/events/history?limit=1&type=snapshot.created,snapshot.locked',
      undefined,
      { 'x-nova-tenant': 'default' },
    );
    assertOk(filtered);
    const filteredResults = resultsOf(filtered);
    assert.deepEqual(
      (filteredResults['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-4'],
    );
    assert.equal(filteredResults['nextBefore'], 'storage-4');
    const filteredOlder = await call(
      first.base,
      'GET',
      '/snapshots/events/history?limit=1&type=snapshot.created,snapshot.locked&before=storage-4',
      undefined,
      { 'x-nova-tenant': 'default' },
    );
    assertOk(filteredOlder);
    assert.deepEqual(
      (resultsOf(filteredOlder)['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-3'],
    );

    const ndjson = await fetch(first.base + '/snapshots/events/history?limit=2&format=ndjson', {
      headers: { 'x-nova-tenant': 'default' },
    });
    assert.equal(ndjson.status, 200);
    assert.equal(ndjson.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
    assert.equal(
      ndjson.headers.get('content-disposition'),
      'attachment; filename="storage-events.ndjson"',
    );
    assert.equal(ndjson.headers.get('x-nova-storage-next-before'), 'storage-3');
    const ndjsonLines = (await ndjson.text()).trimEnd().split('\n');
    assert.deepEqual(
      ndjsonLines.map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-3', 'storage-4'],
    );

    await createTenant(first.base, 'beta');
    const emptyNdjson = await fetch(
      first.base + '/snapshots/events/history?format=ndjson',
      { headers: { 'x-nova-tenant': 'beta' } },
    );
    assert.equal(emptyNdjson.status, 200);
    assert.equal(await emptyNdjson.text(), '');
    assert.equal(emptyNdjson.headers.get('x-nova-storage-next-before'), null);

    const typedStream = await fetch(
      first.base + '/snapshots/events?type=snapshot.created&maxEvents=1&timeoutMs=5000',
      { headers: { 'x-nova-tenant': 'default' } },
    );
    const typedEvents = streamEvents(await readAllFrames(typedStream));
    assert.deepEqual(
      typedEvents.map((event) => event.eventId),
      ['storage-4'],
    );

    for (const query of [
      'format=xml',
      'type=unknown.type',
      'before=bogus',
      'limit=201',
      'bogus=1',
    ]) {
      assertProblem(
        await call(
          first.base,
          'GET',
          `/snapshots/events/history?${query}`,
          undefined,
          { 'x-nova-tenant': 'default' },
        ),
        400,
        'E_VALIDATION_FAILED',
      );
    }

    await first.close();
    first = null;
    reopened = await startServer({
      registry,
      root,
      storageEvents: { capacity: 3 },
    });
    const persisted = await call(
      reopened.base,
      'GET',
      '/snapshots/events/history?limit=10',
      undefined,
      { 'x-nova-tenant': 'default' },
    );
    assertOk(persisted);
    assert.deepEqual(
      (resultsOf(persisted)['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-2', 'storage-3', 'storage-4'],
    );
    assertOk(await call(reopened.base, 'POST', '/snapshots/s2/verify'));
    const afterRestart = await call(
      reopened.base,
      'GET',
      '/snapshots/events/history?type=snapshot.verified',
      undefined,
      { 'x-nova-tenant': 'default' },
    );
    assertOk(afterRestart);
    const afterResults = resultsOf(afterRestart);
    assert.deepEqual(
      (afterResults['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-5'],
    );
    assert.equal(afterResults['latestSequence'], 5);
    const resumeAfterRestart = await fetch(
      reopened.base + '/snapshots/events?maxEvents=1&timeoutMs=5000',
      {
        headers: { 'x-nova-tenant': 'default', 'last-event-id': 'storage-4' },
      },
    );
    const resumedEvents = streamEvents(await readAllFrames(resumeAfterRestart));
    assert.deepEqual(
      resumedEvents.map((event) => [event.eventId, event.type]),
      [['storage-5', 'snapshot.verified']],
    );
  } finally {
    if (first !== null) await first.close();
    if (reopened !== null) await reopened.close();
    else rmSync(root, { recursive: true, force: true });
  }
});


test('storage activity forward paging, time ranges, streaming export and age retirement over HTTP', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-storage-events-forward-'));
  let clockMs = BASE_MS;
  const clock = (): number => clockMs;
  const eventsOptions = { capacity: 6, maxAgeMs: 60_000 };
  let first: TestServer | null = await startServer({
    registry,
    root,
    keepRoot: true,
    clock,
    storageEvents: eventsOptions,
  });
  let reopened: TestServer | null = null;
  try {
    await createTable(first.base, 'orders');
    await seedRows(first.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const capture = async (server: TestServer): Promise<void> => {
      const captured = await call(server.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(server.base, 'orders'),
        chunks: 1,
      });
      assertOk(captured);
    };
    await capture(first); // storage-1 snapshot.created at BASE_MS
    assertOk(await call(first.base, 'POST', '/snapshots/s1/verify')); // storage-2
    assertOk(await call(first.base, 'POST', '/snapshots/s1/lock', { seconds: 300 })); // storage-3
    clockMs += 1_000;
    await capture(first); // storage-4 snapshot.created at +1s
    assertOk(await call(first.base, 'POST', '/snapshots/s2/verify')); // storage-5
    clockMs += 1_000;
    assertOk(await call(first.base, 'POST', '/snapshots/s2/lock', { seconds: 300 })); // storage-6
    const t0 = new Date(BASE_MS).toISOString();
    const t1 = new Date(BASE_MS + 1_000).toISOString();
    const t2 = new Date(BASE_MS + 2_000).toISOString();
    const defaultHeaders = { 'x-nova-tenant': 'default' };

    const forward = await call(
      first.base,
      'GET',
      '/snapshots/events/history?after=storage-1&limit=2',
      undefined,
      defaultHeaders,
    );
    assertOk(forward);
    const forwardResults = resultsOf(forward);
    assert.deepEqual(
      (forwardResults['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-2', 'storage-3'],
    );
    assert.equal(forwardResults['nextAfter'], 'storage-3');
    assert.equal(forwardResults['nextBefore'], null);
    assert.equal(forwardResults['latestSequence'], 6);
    assert.equal(forwardResults['oldestSequence'], 1);

    const forwardNdjson = await fetch(
      first.base + '/snapshots/events/history?after=storage-3&limit=2&format=ndjson',
      { headers: defaultHeaders },
    );
    assert.equal(forwardNdjson.status, 200);
    assert.equal(forwardNdjson.headers.get('x-nova-storage-next-after'), 'storage-5');
    assert.equal(forwardNdjson.headers.get('x-nova-storage-next-before'), null);
    assert.deepEqual(
      (await forwardNdjson.text()).trimEnd().split('\n').map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-4', 'storage-5'],
    );
    const lastPage = await fetch(
      first.base + '/snapshots/events/history?after=storage-5&limit=2&format=ndjson',
      { headers: defaultHeaders },
    );
    assert.equal(lastPage.status, 200);
    assert.equal(lastPage.headers.get('x-nova-storage-next-after'), null);
    assert.deepEqual(
      (await lastPage.text()).trimEnd().split('\n').map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-6'],
    );
    for (const cursor of ['storage-6', 'storage-9']) {
      const caughtUp = await call(
        first.base,
        'GET',
        `/snapshots/events/history?after=${cursor}`,
        undefined,
        defaultHeaders,
      );
      assertOk(caughtUp);
      assert.deepEqual(resultsOf(caughtUp)['events'], []);
      assert.equal(resultsOf(caughtUp)['nextAfter'], null);
    }

    const ranged = await call(
      first.base,
      'GET',
      `/snapshots/events/history?from=${encodeURIComponent(t1)}&to=${encodeURIComponent(t2)}`,
      undefined,
      defaultHeaders,
    );
    assertOk(ranged);
    assert.deepEqual(
      (resultsOf(ranged)['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-4', 'storage-5', 'storage-6'],
    );
    const untilT1 = await call(
      first.base,
      'GET',
      `/snapshots/events/history?to=${encodeURIComponent(t1)}`,
      undefined,
      defaultHeaders,
    );
    assertOk(untilT1);
    assert.deepEqual(
      (resultsOf(untilT1)['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-1', 'storage-2', 'storage-3', 'storage-4', 'storage-5'],
    );

    const rangedStream = await fetch(
      `${first.base}/snapshots/events?from=${encodeURIComponent(t2)}&to=${encodeURIComponent(t2)}&maxEvents=1&timeoutMs=5000`,
      { headers: defaultHeaders },
    );
    const rangedEvents = streamEvents(await readAllFrames(rangedStream));
    assert.deepEqual(
      rangedEvents.map((event) => event.eventId),
      ['storage-6'],
    );

    const exportAll = await fetch(`${first.base}/snapshots/events/export`, {
      headers: defaultHeaders,
    });
    assert.equal(exportAll.status, 200);
    assert.equal(exportAll.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
    assert.equal(exportAll.headers.get('cache-control'), 'no-store');
    assert.equal(
      exportAll.headers.get('content-disposition'),
      'attachment; filename="storage-events.ndjson"',
    );
    assert.equal(exportAll.headers.get('x-nova-storage-exported'), '6');
    assert.deepEqual(
      (await exportAll.text()).trimEnd().split('\n').map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-1', 'storage-2', 'storage-3', 'storage-4', 'storage-5', 'storage-6'],
    );
    const exportTyped = await fetch(
      `${first.base}/snapshots/events/export?type=snapshot.created`,
      { headers: defaultHeaders },
    );
    assert.equal(exportTyped.headers.get('x-nova-storage-exported'), '2');
    assert.deepEqual(
      (await exportTyped.text()).trimEnd().split('\n').map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-1', 'storage-4'],
    );
    const exportWindow = await fetch(
      `${first.base}/snapshots/events/export?after=storage-2&before=storage-5`,
      { headers: defaultHeaders },
    );
    assert.equal(exportWindow.headers.get('x-nova-storage-exported'), '2');
    assert.deepEqual(
      (await exportWindow.text()).trimEnd().split('\n').map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-3', 'storage-4'],
    );
    const exportRanged = await fetch(
      `${first.base}/snapshots/events/export?from=${encodeURIComponent(t1)}&to=${encodeURIComponent(t2)}`,
      { headers: defaultHeaders },
    );
    assert.equal(exportRanged.headers.get('x-nova-storage-exported'), '3');
    assert.deepEqual(
      (await exportRanged.text()).trimEnd().split('\n').map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-4', 'storage-5', 'storage-6'],
    );
    const exportEmpty = await fetch(
      `${first.base}/snapshots/events/export?type=approval.approved`,
      { headers: defaultHeaders },
    );
    assert.equal(exportEmpty.status, 200);
    assert.equal(exportEmpty.headers.get('x-nova-storage-exported'), '0');
    assert.equal(await exportEmpty.text(), '');

    for (const query of [
      'after=bogus',
      'from=bad',
      'type=unknown.type',
      'bogus=1',
    ]) {
      assertProblem(
        await call(first.base, 'GET', `/snapshots/events/export?${query}`, undefined, defaultHeaders),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    for (const query of [
      'after=bogus',
      'after=storage-2&before=storage-1',
      'from=bad',
      `from=${encodeURIComponent(t2)}&to=${encodeURIComponent(t0)}`,
      'bogus=1',
    ]) {
      assertProblem(
        await call(first.base, 'GET', `/snapshots/events/history?${query}`, undefined, defaultHeaders),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    for (const query of ['from=bad', 'to=bad', `from=${encodeURIComponent(t2)}&to=${encodeURIComponent(t0)}`, 'bogus=1']) {
      assertProblem(
        await call(first.base, 'GET', `/snapshots/events?${query}`, undefined, defaultHeaders),
        400,
        'E_VALIDATION_FAILED',
      );
    }

    await createTenant(first.base, 'beta');
    const betaExport = await fetch(`${first.base}/snapshots/events/export`, {
      headers: { 'x-nova-tenant': 'beta' },
    });
    assert.equal(betaExport.status, 200);
    assert.equal(betaExport.headers.get('x-nova-storage-exported'), '0');
    assert.equal(await betaExport.text(), '');

    // Age retirement prunes every record older than one minute on the next append.
    clockMs += 61_000;
    await capture(first); // storage-7 at BASE_MS + 63000; storage-1..6 expire
    const retired = await call(
      first.base,
      'GET',
      '/snapshots/events/history?limit=50',
      undefined,
      defaultHeaders,
    );
    assertOk(retired);
    const retiredResults = resultsOf(retired);
    assert.deepEqual(
      (retiredResults['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-7'],
    );
    assert.equal(retiredResults['latestSequence'], 7);
    assert.equal(retiredResults['oldestSequence'], 7);

    const gap = await call(
      first.base,
      'GET',
      '/snapshots/events/history?after=storage-1',
      undefined,
      defaultHeaders,
    );
    assertProblem(gap, 409, 'E_RESUME_UNAVAILABLE');
    const gapContext = asRecord(gap.json?.['context'] ?? null);
    assert.equal(gapContext['lastEventId'], 'storage-1');
    assert.equal(gapContext['latestSequence'], 7);
    assert.equal(gapContext['oldestSequence'], 7);
    assertProblem(
      await call(first.base, 'GET', '/snapshots/events/export?after=storage-1', undefined, defaultHeaders),
      409,
      'E_RESUME_UNAVAILABLE',
    );
    const boundary = await call(
      first.base,
      'GET',
      '/snapshots/events/history?after=storage-6',
      undefined,
      defaultHeaders,
    );
    assertOk(boundary);
    assert.deepEqual(
      (resultsOf(boundary)['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-7'],
    );
    const expiredResume = await fetch(`${first.base}/snapshots/events?maxEvents=1&timeoutMs=5000`, {
      headers: { ...defaultHeaders, 'last-event-id': 'storage-1' },
    });
    assert.equal(expiredResume.status, 409);
    assert.equal(((await expiredResume.json()) as Record<string, unknown>)['code'], 'E_RESUME_UNAVAILABLE');
    const boundaryResume = await fetch(
      `${first.base}/snapshots/events?maxEvents=1&timeoutMs=5000`,
      { headers: { ...defaultHeaders, 'last-event-id': 'storage-6' } },
    );
    assert.deepEqual(
      streamEvents(await readAllFrames(boundaryResume)).map((event) => event.eventId),
      ['storage-7'],
    );

    await first.close();
    first = null;
    reopened = await startServer({ registry, root, clock, storageEvents: eventsOptions });
    const persisted = await call(
      reopened.base,
      'GET',
      '/snapshots/events/history?limit=50',
      undefined,
      defaultHeaders,
    );
    assertOk(persisted);
    assert.deepEqual(
      (resultsOf(persisted)['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-7'],
    );
    assert.equal(resultsOf(persisted)['latestSequence'], 7);
    clockMs += 61_000;
    await capture(reopened);
    const afterReload = await call(
      reopened.base,
      'GET',
      '/snapshots/events/history?limit=50',
      undefined,
      defaultHeaders,
    );
    assertOk(afterReload);
    const afterReloadResults = resultsOf(afterReload);
    assert.deepEqual(
      (afterReloadResults['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-8'],
    );
    assert.equal(afterReloadResults['latestSequence'], 8);
    assert.equal(afterReloadResults['oldestSequence'], 8);
  } finally {
    if (first !== null) await first.close();
    if (reopened !== null) await reopened.close();
    else rmSync(root, { recursive: true, force: true });
  }
});

test('storage activity subject filters and stream queue bounds over HTTP', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const server = await startServer({ registry });
  try {
    await createTable(server.base, 'orders');
    await seedRows(server.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    for (const snapshot of ['s1', 's2']) {
      assertOk(
        await call(server.base, 'POST', '/snapshots', {
          table: 'orders',
          lsn: await currentLsn(server.base, 'orders'),
          chunks: 1,
        }),
      );
      assert.ok(snapshot.length === 2);
    }
    assertOk(await call(server.base, 'POST', '/snapshots/s1/verify'));
    assertOk(await call(server.base, 'POST', '/snapshots/s2/lock', { seconds: 300 }));
    const headers = { 'x-nova-tenant': 'default' };

    const subjectPage = await call(
      server.base,
      'GET',
      '/snapshots/events/history?subject=s1',
      undefined,
      headers,
    );
    assertOk(subjectPage);
    assert.deepEqual(
      (resultsOf(subjectPage)['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-1', 'storage-3'],
    );
    const subjectTyped = await call(
      server.base,
      'GET',
      '/snapshots/events/history?subject=s2&type=snapshot.created',
      undefined,
      headers,
    );
    assertOk(subjectTyped);
    assert.deepEqual(
      (resultsOf(subjectTyped)['events'] as StreamEvent[]).map((event) => event.eventId),
      ['storage-2'],
    );
    const subjectNdjson = await fetch(
      `${server.base}/snapshots/events/history?subject=s2&format=ndjson`,
      { headers },
    );
    assert.equal(subjectNdjson.status, 200);
    assert.equal(subjectNdjson.headers.get('x-nova-storage-next-before'), null);
    assert.deepEqual(
      (await subjectNdjson.text()).trimEnd().split('\n').map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-2', 'storage-4'],
    );
    const subjectExport = await fetch(`${server.base}/snapshots/events/export?subject=s1`, {
      headers,
    });
    assert.equal(subjectExport.status, 200);
    assert.equal(subjectExport.headers.get('x-nova-storage-exported'), '2');
    assert.deepEqual(
      (await subjectExport.text()).trimEnd().split('\n').map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-1', 'storage-3'],
    );
    const subjectStream = await fetch(
      `${server.base}/snapshots/events?subject=s2&maxEvents=2&timeoutMs=5000&queueLimit=1`,
      { headers },
    );
    assert.equal(subjectStream.status, 200);
    assert.deepEqual(
      streamEvents(await readAllFrames(subjectStream)).map((event) => event.eventId),
      ['storage-2', 'storage-4'],
    );

    for (const query of ['subject=', 'subject=a%0Ab']) {
      assertProblem(
        await call(server.base, 'GET', `/snapshots/events/history?${query}`, undefined, headers),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await call(server.base, 'GET', `/snapshots/events?${query}`, undefined, headers),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await call(server.base, 'GET', `/snapshots/events/export?${query}`, undefined, headers),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    for (const query of ['queueLimit=0', 'queueLimit=257', 'queueLimit=1.5']) {
      assertProblem(
        await call(server.base, 'GET', `/snapshots/events?${query}`, undefined, headers),
        400,
        'E_VALIDATION_FAILED',
      );
    }
  } finally {
    await server.close();
  }
});

test('storage activity byte budget and stream metrics over HTTP', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const server = await startServer({
    registry,
    storageEvents: { capacity: 20, maxAgeMs: 60_000, maxBytes: 256, pruneIntervalMs: 30_000 },
  });
  try {
    await createTable(server.base, 'orders');
    await seedRows(server.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const headers = { 'x-nova-tenant': 'default' };
    assertOk(
      await call(server.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(server.base, 'orders'),
        chunks: 1,
      }),
    );
    assertOk(await call(server.base, 'POST', '/snapshots/s1/verify'));
    assertOk(await call(server.base, 'POST', '/snapshots/s1/lock', { seconds: 300 }));

    const history = await call(server.base, 'GET', '/snapshots/events/history', undefined, headers);
    assertOk(history);
    const page = resultsOf(history);
    assert.equal(page['latestSequence'], 3);
    const events = page['events'] as StreamEvent[];
    assert.ok(events.length >= 1 && events.length < 3);
    assert.equal(events.at(-1)!.eventId, 'storage-3');
    assert.ok(
      events.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event), 'utf8'), 0) <=
        256,
    );

    const emptyMetrics = await call(
      server.base,
      'GET',
      '/snapshots/events/metrics',
      undefined,
      headers,
    );
    assertOk(emptyMetrics);
    assert.deepEqual(resultsOf(emptyMetrics), {
      activeStreams: 0,
      openedStreams: 0,
      maxEventsCloses: 0,
      timeoutCloses: 0,
      slowConsumerCloses: 0,
      disconnectCloses: 0,
      droppedFrames: 0,
      droppedBytes: 0,
    });
    assertProblem(
      await call(server.base, 'GET', '/snapshots/events/metrics?verbose=1', undefined, headers),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(server.base, 'GET', '/snapshots/events/metrics?format=text', undefined, headers),
      400,
      'E_VALIDATION_FAILED',
    );
    const emptyPrometheus = await fetch(
      `${server.base}/snapshots/events/metrics?format=prometheus`,
      { headers },
    );
    assert.equal(emptyPrometheus.status, 200);
    assert.equal(
      emptyPrometheus.headers.get('content-type'),
      'text/plain; version=0.0.4; charset=utf-8',
    );
    const emptyText = await emptyPrometheus.text();
    assert.match(emptyText, /^novadb_storage_event_streams_opened_total 0\n/m);
    assert.match(emptyText, /^novadb_storage_event_streams_active 0\n/m);
    assert.match(emptyText, /^novadb_storage_event_streams_closed_total\{reason="timeout"\} 0\n/m);
    assert.match(emptyText, /^novadb_storage_event_stream_dropped_bytes_total 0\n/m);

    const pollMetrics = async (
      predicate: (metrics: Record<string, unknown>) => boolean,
    ): Promise<Record<string, unknown>> => {
      let last: Record<string, unknown> = {};
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const response = await call(
          server.base,
          'GET',
          '/snapshots/events/metrics',
          undefined,
          headers,
        );
        assertOk(response);
        last = resultsOf(response);
        if (predicate(last)) return last;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return last;
    };

    // A frame-budget close is counted once and leaves no active stream behind.
    const budgeted = await fetch(`${server.base}/snapshots/events?limit=1&maxEvents=1`, {
      headers,
    });
    const budgetFrames = await readAllFrames(budgeted);
    assert.match(budgetFrames.at(-1)?.data ?? '', /"reason":"max_events"/);
    const afterBudget = await pollMetrics(
      (metrics) => metrics['maxEventsCloses'] === 1 && metrics['activeStreams'] === 0,
    );
    assert.equal(afterBudget['openedStreams'], 1);
    assert.equal(afterBudget['timeoutCloses'], 0);
    assert.equal(afterBudget['disconnectCloses'], 0);

    // A client disconnect ends the open stream and is counted as a disconnect.
    const controller = new AbortController();
    const live = await fetch(
      `${server.base}/snapshots/events?timeoutMs=5000&heartbeatMs=1000&maxEvents=100`,
      { headers, signal: controller.signal },
    );
    assert.equal(live.status, 200);
    assert.ok(live.body !== null);
    const reader = live.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      // The aborted stream may already be closed.
    }
    const afterDisconnect = await pollMetrics(
      (metrics) => metrics['disconnectCloses'] === 1 && metrics['activeStreams'] === 0,
    );
    assert.equal(afterDisconnect['openedStreams'], 2);
    assert.equal(afterDisconnect['maxEventsCloses'], 1);
    assert.equal(afterDisconnect['droppedFrames'], 0);
    const finalPrometheus = await fetch(
      `${server.base}/snapshots/events/metrics?format=prometheus`,
      { headers },
    );
    assert.equal(finalPrometheus.status, 200);
    const finalText = await finalPrometheus.text();
    assert.match(finalText, /^novadb_storage_event_streams_opened_total 2\n/m);
    assert.match(finalText, /^novadb_storage_event_streams_active 0\n/m);
    assert.match(
      finalText,
      /^novadb_storage_event_streams_closed_total\{reason="max_events"\} 1\n/m,
    );
    assert.match(
      finalText,
      /^novadb_storage_event_streams_closed_total\{reason="disconnect"\} 1\n/m,
    );
    assert.match(finalText, /^novadb_storage_event_stream_dropped_frames_total 0\n/m);
  } finally {
    await server.close();
  }
});

test('storage event stream queue byte defaults validate and apply', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  await assert.rejects(
    startServer({ registry, storageEvents: { queueMaxBytes: 1 } }),
    { code: 'E_VALIDATION_FAILED' },
  );
  const server = await startServer({ registry, storageEvents: { queueMaxBytes: 256 } });
  try {
    await createTable(server.base, 'orders');
    await seedRows(server.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const headers = { 'x-nova-tenant': 'default' };
    assertOk(
      await call(server.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(server.base, 'orders'),
        chunks: 1,
      }),
    );
    const stream = await fetch(
      `${server.base}/snapshots/events?limit=1&maxEvents=1&timeoutMs=5000`,
      { headers },
    );
    assert.equal(stream.status, 200);
    const frames = await readAllFrames(stream);
    assert.equal(streamEvents(frames).length, 1);
    assert.match(frames.at(-1)?.data ?? '', /"reason":"max_events"/);
  } finally {
    await server.close();
  }
});

test('storage activity config limits drive retention when server options are omitted', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const server = await startServer({
    registry,
    limits: {
      storageEventMaxBytes: 300,
      storageEventMaxAgeMs: 60_000,
      storageEventPruneIntervalMs: 1_000,
    },
  });
  try {
    await createTable(server.base, 'orders');
    await seedRows(server.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const headers = { 'x-nova-tenant': 'default' };
    assertOk(
      await call(server.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(server.base, 'orders'),
        chunks: 1,
      }),
    );
    assertOk(await call(server.base, 'POST', '/snapshots/s1/verify'));
    const history = await call(server.base, 'GET', '/snapshots/events/history', undefined, headers);
    assertOk(history);
    const page = resultsOf(history);
    assert.equal(page['latestSequence'], 2);
    const events = page['events'] as StreamEvent[];
    assert.equal(events.at(-1)!.eventId, 'storage-2');
    assert.ok(
      events.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event), 'utf8'), 0) <=
        300,
    );
    const metrics = await call(server.base, 'GET', '/snapshots/events/metrics', undefined, headers);
    assertOk(metrics);
    assert.equal(resultsOf(metrics)['openedStreams'], 0);
  } finally {
    await server.close();
  }
});

test('storage activity stream byte bounds and metrics persist across HTTP restarts', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-storage-events-metrics-http-'));
  let server: TestServer | null = null;
  try {
    server = await startServer({ registry, root, keepRoot: true });
    await createTable(server.base, 'orders');
    await seedRows(server.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    const headers = { 'x-nova-tenant': 'default' };
    assertOk(
      await call(server.base, 'POST', '/snapshots', {
        table: 'orders',
        lsn: await currentLsn(server.base, 'orders'),
        chunks: 1,
      }),
    );
    const stream = await fetch(
      `${server.base}/snapshots/events?maxEvents=1&timeoutMs=5000&queueLimit=4&queueMaxBytes=4096`,
      { headers },
    );
    assert.equal(stream.status, 200);
    const frames = await readAllFrames(stream);
    assert.equal(streamEvents(frames).length, 1);
    assert.match(frames.at(-1)?.data ?? '', /"reason":"max_events"/);
    for (const query of [
      'queueMaxBytes=1',
      'queueMaxBytes=255',
      'queueMaxBytes=4194305',
      'queueMaxBytes=abc',
    ]) {
      assertProblem(
        await call(server.base, 'GET', `/snapshots/events?${query}`, undefined, headers),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    await server.close();
    server = null;
    server = await startServer({ registry, root, keepRoot: true });
    const metrics = await call(server.base, 'GET', '/snapshots/events/metrics', undefined, headers);
    assertOk(metrics);
    const results = resultsOf(metrics);
    assert.equal(results['openedStreams'], 1);
    assert.equal(results['activeStreams'], 0);
    assert.equal(results['maxEventsCloses'], 1);
    assert.equal(results['droppedFrames'], 0);
    assert.equal(results['droppedBytes'], 0);
  } finally {
    if (server !== null) await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('storage activity wildcard subject patterns filter history, export and streams over HTTP', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const server = await startServer({ registry });
  try {
    await createTable(server.base, 'orders');
    await seedRows(server.base, 'orders', [{ pk: 'a', value: { n: 1 } }]);
    for (const snapshot of ['s1', 's2']) {
      assertOk(
        await call(server.base, 'POST', '/snapshots', {
          table: 'orders',
          lsn: await currentLsn(server.base, 'orders'),
          chunks: 1,
        }),
      );
      assert.ok(snapshot.length === 2);
    }
    assertOk(await call(server.base, 'POST', '/snapshots/s1/verify'));
    assertOk(await call(server.base, 'POST', '/snapshots/s2/lock', { seconds: 300 }));
    const headers = { 'x-nova-tenant': 'default' };
    const historyIds = async (query: string): Promise<string[]> => {
      const response = await call(
        server.base,
        'GET',
        `/snapshots/events/history?${query}`,
        undefined,
        headers,
      );
      assertOk(response);
      return (resultsOf(response)['events'] as StreamEvent[]).map((event) => event.eventId);
    };

    assert.deepEqual(await historyIds('subjectPattern=s*'), [
      'storage-1',
      'storage-2',
      'storage-3',
      'storage-4',
    ]);
    assert.deepEqual(await historyIds('subjectPattern=s2'), ['storage-2', 'storage-4']);
    assert.deepEqual(
      await historyIds('subjectPattern=s%3F&type=snapshot.created'),
      ['storage-1', 'storage-2'],
    );
    assert.deepEqual(await historyIds('subjectPattern=orders*'), []);
    assert.deepEqual(await historyIds('subject=s1&subjectPattern=s*'), [
      'storage-1',
      'storage-3',
    ]);
    assert.deepEqual(await historyIds('subjectTopic=*'), [
      'storage-1',
      'storage-2',
      'storage-3',
      'storage-4',
    ]);
    assert.deepEqual(await historyIds('subjectTopic=s1'), ['storage-1', 'storage-3']);
    assert.deepEqual(await historyIds('subjectTopic=s%3F'), []);
    assert.deepEqual(await historyIds('subjectTopic=%3E&type=snapshot.created'), [
      'storage-1',
      'storage-2',
    ]);
    assert.deepEqual(await historyIds('subject=s1&subjectTopic=*'), [
      'storage-1',
      'storage-3',
    ]);
    const subjectExport = await fetch(
      `${server.base}/snapshots/events/export?subjectPattern=s1*`,
      { headers },
    );
    assert.equal(subjectExport.status, 200);
    assert.equal(subjectExport.headers.get('x-nova-storage-exported'), '2');
    assert.deepEqual(
      (await subjectExport.text())
        .trimEnd()
        .split('\n')
        .map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-1', 'storage-3'],
    );
    const subjectStream = await fetch(
      `${server.base}/snapshots/events?subjectPattern=s2&maxEvents=2&timeoutMs=5000&queueLimit=1`,
      { headers },
    );
    assert.equal(subjectStream.status, 200);
    assert.deepEqual(
      streamEvents(await readAllFrames(subjectStream)).map((event) => event.eventId),
      ['storage-2', 'storage-4'],
    );
    const topicExport = await fetch(
      `${server.base}/snapshots/events/export?subjectTopic=s2`,
      { headers },
    );
    assert.equal(topicExport.status, 200);
    assert.equal(topicExport.headers.get('x-nova-storage-exported'), '2');
    assert.deepEqual(
      (await topicExport.text())
        .trimEnd()
        .split('\n')
        .map((line) => (JSON.parse(line) as StreamEvent).eventId),
      ['storage-2', 'storage-4'],
    );
    const topicStream = await fetch(
      `${server.base}/snapshots/events?subjectTopic=s1&maxEvents=2&timeoutMs=5000&queueLimit=1`,
      { headers },
    );
    assert.equal(topicStream.status, 200);
    assert.deepEqual(
      streamEvents(await readAllFrames(topicStream)).map((event) => event.eventId),
      ['storage-1', 'storage-3'],
    );

    for (const query of [
      'subjectPattern=',
      'subjectPattern=a%0Ab',
      `subjectPattern=${'a'.repeat(257)}`,
      'subjectTopic=',
      'subjectTopic=a..b',
      'subjectTopic=a.%3E.b',
      'subjectTopic=a*b',
      'subjectTopic=a%0Ab',
      `subjectTopic=${'a'.repeat(257)}`,
    ]) {
      assertProblem(
        await call(server.base, 'GET', `/snapshots/events/history?${query}`, undefined, headers),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await call(server.base, 'GET', `/snapshots/events?${query}`, undefined, headers),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await call(server.base, 'GET', `/snapshots/events/export?${query}`, undefined, headers),
        400,
        'E_VALIDATION_FAILED',
      );
    }
  } finally {
    await server.close();
  }
});
