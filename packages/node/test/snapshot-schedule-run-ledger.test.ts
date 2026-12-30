import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { acquireExtensionLedgerLease } from '../src/http/extension-ledger-lease.ts';
import {
  SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY,
  snapshotScheduleRunLeaseFile,
} from '../src/http/snapshot-schedule-runs.ts';
import {
  DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
  DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT,
  MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
  MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT,
  MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS,
  MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
  MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS,
  SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON,
  SNAPSHOT_SCHEDULE_RUN_CANCEL_DEFAULT_REASON,
  SNAPSHOT_SCHEDULE_RUN_CANCEL_QUERY_KEYS,
  SNAPSHOT_SCHEDULE_RUN_COMPACT_QUERY_KEYS,
  SNAPSHOT_SCHEDULE_RUN_ID_PATTERN,
  SNAPSHOT_SCHEDULE_RUN_LEASE_LOST_REASON,
  SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE,
  SNAPSHOT_SCHEDULE_RUN_LEDGER_OPTION_KEYS,
  SNAPSHOT_SCHEDULE_RUN_LEDGER_QUERY_KEYS,
  SNAPSHOT_SCHEDULE_RUN_LEDGER_READABLE_SCHEMAS,
  SNAPSHOT_SCHEDULE_RUN_LEDGER_SCHEMA,
  SNAPSHOT_SCHEDULE_RUN_LEDGER_SUMMARY_QUERY_KEYS,
  SNAPSHOT_SCHEDULE_RUN_REPLACED_REASON,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_ALREADY_SCHEDULED,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_CATCHUP,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_MISSING,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_PAUSED,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_TRIGGER,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_STATUSES,
  SNAPSHOT_SCHEDULE_RUN_STATUSES,
  SnapshotScheduleRunLedger,
  parseSnapshotScheduleRunCancelQuery,
  parseSnapshotScheduleRunCompactQuery,
  parseSnapshotScheduleRunLedgerOptions,
  parseSnapshotScheduleRunLedgerQuery,
  parseSnapshotScheduleRunLedgerSummaryQuery,
  type SnapshotScheduleRunLedgerOptions,
  type SnapshotScheduleRunStartInput,
} from '../src/http/snapshot-schedule-run-ledger.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');
const BASE_ISO = new Date(BASE_MS).toISOString();

const S3_ARCHIVE_TIERS = [
  { tier: 'archive', location: 's3://novadb-archive/snapshots?region=us-east-1' },
];

const TENANT_QUOTA = { concurrency: 8, rows: 100, bytes: 100_000 };

function startInput(overrides: Partial<SnapshotScheduleRunStartInput> = {}): SnapshotScheduleRunStartInput {
  return {
    tenant: 'tenant-a',
    scheduleId: 'c1',
    table: 'orders',
    trigger: 'manual',
    retryOf: null,
    holderId: 'node-a',
    ...overrides,
  };
}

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

interface StartedServer {
  base: string;
  root: string;
  close(): Promise<void>;
}

async function startServer(options: {
  clock: () => number;
  holderId?: string;
  backend: IStorageBackend;
  root?: string;
  cleanupRoot?: boolean;
  stateFile?: string;
  ledger?: SnapshotScheduleRunLedgerOptions;
}): Promise<StartedServer> {
  const root =
    options.root ?? mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-'));
  const cleanup = options.cleanupRoot ?? options.root === undefined;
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
      runLease: {
        leaseMs: 60_000,
        heartbeatMs: 20_000,
        holderId: options.holderId ?? 'node-a',
      },
    },
    ...(options.ledger !== undefined
      ? { snapshotScheduleRunLedger: options.ledger }
      : options.stateFile === undefined
        ? {}
        : { snapshotScheduleRunLedger: { stateFile: options.stateFile } }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    async close(): Promise<void> {
      await server.close();
      if (cleanup) rmSync(root, { recursive: true, force: true });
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

function resultsArray(result: HttpResult, key: string): Record<string, unknown>[] {
  const values = resultsOf(result)[key];
  assert.ok(Array.isArray(values), JSON.stringify(result.json));
  return values as Record<string, unknown>[];
}

const VALID_RECORD = {
  runId: 'r1',
  tenant: 'tenant-a',
  scheduleId: 'c1',
  table: 'orders',
  trigger: 'manual',
  retryOf: null,
  scheduledFor: null,
  holderId: 'node-a',
  startedAt: BASE_ISO,
  finishedAt: null,
  abandonedAt: null,
  status: 'running',
  snapshotId: null,
  error: null,
  jobId: null,
};

const MALFORMED_RECORDS: unknown[] = [
  null,
  [],
  { ...VALID_RECORD, runId: 7 },
  { ...VALID_RECORD, runId: 'x1' },
  { ...VALID_RECORD, tenant: '' },
  { ...VALID_RECORD, scheduleId: 'x1' },
  { ...VALID_RECORD, table: '' },
  { ...VALID_RECORD, trigger: 'spontaneous' },
  { ...VALID_RECORD, retryOf: 'x1' },
  { ...VALID_RECORD, scheduledFor: 'soon' },
  { ...VALID_RECORD, holderId: '' },
  { ...VALID_RECORD, startedAt: 'never' },
  { ...VALID_RECORD, finishedAt: 'never' },
  { ...VALID_RECORD, abandonedAt: 'never' },
  { ...VALID_RECORD, status: 'sleeping' },
  { ...VALID_RECORD, snapshotId: '' },
  { ...VALID_RECORD, error: '' },
  { ...VALID_RECORD, jobId: 'x1' },
];

test('parses run ledger options with defaults, bounds and closed keys', () => {
  assert.deepEqual(parseSnapshotScheduleRunLedgerOptions(undefined), {
    stateFile: null,
    capacity: DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
    retentionMs: null,
  });
  assert.deepEqual(parseSnapshotScheduleRunLedgerOptions({}), {
    stateFile: null,
    capacity: DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
    retentionMs: null,
  });
  assert.deepEqual(
    parseSnapshotScheduleRunLedgerOptions({
      stateFile: '/tmp/runs.json',
      capacity: MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
    }),
    {
      stateFile: '/tmp/runs.json',
      capacity: MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
      retentionMs: null,
    },
  );
  assert.deepEqual(
    parseSnapshotScheduleRunLedgerOptions({
      stateFile: null,
      capacity: MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
    }),
    {
      stateFile: null,
      capacity: MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
      retentionMs: null,
    },
  );
  assert.deepEqual(parseSnapshotScheduleRunLedgerOptions({ retentionMs: null }), {
    stateFile: null,
    capacity: DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
    retentionMs: null,
  });
  assert.deepEqual(
    parseSnapshotScheduleRunLedgerOptions({
      retentionMs: MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS,
    }),
    {
      stateFile: null,
      capacity: DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
      retentionMs: MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS,
    },
  );
  assert.deepEqual(
    parseSnapshotScheduleRunLedgerOptions({
      retentionMs: MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS,
    }),
    {
      stateFile: null,
      capacity: DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
      retentionMs: MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS,
    },
  );
  const badConfigs: Array<[unknown, string]> = [
    [null, 'snapshotScheduleRunLedger'],
    ['x', 'snapshotScheduleRunLedger'],
    [{ nope: 1 }, 'snapshotScheduleRunLedger.nope'],
    [{ stateFile: '' }, 'snapshotScheduleRunLedger.stateFile'],
    [{ stateFile: 5 }, 'snapshotScheduleRunLedger.stateFile'],
    [{ capacity: '10' }, 'snapshotScheduleRunLedger.capacity'],
    [{ capacity: MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY - 1 }, 'snapshotScheduleRunLedger.capacity'],
    [{ capacity: MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY + 1 }, 'snapshotScheduleRunLedger.capacity'],
    [{ capacity: 10.5 }, 'snapshotScheduleRunLedger.capacity'],
    [{ retentionMs: '60000' }, 'snapshotScheduleRunLedger.retentionMs'],
    [
      { retentionMs: MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS - 1 },
      'snapshotScheduleRunLedger.retentionMs',
    ],
    [
      { retentionMs: MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS + 1 },
      'snapshotScheduleRunLedger.retentionMs',
    ],
    [{ retentionMs: 60000.5 }, 'snapshotScheduleRunLedger.retentionMs'],
  ];
  for (const [value, path] of badConfigs) {
    assert.throws(
      () => parseSnapshotScheduleRunLedgerOptions(value),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  }
  assert.deepEqual(
    [...SNAPSHOT_SCHEDULE_RUN_LEDGER_OPTION_KEYS],
    ['stateFile', 'capacity', 'retentionMs'],
  );
  assert.equal(SNAPSHOT_SCHEDULE_RUN_LEDGER_SCHEMA, 3);
  assert.deepEqual([...SNAPSHOT_SCHEDULE_RUN_LEDGER_READABLE_SCHEMAS], [1, 2, 3]);
  assert.deepEqual([...SNAPSHOT_SCHEDULE_RUN_LEDGER_SUMMARY_QUERY_KEYS], ['scheduleId']);
  assert.deepEqual([...SNAPSHOT_SCHEDULE_RUN_CANCEL_QUERY_KEYS], ['reason']);
  assert.deepEqual([...SNAPSHOT_SCHEDULE_RUN_COMPACT_QUERY_KEYS], ['retentionMs']);
  assert.equal(SNAPSHOT_SCHEDULE_RUN_CANCEL_DEFAULT_REASON, 'cancelled by operator');
  assert.equal(SNAPSHOT_SCHEDULE_RUN_REPLACED_REASON, 'replaced by newer run');
  assert.equal(SNAPSHOT_SCHEDULE_RUN_LEASE_LOST_REASON, 'run lease lost');
  assert.equal(SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON, 'owner inactive or run lease expired');
  assert.deepEqual([...SNAPSHOT_SCHEDULE_RUN_REQUEUE_STATUSES], ['requeued', 'skipped']);
  assert.equal(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_TRIGGER, 'only scheduled runs are requeued');
  assert.equal(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_CATCHUP, 'catchup policy backfills the run');
  assert.equal(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_MISSING, 'schedule not found');
  assert.equal(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_PAUSED, 'schedule paused');
  assert.equal(
    SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_ALREADY_SCHEDULED,
    'next run already scheduled',
  );
  assert.equal(MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS, 60_000);
  assert.equal(MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS, 2_592_000_000);
});

test('parses run ledger query filters and rejects malformed input', () => {
  const base = parseSnapshotScheduleRunLedgerQuery(
    new URL('http://localhost/snapshots/schedules/runs'),
  );
  assert.deepEqual(base, {
    limit: DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT,
    before: null,
    scheduleId: null,
    status: null,
  });
  const filtered = parseSnapshotScheduleRunLedgerQuery(
    new URL(
      'http://localhost/snapshots/schedules/runs?limit=100&before=r5&scheduleId=c2&status=abandoned',
    ),
  );
  assert.deepEqual(filtered, { limit: 100, before: 'r5', scheduleId: 'c2', status: 'abandoned' });
  assert.equal(MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT, 100);
  assert.deepEqual([...SNAPSHOT_SCHEDULE_RUN_LEDGER_QUERY_KEYS].sort(), [
    'before',
    'limit',
    'scheduleId',
    'status',
  ]);
  assert.deepEqual([...SNAPSHOT_SCHEDULE_RUN_STATUSES], [
    'running',
    'captured',
    'failed',
    'replaced',
    'lease_lost',
    'cancelled',
    'abandoned',
  ]);
  assert.ok(SNAPSHOT_SCHEDULE_RUN_ID_PATTERN.test('r1'));
  assert.equal(SNAPSHOT_SCHEDULE_RUN_ID_PATTERN.test('r0'), false);
  const badQueries = [
    '?limit=0',
    '?limit=101',
    '?limit=abc',
    '?limit=',
    '?before=r0',
    '?before=run1',
    '?scheduleId=d1',
    '?status=paused',
    '?nope=1',
  ];
  for (const query of badQueries) {
    assert.throws(
      () => parseSnapshotScheduleRunLedgerQuery(new URL(`http://localhost/runs${query}`)),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  }
  assert.equal(
    parseSnapshotScheduleRunLedgerSummaryQuery(
      new URL('http://localhost/snapshots/schedules/runs/summary'),
    ),
    null,
  );
  assert.equal(
    parseSnapshotScheduleRunLedgerSummaryQuery(
      new URL('http://localhost/snapshots/schedules/runs/summary?scheduleId=c2'),
    ),
    'c2',
  );
  for (const query of ['?scheduleId=d1', '?limit=5', '?nope=1']) {
    assert.throws(
      () =>
        parseSnapshotScheduleRunLedgerSummaryQuery(new URL(`http://localhost/summary${query}`)),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  }
  assert.equal(
    parseSnapshotScheduleRunCancelQuery(new URL('http://localhost/cancel')),
    'cancelled by operator',
  );
  assert.equal(
    parseSnapshotScheduleRunCancelQuery(new URL('http://localhost/cancel?reason=maintenance')),
    'maintenance',
  );
  assert.equal(
    parseSnapshotScheduleRunCancelQuery(
      new URL(`http://localhost/cancel?reason=${'x'.repeat(200)}`),
    ).length,
    200,
  );
  for (const query of ['?reason=', '?reason=' + 'x'.repeat(201), '?extra=1', '?reason=a&nope=1']) {
    assert.throws(
      () => parseSnapshotScheduleRunCancelQuery(new URL(`http://localhost/cancel${query}`)),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  }
  assert.equal(parseSnapshotScheduleRunCompactQuery(new URL('http://localhost/compact')), null);
  assert.equal(
    parseSnapshotScheduleRunCompactQuery(new URL('http://localhost/compact?retentionMs=60000')),
    60_000,
  );
  assert.equal(
    parseSnapshotScheduleRunCompactQuery(
      new URL(
        `http://localhost/compact?retentionMs=${MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS}`,
      ),
    ),
    MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS,
  );
  for (const query of [
    '?retentionMs=',
    '?retentionMs=59999',
    '?retentionMs=0',
    '?retentionMs=-60000',
    '?retentionMs=60000.5',
    `?retentionMs=${MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS + 1}`,
    '?retentionMs=abc',
    '?extra=1',
    '?retentionMs=60000&extra=1',
  ]) {
    assert.throws(
      () => parseSnapshotScheduleRunCompactQuery(new URL(`http://localhost/compact${query}`)),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  }
});

test('records running runs, settles them idempotently and keeps durable identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-'));
  try {
    const file = join(root, 'nested', 'ledger.json');
    let clockMs = BASE_MS + 1_000;
    const ledger = new SnapshotScheduleRunLedger({ file, capacity: 32, now: () => clockMs });
    const first = ledger.startRun(startInput({ startedAtMs: BASE_MS }));
    assert.equal(first.runId, 'r1');
    assert.equal(first.status, 'running');
    assert.equal(first.startedAt, BASE_ISO);
    assert.equal(first.finishedAt, null);
    assert.equal(first.abandonedAt, null);
    assert.equal(first.scheduledFor, null);
    assert.equal(first.snapshotId, null);
    assert.equal(first.error, null);
    assert.equal(first.jobId, null);

    const second = ledger.startRun(
      startInput({
        scheduleId: 'c2',
        table: 'events',
        trigger: 'schedule',
        retryOf: 'j1',
        scheduledForMs: BASE_MS - 60_000,
        holderId: 'node-b',
      }),
    );
    assert.equal(second.runId, 'r2');
    assert.equal(second.scheduledFor, new Date(BASE_MS - 60_000).toISOString());
    assert.equal(second.startedAt, new Date(clockMs).toISOString());

    const third = ledger.startRun(startInput({ scheduledForMs: null }));
    assert.equal(third.runId, 'r3');
    assert.equal(third.scheduledFor, null);

    clockMs = BASE_MS + 5_000;
    const captured = ledger.completeRun('r1', {
      status: 'captured',
      snapshotId: 's1',
      jobId: 'j1',
      finishedAtMs: BASE_MS + 5_000,
    });
    assert.ok(captured !== null);
    assert.equal(captured.status, 'captured');
    assert.equal(captured.snapshotId, 's1');
    assert.equal(captured.jobId, 'j1');
    assert.equal(captured.error, null);
    assert.equal(captured.finishedAt, new Date(BASE_MS + 5_000).toISOString());
    assert.equal(captured.abandonedAt, null);
    assert.equal(captured.reason, null);

    const duplicate = ledger.completeRun('r1', {
      status: 'failed',
      error: 'E_LATE: too late',
      jobId: 'j9',
    });
    assert.ok(duplicate !== null);
    assert.equal(duplicate.status, 'captured');
    assert.equal(duplicate.snapshotId, 's1');
    assert.equal(duplicate.jobId, 'j1');

    clockMs = BASE_MS + 6_000;
    const failed = ledger.completeRun('r2', {
      status: 'failed',
      error: 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT: slow capture',
      reason: 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT',
      jobId: 'j2',
    });
    assert.ok(failed !== null);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.snapshotId, null);
    assert.equal(failed.error, 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT: slow capture');
    assert.equal(failed.reason, 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT');
    assert.equal(failed.finishedAt, new Date(BASE_MS + 6_000).toISOString());

    const leaseLost = ledger.completeRun('r3', {
      status: 'lease_lost',
      reason: SNAPSHOT_SCHEDULE_RUN_LEASE_LOST_REASON,
      snapshotId: 's3',
      finishedAtMs: BASE_MS + 7_000,
    });
    assert.ok(leaseLost !== null);
    assert.equal(leaseLost.status, 'lease_lost');
    assert.equal(leaseLost.snapshotId, 's3');
    assert.equal(leaseLost.error, null);
    assert.equal(leaseLost.reason, SNAPSHOT_SCHEDULE_RUN_LEASE_LOST_REASON);

    assert.equal(ledger.completeRun('r99', { status: 'failed' }), null);

    const document = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(document['schema'], 3);
    assert.equal(document['nextSequence'], 4);
    const storedRuns = document['runs'] as Record<string, unknown>[];
    assert.deepEqual(
      storedRuns.map((run) => run['runId']),
      ['r1', 'r2', 'r3'],
    );

    const reopened = new SnapshotScheduleRunLedger({ file, now: () => BASE_MS });
    const page = reopened.list('tenant-a', { limit: 10 });
    assert.deepEqual(
      page.runs.map((run) => [run.runId, run.status]),
      [
        ['r3', 'lease_lost'],
        ['r2', 'failed'],
        ['r1', 'captured'],
      ],
    );
    assert.equal(page.nextBefore, null);
    const next = reopened.startRun(startInput({ startedAtMs: BASE_MS + 8_000 }));
    assert.equal(next.runId, 'r4');

    const memory = new SnapshotScheduleRunLedger();
    assert.equal(memory.list('tenant-a').runs.length, 0);
    const inMemory = memory.startRun(startInput());
    assert.equal(inMemory.runId, 'r1');
    assert.equal(memory.completeRun('r1', { status: 'captured', snapshotId: 's1' })?.status, 'captured');
    assert.equal(memory.list('tenant-a').runs[0]?.snapshotId, 's1');
    assert.equal(memory.completeRun('missing', { status: 'failed' }), null);
    assert.deepEqual(
      memory.recoverAbandoned((record) => record.runId === 'r1', BASE_MS + 9_000),
      [],
    );
    assert.equal(memory.list('tenant-a').runs.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lists runs with cursor paging, filters and tenant isolation', () => {
  const ledger = new SnapshotScheduleRunLedger({ now: () => BASE_MS });
  ledger.startRun(startInput());
  ledger.startRun(startInput({ scheduleId: 'c2' }));
  ledger.startRun(startInput({ tenant: 'tenant-b' }));
  ledger.startRun(startInput({ scheduleId: 'c2', trigger: 'schedule', scheduledForMs: BASE_MS }));
  ledger.completeRun('r1', { status: 'captured', snapshotId: 's1', jobId: 'j1' });
  ledger.completeRun('r2', { status: 'failed', error: 'E_X: failed', jobId: 'j2' });
  ledger.completeRun('r3', { status: 'captured', snapshotId: 's2', jobId: 'j3' });

  const all = ledger.list('tenant-a');
  assert.deepEqual(
    all.runs.map((run) => run.runId),
    ['r4', 'r2', 'r1'],
  );
  assert.equal(all.nextBefore, null);
  assert.equal(ledger.list('tenant-b').runs[0]?.runId, 'r3');
  assert.equal(ledger.list('tenant-c').runs.length, 0);

  const firstPage = ledger.list('tenant-a', { limit: 2 });
  assert.deepEqual(
    firstPage.runs.map((run) => run.runId),
    ['r4', 'r2'],
  );
  assert.equal(firstPage.nextBefore, 'r2');
  const secondPage = ledger.list('tenant-a', { limit: 2, before: 'r2' });
  assert.deepEqual(
    secondPage.runs.map((run) => run.runId),
    ['r1'],
  );
  assert.equal(secondPage.nextBefore, null);

  const c2 = ledger.list('tenant-a', { scheduleId: 'c2' });
  assert.deepEqual(
    c2.runs.map((run) => run.runId),
    ['r4', 'r2'],
  );
  const failed = ledger.list('tenant-a', { status: 'failed' });
  assert.deepEqual(
    failed.runs.map((run) => run.runId),
    ['r2'],
  );
  const running = ledger.list('tenant-a', { status: 'running' });
  assert.deepEqual(
    running.runs.map((run) => run.runId),
    ['r4'],
  );
  const c2Running = ledger.list('tenant-a', { scheduleId: 'c2', status: 'running', limit: 1 });
  assert.deepEqual(
    c2Running.runs.map((run) => run.runId),
    ['r4'],
  );
  assert.equal(c2Running.nextBefore, null);
});

test('recovers abandoned runs while protecting active holders and other tenants', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-'));
  try {
    const file = join(root, 'ledger.json');
    const ledger = new SnapshotScheduleRunLedger({ file, now: () => BASE_MS });
    ledger.startRun(startInput({ holderId: 'peer-1' }));
    ledger.startRun(startInput({ scheduleId: 'c2', holderId: 'peer-2' }));
    ledger.startRun(startInput({ tenant: 'tenant-b', holderId: 'peer-3' }));
    ledger.startRun(startInput({ tenant: 'tenant-a', holderId: 'peer-done' }));
    ledger.completeRun('r4', { status: 'captured', snapshotId: 's4', jobId: 'j4' });
    const before = readFileSync(file, 'utf8');

    const abandoned = ledger.recoverAbandoned(
      (record) => record.runId === 'r2',
      BASE_MS + 10_000,
      'tenant-a',
    );
    assert.deepEqual(
      abandoned.map((run) => run.runId),
      ['r1'],
    );
    assert.equal(abandoned[0]?.status, 'abandoned');
    assert.equal(abandoned[0]?.abandonedAt, new Date(BASE_MS + 10_000).toISOString());
    assert.equal(abandoned[0]?.finishedAt, null);

    const afterFirst = JSON.parse(readFileSync(file, 'utf8')) as {
      runs: Array<Record<string, unknown>>;
    };
    const byId = new Map(afterFirst.runs.map((run) => [String(run['runId']), run]));
    assert.equal(byId.get('r1')?.['status'], 'abandoned');
    assert.equal(byId.get('r2')?.['status'], 'running');
    assert.equal(byId.get('r2')?.['abandonedAt'], null);
    assert.equal(byId.get('r3')?.['status'], 'running');
    assert.equal(byId.get('r4')?.['status'], 'captured');

    const again = ledger.recoverAbandoned(() => true, BASE_MS + 11_000, 'tenant-a');
    assert.deepEqual(again, []);

    const otherTenant = ledger.recoverAbandoned(() => false, BASE_MS + 12_000, 'tenant-b');
    assert.deepEqual(
      otherTenant.map((run) => run.runId),
      ['r3'],
    );
    const allTenants = ledger.recoverAbandoned(() => false, BASE_MS + 13_000);
    assert.deepEqual(
      allTenants.map((run) => run.runId),
      ['r2'],
    );

    const fifth = ledger.startRun(startInput({ holderId: 'peer-default' }));
    assert.equal(fifth.runId, 'r5');
    const defaultClock = ledger.recoverAbandoned(() => false);
    assert.deepEqual(
      defaultClock.map((run) => [run.runId, run.abandonedAt]),
      [['r5', BASE_ISO]],
    );

    const late = ledger.completeRun('r1', {
      status: 'captured',
      snapshotId: 's-late',
      jobId: 'j-late',
      finishedAtMs: BASE_MS + 20_000,
    });
    assert.ok(late !== null);
    assert.equal(late.status, 'abandoned');
    assert.equal(late.snapshotId, null);
    assert.equal(late.finishedAt, null);
    assert.notEqual(readFileSync(file, 'utf8'), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects non-finite run timestamps and skips the clock on no-op recovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-'));
  try {
    const file = join(root, 'ledger.json');
    let clockReads = 0;
    const ledger = new SnapshotScheduleRunLedger({
      file,
      now: () => {
        clockReads += 1;
        throw new Error('clock unavailable');
      },
    });
    assert.deepEqual(ledger.recoverAbandoned(() => false, Number.NaN), []);
    assert.equal(existsSync(file), false);
    assert.equal(clockReads, 0);

    const invalid = (action: () => unknown, label: string): void => {
      assert.throws(action, (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VALIDATION_FAILED');
        assert.equal(error.message, `${label} must be a finite millisecond value`);
        return true;
      });
    };
    invalid(() => ledger.startRun(startInput({ startedAtMs: Number.NaN })), 'schedule run start');
    invalid(
      () =>
        ledger.startRun(
          startInput({ startedAtMs: BASE_MS, scheduledForMs: Number.POSITIVE_INFINITY }),
        ),
      'schedule run scheduledFor',
    );
    assert.equal(existsSync(file), false);

    ledger.startRun(startInput({ startedAtMs: BASE_MS }));
    invalid(
      () => ledger.completeRun('r1', { status: 'captured', finishedAtMs: Number.NaN }),
      'schedule run finish',
    );
    invalid(() => ledger.recoverAbandoned(() => false, Number.NaN), 'schedule run recovery');
    const runs = ledger.list('tenant-a').runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, 'running');
    assert.equal(runs[0]?.abandonedAt, null);
    assert.equal(runs[0]?.finishedAt, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tolerates damaged ledger documents and skips malformed records', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-'));
  try {
    const cases: Array<[string, unknown]> = [
      ['missing', null],
      ['invalid-json', '{not-json'],
      ['not-object', []],
      ['foreign-schema', { schema: 2, nextSequence: 1, runs: [] }],
      ['runs-not-array', { schema: 1, runs: {} }],
    ];
    for (const [name, content] of cases) {
      const file = join(root, `${name}.json`);
      if (content !== null) {
        writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
      }
      const ledger = new SnapshotScheduleRunLedger({ file, now: () => BASE_MS });
      assert.deepEqual(ledger.list('tenant-a').runs, [], name);
      if (content === null) {
        assert.equal(ledger.completeRun('r1', { status: 'failed' }), null, name);
      }
    }

    const file = join(root, 'malformed-records.json');
    const completed = {
      ...VALID_RECORD,
      runId: 'r5',
      trigger: 'schedule',
      retryOf: 'j2',
      scheduledFor: BASE_ISO,
      finishedAt: new Date(BASE_MS + 5_000).toISOString(),
      status: 'failed',
      error: 'E_X: failed',
      jobId: 'j3',
    };
    const duplicate = { ...VALID_RECORD, runId: 'r5', tenant: 'tenant-b' };
    writeFileSync(
      file,
      JSON.stringify({
        schema: 1,
        nextSequence: 2,
        runs: [...MALFORMED_RECORDS, completed, duplicate],
      }),
    );
    const ledger = new SnapshotScheduleRunLedger({ file, now: () => BASE_MS });
    const listed = ledger.list('tenant-a');
    assert.equal(listed.runs.length, 1);
    assert.equal(listed.runs[0]?.runId, 'r5');
    assert.equal(listed.runs[0]?.retryOf, 'j2');
    assert.equal(listed.runs[0]?.scheduledFor, BASE_ISO);
    assert.equal(listed.runs[0]?.jobId, 'j3');
    assert.equal(listed.runs[0]?.error, 'E_X: failed');
    assert.equal(listed.runs[0]?.status, 'failed');
    assert.equal(ledger.list('tenant-b').runs.length, 0);
    const next = ledger.startRun(startInput());
    assert.equal(next.runId, 'r6');

    const badNextDocuments: unknown[] = [
      {},
      { schema: 1, runs: [] },
      { schema: 1, runs: [], nextSequence: 0 },
      { schema: 1, runs: [], nextSequence: '7' },
    ];
    badNextDocuments.forEach((badNext, index) => {
      const nextFile = join(root, `next-${index}.json`);
      writeFileSync(nextFile, JSON.stringify(badNext));
      const nextLedger = new SnapshotScheduleRunLedger({ file: nextFile, now: () => BASE_MS });
      assert.equal(nextLedger.startRun(startInput()).runId, 'r1');
    });

    const directoryFile = join(root, 'directory-as-ledger');
    mkdirSync(directoryFile);
    const unreadable = new SnapshotScheduleRunLedger({ file: directoryFile });
    assert.deepEqual(unreadable.list('tenant-a').runs, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evicts oldest terminal runs and keeps running records under capacity', () => {
  const ledger = new SnapshotScheduleRunLedger({
    capacity: MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY,
    now: () => BASE_MS,
  });
  for (let index = 0; index < MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_CAPACITY; index += 1) {
    assert.equal(ledger.startRun(startInput()).runId, `r${index + 1}`);
  }
  const overflow = ledger.startRun(startInput());
  assert.equal(overflow.runId, 'r11');
  const overflowing = ledger.list('tenant-a', { limit: 100 });
  assert.equal(overflowing.runs.length, 11);
  assert.ok(overflowing.runs.some((run) => run.runId === 'r1' && run.status === 'running'));

  for (let index = 2; index <= 11; index += 1) {
    const settled = ledger.completeRun(`r${index}`, {
      status: 'captured',
      snapshotId: `s${index}`,
      jobId: `j${index}`,
    });
    assert.equal(settled?.status, 'captured');
  }
  const trimmed = ledger.startRun(startInput());
  assert.equal(trimmed.runId, 'r12');
  const afterTrim = ledger.list('tenant-a', { limit: 100 });
  assert.deepEqual(
    afterTrim.runs
      .map((run) => ({ runId: run.runId, status: run.status }))
      .sort((left, right) => Number(left.runId.slice(1)) - Number(right.runId.slice(1))),
    [
      { runId: 'r1', status: 'running' },
      { runId: 'r4', status: 'captured' },
      { runId: 'r5', status: 'captured' },
      { runId: 'r6', status: 'captured' },
      { runId: 'r7', status: 'captured' },
      { runId: 'r8', status: 'captured' },
      { runId: 'r9', status: 'captured' },
      { runId: 'r10', status: 'captured' },
      { runId: 'r11', status: 'captured' },
      { runId: 'r12', status: 'running' },
    ],
  );
  assert.equal(ledger.completeRun('r2', { status: 'failed' }), null);
  assert.equal(ledger.completeRun('r3', { status: 'failed' }), null);
});

test('reports persistence failures with the schedule state error code', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-'));
  try {
    const blocker = join(root, 'blocker');
    writeFileSync(blocker, 'not a directory');
    const blocked = new SnapshotScheduleRunLedger({
      file: join(blocker, 'ledger.json'),
      now: () => BASE_MS,
    });
    assert.throws(
      () => blocked.startRun(startInput()),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
    );

    const directoryFile = join(root, 'directory-ledger');
    mkdirSync(directoryFile);
    const invalidTarget = new SnapshotScheduleRunLedger({
      file: directoryFile,
      now: () => BASE_MS,
    });
    assert.throws(
      () => invalidTarget.startRun(startInput()),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
    );
    const leftovers = readdirSync(root).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects invalid run ledger options at server creation', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-'));
  try {
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () =>
        createNovaServer(config, {
          snapshotSchedules: { autoTickMs: null },
          snapshotScheduleRunLedger: { capacity: 1 },
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'snapshotScheduleRunLedger.capacity',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('serves the schedule run ledger over HTTP with filters, paging and validation', async () => {
  let clockMs = BASE_MS;
  const customRoot = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-custom-'));
  const stateFile = join(customRoot, 'custom-ledger.json');
  const started = await startServer({
    clock: () => clockMs,
    backend: new InMemoryStorageBackend(),
    stateFile,
  });
  try {
    await seedOrders(started.base);
    const created = await call(started.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
    });
    assertOk(created);
    const empty = await call(started.base, 'GET', '/snapshots/schedules/runs');
    assertOk(empty);
    assert.deepEqual(resultsArray(empty, 'runs'), []);
    assert.equal(resultsOf(empty)['nextBefore'], null);

    const manual = await call(started.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(manual);
    assert.ok(existsSync(stateFile));
    assert.equal(existsSync(join(started.root, SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE)), false);

    const afterManual = await call(started.base, 'GET', '/snapshots/schedules/runs');
    assertOk(afterManual);
    const manualRuns = resultsArray(afterManual, 'runs');
    assert.equal(manualRuns.length, 1);
    assert.equal(manualRuns[0]!['runId'], 'r1');
    assert.equal(manualRuns[0]!['tenant'], 'default');
    assert.equal(manualRuns[0]!['scheduleId'], 'c1');
    assert.equal(manualRuns[0]!['table'], 'orders');
    assert.equal(manualRuns[0]!['trigger'], 'manual');
    assert.equal(manualRuns[0]!['status'], 'captured');
    assert.equal(manualRuns[0]!['snapshotId'], 's1');
    assert.equal(manualRuns[0]!['jobId'], 'j1');
    assert.equal(manualRuns[0]!['holderId'], 'node-a');
    assert.equal(manualRuns[0]!['scheduledFor'], null);
    assert.equal(manualRuns[0]!['abandonedAt'], null);
    assert.equal(manualRuns[0]!['error'], null);
    assert.equal(manualRuns[0]!['reason'], null);
    assert.equal(manualRuns[0]!['startedAt'], BASE_ISO);
    assert.equal(manualRuns[0]!['finishedAt'], BASE_ISO);

    clockMs = BASE_MS + 60_000;
    const tick = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(tick);
    const ticked = resultsOf(tick)['runs'] as Record<string, unknown>[];
    assert.equal(ticked.length, 1);
    const afterTick = await call(started.base, 'GET', '/snapshots/schedules/runs');
    const tickRuns = resultsArray(afterTick, 'runs');
    assert.deepEqual(
      tickRuns.map((run) => run['runId']),
      ['r2', 'r1'],
    );
    assert.equal(tickRuns[0]!['trigger'], 'schedule');
    assert.equal(tickRuns[0]!['scheduledFor'], new Date(BASE_MS + 60_000).toISOString());
    assert.equal(tickRuns[0]!['status'], 'captured');
    assert.equal(tickRuns[0]!['reason'], null);
    assert.equal(tickRuns[0]!['snapshotId'], 's2');
    assert.equal(tickRuns[0]!['jobId'], 'j2');

    const summary = await call(started.base, 'GET', '/snapshots/schedules/runs/summary');
    assertOk(summary);
    const summaryBody = resultsOf(summary)['summary'] as Record<string, unknown>;
    assert.equal(summaryBody['total'], 2);
    assert.equal(summaryBody['captured'], 2);
    assert.equal(summaryBody['unsuccessful'], 0);
    assert.equal(summaryBody['running'], 0);
    assert.deepEqual(summaryBody['reasons'], []);
    assert.deepEqual(
      (summaryBody['schedules'] as Record<string, unknown>[]).map((entry) => [
        entry['scheduleId'],
        entry['total'],
        entry['captured'],
      ]),
      [['c1', 2, 2]],
    );
    const filteredSummary = await call(
      started.base,
      'GET',
      '/snapshots/schedules/runs/summary?scheduleId=c1',
    );
    assertOk(filteredSummary);
    assert.equal(
      (resultsOf(filteredSummary)['summary'] as Record<string, unknown>)['total'],
      2,
    );
    const emptySummary = await call(
      started.base,
      'GET',
      '/snapshots/schedules/runs/summary?scheduleId=c9',
    );
    assertOk(emptySummary);
    assert.equal(
      (resultsOf(emptySummary)['summary'] as Record<string, unknown>)['total'],
      0,
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/schedules/runs/summary?limit=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(started.base, 'GET', '/snapshots/schedules/runs/summary?scheduleId=d1'),
      400,
      'E_VALIDATION_FAILED',
    );

    const paged = await call(started.base, 'GET', '/snapshots/schedules/runs?limit=1');
    assertOk(paged);
    const firstPage = resultsArray(paged, 'runs');
    assert.deepEqual(
      firstPage.map((run) => run['runId']),
      ['r2'],
    );
    assert.equal(resultsOf(paged)['nextBefore'], 'r2');
    const older = await call(started.base, 'GET', '/snapshots/schedules/runs?limit=1&before=r2');
    assertOk(older);
    assert.deepEqual(
      resultsArray(older, 'runs').map((run) => run['runId']),
      ['r1'],
    );
    assert.equal(resultsOf(older)['nextBefore'], null);

    const filtered = await call(
      started.base,
      'GET',
      '/snapshots/schedules/runs?scheduleId=c1&status=captured&limit=10',
    );
    assertOk(filtered);
    assert.equal(resultsArray(filtered, 'runs').length, 2);
    const running = await call(started.base, 'GET', '/snapshots/schedules/runs?status=running');
    assertOk(running);
    assert.deepEqual(resultsArray(running, 'runs'), []);
    const otherSchedule = await call(
      started.base,
      'GET',
      '/snapshots/schedules/runs?scheduleId=c9',
    );
    assertOk(otherSchedule);
    assert.deepEqual(resultsArray(otherSchedule, 'runs'), []);

    for (const query of [
      '?limit=0',
      '?limit=101',
      '?limit=x',
      '?before=x1',
      '?scheduleId=d1',
      '?status=paused',
      '?nope=1',
    ]) {
      const bad = await call(started.base, 'GET', `/snapshots/schedules/runs${query}`);
      assertProblem(bad, 400, 'E_VALIDATION_FAILED');
    }

    const recoveredEmpty = await call(started.base, 'POST', '/snapshots/schedules/runs/recover', {});
    assertOk(recoveredEmpty);
    const emptyAbandoned = resultsOf(recoveredEmpty)['abandoned'];
    assert.ok(Array.isArray(emptyAbandoned));
    assert.equal((emptyAbandoned as unknown[]).length, 0);
    const recoverWithQuery = await call(
      started.base,
      'POST',
      '/snapshots/schedules/runs/recover?x=1',
      {},
    );
    assertProblem(recoverWithQuery, 400, 'E_VALIDATION_FAILED');
    const recoverWithBody = await call(started.base, 'POST', '/snapshots/schedules/runs/recover', {
      force: true,
    });
    assertProblem(recoverWithBody, 400, 'E_VALIDATION_FAILED');
  } finally {
    await started.close();
    rmSync(customRoot, { recursive: true, force: true });
  }
});

test('records running jobs, recovers abandoned runs and protects live leases over HTTP', async () => {
  let clockMs = BASE_MS;
  const inner = new InMemoryStorageBackend();
  const hook = new HookBackend(inner);
  const started = await startServer({
    clock: () => clockMs,
    holderId: 'node-a',
    backend: hook,
  });
  try {
    await seedOrders(started.base);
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
    hook.onUpload = async () => {
      hook.onUpload = null;
      await new Promise<void>((resolve) => {
        releaseUpload = resolve;
        uploadStarted!();
      });
    };
    const pendingRun = call(started.base, 'POST', '/snapshots/schedules/c1/run', {});
    await startedUpload;
    const inFlight = await call(started.base, 'GET', '/snapshots/schedules/runs?status=running');
    assertOk(inFlight);
    const running = resultsArray(inFlight, 'runs');
    assert.equal(running.length, 1);
    assert.equal(running[0]!['runId'], 'r1');
    assert.equal(running[0]!['holderId'], 'node-a');
    assert.equal(running[0]!['finishedAt'], null);
    releaseUpload!();
    const completed = await pendingRun;
    assertOk(completed);
    const settled = await call(started.base, 'GET', '/snapshots/schedules/runs?status=captured');
    assertOk(settled);
    assert.equal(resultsArray(settled, 'runs').length, 1);
    assert.equal(resultsArray(settled, 'runs')[0]!['reason'], null);
    const liveSummary = await call(started.base, 'GET', '/snapshots/schedules/runs/summary');
    assertOk(liveSummary);
    const liveBody = resultsOf(liveSummary)['summary'] as Record<string, unknown>;
    assert.equal(liveBody['total'], 1);
    assert.equal(liveBody['captured'], 1);
    assert.equal(liveBody['unsuccessful'], 0);
    assert.deepEqual(liveBody['capturedDurationMs'], { average: 0, max: 0 });

    const ledgerFile = join(started.root, SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE);
    const external = new SnapshotScheduleRunLedger({ file: ledgerFile, now: () => clockMs });
    const orphanA = external.startRun({
      tenant: 'default',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'schedule',
      retryOf: null,
      holderId: 'peer-1',
    });
    assert.equal(orphanA.runId, 'r2');
    const orphanB = external.startRun({
      tenant: 'default',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'schedule',
      retryOf: null,
      holderId: 'peer-2',
    });
    assert.equal(orphanB.runId, 'r3');
    const leaseDirectory = join(started.root, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
    const leaseFile = snapshotScheduleRunLeaseFile(leaseDirectory, 'default', 'c1');
    const held = acquireExtensionLedgerLease({
      file: leaseFile,
      holderId: 'peer-2',
      leaseMs: 55_000,
      now: () => clockMs,
    });
    assert.equal(held.acquired, true);

    const firstRecover = await call(started.base, 'POST', '/snapshots/schedules/runs/recover', {});
    assertOk(firstRecover);
    const firstAbandoned = resultsOf(firstRecover)['abandoned'] as Record<string, unknown>[];
    assert.deepEqual(
      firstAbandoned.map((run) => run['runId']),
      ['r2'],
    );
    assert.equal(firstAbandoned[0]!['status'], 'abandoned');
    assert.equal(firstAbandoned[0]!['abandonedAt'], BASE_ISO);
    assert.equal(firstAbandoned[0]!['reason'], SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON);
    const stillRunning = await call(started.base, 'GET', '/snapshots/schedules/runs?status=running');
    assertOk(stillRunning);
    assert.deepEqual(
      resultsArray(stillRunning, 'runs').map((run) => run['runId']),
      ['r3'],
    );

    clockMs = BASE_MS + 60_000;
    const secondRecover = await call(started.base, 'POST', '/snapshots/schedules/runs/recover', {});
    assertOk(secondRecover);
    const secondAbandoned = resultsOf(secondRecover)['abandoned'] as Record<string, unknown>[];
    assert.deepEqual(
      secondAbandoned.map((run) => run['runId']),
      ['r3'],
    );
    assert.equal(secondAbandoned[0]!['abandonedAt'], new Date(BASE_MS + 60_000).toISOString());

    const abandonedList = await call(
      started.base,
      'GET',
      '/snapshots/schedules/runs?status=abandoned',
    );
    assertOk(abandonedList);
    assert.deepEqual(
      resultsArray(abandonedList, 'runs').map((run) => run['runId']),
      ['r3', 'r2'],
    );
    const events = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_abandoned&limit=10',
    );
    assertOk(events);
    const abandonedEvents = resultsArray(events, 'events');
    assert.equal(abandonedEvents.length, 2);
    assert.ok(
      abandonedEvents.some((event) =>
        String(event['summary']).includes('run r2 held by peer-1 was abandoned'),
      ),
    );
    assert.ok(
      abandonedEvents.some((event) =>
        String(event['summary']).includes('run r3 held by peer-2 was abandoned'),
      ),
    );
    const abandonedSummary = await call(started.base, 'GET', '/snapshots/schedules/runs/summary');
    assertOk(abandonedSummary);
    const abandonedBody = resultsOf(abandonedSummary)['summary'] as Record<string, unknown>;
    assert.equal(abandonedBody['total'], 3);
    assert.equal(abandonedBody['captured'], 1);
    assert.equal(abandonedBody['abandoned'], 2);
    assert.equal(abandonedBody['unsuccessful'], 2);
    assert.deepEqual(abandonedBody['reasons'], [
      { reason: SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON, count: 2 },
    ]);
    assert.deepEqual(
      (abandonedBody['schedules'] as Record<string, unknown>[]).map((entry) => [
        entry['scheduleId'],
        entry['total'],
        entry['abandoned'],
      ]),
      [['c1', 3, 2]],
    );
  } finally {
    await started.close();
  }
});

test('recovers runs left running by a crashed process on the next startup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-restart-'));
  let clockMs = BASE_MS;
  const first = await startServer({
    clock: () => clockMs,
    holderId: 'node-a',
    backend: new InMemoryStorageBackend(),
    root,
    cleanupRoot: false,
  });
  try {
    await seedOrders(first.base);
    const created = await call(first.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 2 },
    });
    assertOk(created);
    const manual = await call(first.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(manual);
  } finally {
    await first.close();
  }
  try {
    const ledgerFile = join(root, SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE);
    const crashed = new SnapshotScheduleRunLedger({ file: ledgerFile, now: () => clockMs });
    const orphan = crashed.startRun({
      tenant: 'default',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'schedule',
      retryOf: null,
      holderId: 'node-crashed',
      scheduledForMs: BASE_MS + 60_000,
    });
    assert.equal(orphan.runId, 'r2');
    assert.equal(existsSync(ledgerFile), true);

    clockMs = BASE_MS + 120_000;
    const second = await startServer({
      clock: () => clockMs,
      holderId: 'node-b',
      backend: new InMemoryStorageBackend(),
      root,
      cleanupRoot: false,
    });
    try {
      const runs = await call(second.base, 'GET', '/snapshots/schedules/runs?status=abandoned');
      assertOk(runs);
      const abandoned = resultsArray(runs, 'runs');
      assert.equal(abandoned.length, 1);
      assert.equal(abandoned[0]!['runId'], 'r2');
      assert.equal(abandoned[0]!['holderId'], 'node-crashed');
      assert.equal(abandoned[0]!['abandonedAt'], new Date(BASE_MS + 120_000).toISOString());
      assert.equal(abandoned[0]!['reason'], SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON);
      const captured = await call(second.base, 'GET', '/snapshots/schedules/runs?status=captured');
      assertOk(captured);
      assert.deepEqual(
        resultsArray(captured, 'runs').map((run) => run['runId']),
        ['r1'],
      );
      const events = await call(
        second.base,
        'GET',
        '/snapshots/events/history?type=schedule.run_abandoned&limit=10',
      );
      assertOk(events);
      const recoveredEvents = resultsArray(events, 'events');
      assert.equal(recoveredEvents.length, 1);
      assert.ok(
        String(recoveredEvents[0]!['summary']).includes('run r2 held by node-crashed was abandoned'),
      );
      const next = await call(second.base, 'POST', '/snapshots/schedules/c1/run', {});
      assertOk(next);
      const afterNext = await call(second.base, 'GET', '/snapshots/schedules/runs');
      assertOk(afterNext);
      assert.equal(resultsArray(afterNext, 'runs')[0]!['runId'], 'r3');
    } finally {
      await second.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('summarizes statuses, cancellation reasons and captured durations', () => {
  const ledger = new SnapshotScheduleRunLedger({ capacity: 32, now: () => BASE_MS });
  ledger.startRun(startInput({ startedAtMs: BASE_MS }));
  ledger.startRun(startInput({ startedAtMs: BASE_MS + 10_000 }));
  ledger.startRun(startInput({ startedAtMs: BASE_MS }));
  ledger.startRun(startInput({ scheduleId: 'c1', startedAtMs: BASE_MS }));
  ledger.startRun(startInput({ scheduleId: 'c1', startedAtMs: BASE_MS }));
  ledger.startRun(startInput({ scheduleId: 'c2', startedAtMs: BASE_MS }));
  ledger.startRun(startInput({ scheduleId: 'c2', startedAtMs: BASE_MS }));
  ledger.startRun(startInput({ tenant: 'tenant-b', startedAtMs: BASE_MS }));
  ledger.completeRun('r1', {
    status: 'captured',
    snapshotId: 's1',
    finishedAtMs: BASE_MS + 5_000,
  });
  ledger.completeRun('r2', {
    status: 'captured',
    snapshotId: 's2',
    finishedAtMs: BASE_MS + 13_000,
  });
  ledger.completeRun('r3', {
    status: 'failed',
    error: 'E_ALPHA: down',
    reason: 'alpha',
    finishedAtMs: BASE_MS + 1_000,
  });
  ledger.completeRun('r4', {
    status: 'replaced',
    reason: 'beta',
    finishedAtMs: BASE_MS + 1_000,
  });
  ledger.completeRun('r5', {
    status: 'replaced',
    reason: 'beta',
    finishedAtMs: BASE_MS + 1_000,
  });
  ledger.completeRun('r6', {
    status: 'lease_lost',
    reason: 'gamma',
    finishedAtMs: BASE_MS + 1_000,
  });
  ledger.completeRun('r8', {
    status: 'captured',
    snapshotId: 's8',
    finishedAtMs: BASE_MS + 3_000,
  });
  assert.deepEqual(
    ledger.recoverAbandoned(() => false, BASE_MS + 2_000).map((run) => run.runId),
    ['r7'],
  );
  ledger.startRun(startInput({ scheduleId: 'c2', startedAtMs: BASE_MS + 2_000 }));

  const summary = ledger.summary('tenant-a');
  assert.deepEqual(
    {
      total: summary.total,
      running: summary.running,
      captured: summary.captured,
      failed: summary.failed,
      replaced: summary.replaced,
      lease_lost: summary.lease_lost,
      abandoned: summary.abandoned,
      unsuccessful: summary.unsuccessful,
    },
    {
      total: 8,
      running: 1,
      captured: 2,
      failed: 1,
      replaced: 2,
      lease_lost: 1,
      abandoned: 1,
      unsuccessful: 5,
    },
  );
  assert.deepEqual(
    summary.schedules.map((schedule) => ({
      scheduleId: schedule.scheduleId,
      total: schedule.total,
      captured: schedule.captured,
      failed: schedule.failed,
      replaced: schedule.replaced,
      lease_lost: schedule.lease_lost,
      abandoned: schedule.abandoned,
      running: schedule.running,
      unsuccessful: schedule.unsuccessful,
    })),
    [
      {
        scheduleId: 'c1',
        total: 5,
        captured: 2,
        failed: 1,
        replaced: 2,
        lease_lost: 0,
        abandoned: 0,
        running: 0,
        unsuccessful: 3,
      },
      {
        scheduleId: 'c2',
        total: 3,
        captured: 0,
        failed: 0,
        replaced: 0,
        lease_lost: 1,
        abandoned: 1,
        running: 1,
        unsuccessful: 2,
      },
    ],
  );
  assert.deepEqual(summary.reasons, [
    { reason: 'beta', count: 2 },
    { reason: 'alpha', count: 1 },
    { reason: 'gamma', count: 1 },
    { reason: SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON, count: 1 },
  ]);
  assert.deepEqual(summary.capturedDurationMs, { average: 4_000, max: 5_000 });

  const onlyC2 = ledger.summary('tenant-a', { scheduleId: 'c2' });
  assert.equal(onlyC2.total, 3);
  assert.deepEqual(
    onlyC2.schedules.map((schedule) => schedule.scheduleId),
    ['c2'],
  );
  assert.equal(onlyC2.capturedDurationMs, null);
  const unknown = ledger.summary('tenant-a', { scheduleId: 'c9' });
  assert.equal(unknown.total, 0);
  assert.deepEqual(unknown.schedules, []);
  assert.deepEqual(unknown.reasons, []);
  assert.equal(unknown.capturedDurationMs, null);

  const other = ledger.summary('tenant-b');
  assert.equal(other.total, 1);
  assert.equal(other.captured, 1);
  assert.deepEqual(other.capturedDurationMs, { average: 3_000, max: 3_000 });
  const empty = ledger.summary('tenant-z');
  assert.equal(empty.total, 0);
  assert.equal(empty.unsuccessful, 0);
  assert.equal(empty.capturedDurationMs, null);
});

test('validates completion reasons and migrates schema 1 ledgers with null reasons', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-reason-'));
  try {
    const file = join(root, 'ledger.json');
    const legacyRun = (
      runId: string,
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      runId,
      tenant: 'tenant-a',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'manual',
      retryOf: null,
      scheduledFor: null,
      holderId: 'node-a',
      startedAt: BASE_ISO,
      finishedAt: BASE_ISO,
      abandonedAt: null,
      status: 'captured',
      snapshotId: 's1',
      error: null,
      jobId: 'j1',
      ...overrides,
    });
    writeFileSync(
      file,
      JSON.stringify({
        schema: 1,
        nextSequence: 3,
        runs: [
          legacyRun('r1'),
          legacyRun('r2', {
            trigger: 'schedule',
            scheduledFor: BASE_ISO,
            status: 'failed',
            snapshotId: null,
            error: 'E_X: down',
            jobId: null,
          }),
        ],
      }),
    );
    const ledger = new SnapshotScheduleRunLedger({ file, now: () => BASE_MS });
    assert.deepEqual(
      ledger.list('tenant-a').runs.map((run) => [run.runId, run.reason]),
      [
        ['r2', null],
        ['r1', null],
      ],
    );
    const started = ledger.startRun(startInput({ startedAtMs: BASE_MS }));
    assert.equal(started.runId, 'r3');
    const migrated = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(migrated['schema'], 3);
    const stored = migrated['runs'] as Record<string, unknown>[];
    assert.deepEqual(
      stored.map((run) => run['reason']),
      [null, null, null],
    );

    const invalid = (completion: Parameters<SnapshotScheduleRunLedger['completeRun']>[1]): void => {
      assert.throws(
        () => ledger.completeRun('r3', completion),
        (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
      );
    };
    invalid({ status: 'captured', reason: 'not allowed' });
    invalid({ status: 'failed', reason: '' });
    invalid({ status: 'failed', reason: 'x'.repeat(201) });
    const settled = ledger.completeRun('r3', {
      status: 'failed',
      reason: 'x'.repeat(200),
      error: 'E_X: down',
      finishedAtMs: BASE_MS + 1_000,
    });
    assert.equal(settled?.reason?.length, 200);

    writeFileSync(
      file,
      JSON.stringify({
        schema: 2,
        nextSequence: 8,
        runs: [
          legacyRun('r4'),
          legacyRun('r5', { status: 'running', finishedAt: null, snapshotId: null, reason: 'alpha' }),
          legacyRun('r6', { reason: 7 }),
          legacyRun('r7', { finishedAt: null, reason: null }),
        ],
      }),
    );
    const strict = new SnapshotScheduleRunLedger({ file, now: () => BASE_MS });
    assert.deepEqual(
      strict.list('tenant-a').runs.map((run) => run.runId),
      ['r7'],
    );
    const strictSummary = strict.summary('tenant-a');
    assert.equal(strictSummary.captured, 1);
    assert.equal(strictSummary.capturedDurationMs, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('cancelled runs require a reason, stay immutable and load from schema 3 documents', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-cancelled-'));
  try {
    const ledger = new SnapshotScheduleRunLedger({ capacity: 16, now: () => BASE_MS });
    ledger.startRun(startInput({ startedAtMs: BASE_MS }));
    ledger.startRun(startInput({ startedAtMs: BASE_MS }));
    assert.throws(
      () => ledger.completeRun('r1', { status: 'cancelled', finishedAtMs: BASE_MS + 10 }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    assert.throws(
      () =>
        ledger.completeRun('r1', {
          status: 'cancelled',
          reason: 'x'.repeat(201),
          finishedAtMs: BASE_MS + 10,
        }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    const cancelled = ledger.completeRun('r1', {
      status: 'cancelled',
      reason: 'operator maintenance',
      finishedAtMs: BASE_MS + 10,
    });
    assert.equal(cancelled?.status, 'cancelled');
    assert.equal(cancelled?.reason, 'operator maintenance');
    assert.equal(cancelled?.snapshotId, null);
    assert.equal(cancelled?.error, null);
    const late = ledger.completeRun('r1', {
      status: 'captured',
      snapshotId: 's9',
      finishedAtMs: BASE_MS + 20,
    });
    assert.equal(late?.status, 'cancelled');
    assert.equal(late?.snapshotId, null);
    const summary = ledger.summary('tenant-a');
    assert.equal(summary.cancelled, 1);
    assert.equal(summary.running, 1);
    assert.equal(summary.total, 2);
    assert.equal(summary.unsuccessful, 1);
    assert.deepEqual(summary.reasons, [{ reason: 'operator maintenance', count: 1 }]);
    assert.equal(summary.schedules[0]!.cancelled, 1);
    assert.deepEqual(ledger.list('tenant-a', { status: 'cancelled' }).runs.map((r) => r.runId), [
      'r1',
    ]);

    const file = join(root, 'ledger.json');
    const record = (runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      runId,
      tenant: 'tenant-a',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'schedule',
      retryOf: null,
      scheduledFor: BASE_ISO,
      holderId: 'node-a',
      startedAt: BASE_ISO,
      finishedAt: BASE_ISO,
      abandonedAt: null,
      status: 'cancelled',
      reason: 'flushed',
      snapshotId: null,
      error: null,
      jobId: null,
      ...overrides,
    });
    writeFileSync(
      file,
      JSON.stringify({
        schema: 3,
        nextSequence: 6,
        runs: [
          record('r1'),
          record('r2', { reason: null }),
          record('r3', { reason: '' }),
          record('r4', { status: 'captured', reason: null, snapshotId: 's4' }),
        ],
      }),
    );
    const loaded = new SnapshotScheduleRunLedger({ file, now: () => BASE_MS });
    assert.deepEqual(
      loaded.list('tenant-a').runs.map((run) => [run.runId, run.status, run.reason]),
      [
        ['r4', 'captured', null],
        ['r1', 'cancelled', 'flushed'],
      ],
    );

    // Schema 2 documents reject cancelled records and upgrade on the next write.
    writeFileSync(
      file,
      JSON.stringify({
        schema: 2,
        nextSequence: 3,
        runs: [
          record('r1', { status: 'failed', error: 'E_X: down', reason: 'E_X' }),
          record('r2'),
        ],
      }),
    );
    const upgraded = new SnapshotScheduleRunLedger({ file, now: () => BASE_MS });
    assert.deepEqual(upgraded.list('tenant-a').runs.map((run) => run.runId), ['r1']);
    upgraded.startRun(startInput({ startedAtMs: BASE_MS }));
    const document = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(document['schema'], 3);
    assert.equal((document['runs'] as unknown[]).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('retention prunes settled runs older than its window and never drops running runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-retention-'));
  try {
    const file = join(root, 'ledger.json');
    let clockMs = BASE_MS;
    const ledger = new SnapshotScheduleRunLedger({
      file,
      capacity: 32,
      retentionMs: 60_000,
      now: () => clockMs,
    });
    ledger.startRun(startInput({ startedAtMs: BASE_MS }));
    ledger.completeRun('r1', {
      status: 'captured',
      snapshotId: 's1',
      finishedAtMs: BASE_MS + 1_000,
    });
    ledger.startRun(startInput({ startedAtMs: BASE_MS + 2_000 }));
    ledger.startRun(startInput({ startedAtMs: BASE_MS + 3_000 }));
    ledger.completeRun('r3', {
      status: 'failed',
      reason: 'E_X',
      error: 'E_X: down',
      finishedAtMs: BASE_MS + 4_000,
    });

    // At BASE+60_999 the cutoff is BASE+999, one millisecond before r1 settled.
    clockMs = BASE_MS + 60_999;
    ledger.startRun(startInput({ startedAtMs: BASE_MS + 60_999 }));
    assert.deepEqual(
      ledger.list('tenant-a', { limit: 10 }).runs.map((run) => run.runId),
      ['r4', 'r3', 'r2', 'r1'],
    );

    // At BASE+61_000 r1 sits on the cutoff and is evicted; running r2 stays.
    clockMs = BASE_MS + 61_000;
    ledger.startRun(startInput({ startedAtMs: BASE_MS + 61_000 }));
    assert.deepEqual(
      ledger.list('tenant-a', { limit: 10 }).runs.map((run) => run.runId),
      ['r5', 'r4', 'r3', 'r2'],
    );

    // Completing r4 at BASE+70_000 evicts r3 (cutoff BASE+10_000) and keeps
    // both long-lived running records plus the freshly settled run.
    ledger.completeRun('r4', {
      status: 'captured',
      snapshotId: 's4',
      finishedAtMs: BASE_MS + 70_000,
    });
    assert.deepEqual(
      ledger.list('tenant-a', { limit: 10 }).runs.map((run) => run.runId),
      ['r5', 'r4', 'r2'],
    );

    // Recovery trims by the abandoned instant as well.
    const abandoned = ledger.recoverAbandoned(() => false, BASE_MS + 140_000);
    assert.deepEqual(
      abandoned.map((run) => run.runId),
      ['r2', 'r5'],
    );
    assert.deepEqual(
      ledger.list('tenant-a', { limit: 10 }).runs.map((run) => run.runId),
      ['r5', 'r2'],
    );
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(
      (stored['runs'] as Record<string, unknown>[]).map((run) => run['runId']),
      ['r2', 'r5'],
    );

    // An abandoned record whose recovery instant falls out of the window is
    // evicted by the next mutation just like any other settled record.
    ledger.startRun(startInput({ startedAtMs: BASE_MS + 200_001 }));
    assert.deepEqual(
      ledger.list('tenant-a', { limit: 10 }).runs.map((run) => run.runId),
      ['r6'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('compaction enforces retention, capacity and canonical rewrites without touching other tenants', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-compact-'));
  try {
    const file = join(root, 'ledger.json');
    const ledger = new SnapshotScheduleRunLedger({ file, capacity: 16, now: () => BASE_MS });
    ledger.startRun(startInput({ startedAtMs: BASE_MS }));
    ledger.completeRun('r1', {
      status: 'captured',
      snapshotId: 's1',
      finishedAtMs: BASE_MS + 1_000,
    });
    ledger.startRun(startInput({ startedAtMs: BASE_MS + 2_000 }));
    ledger.startRun(startInput({ startedAtMs: BASE_MS + 60_000 }));
    ledger.completeRun('r3', {
      status: 'failed',
      reason: 'E_X',
      error: 'E_X: down',
      finishedAtMs: BASE_MS + 61_000,
    });
    ledger.startRun(startInput({ tenant: 'tenant-b', startedAtMs: BASE_MS }));
    ledger.completeRun('r4', {
      status: 'captured',
      snapshotId: 's2',
      finishedAtMs: BASE_MS + 500,
    });

    assert.throws(
      () => ledger.compact({ retentionMs: MIN_SNAPSHOT_SCHEDULE_RUN_LEDGER_RETENTION_MS - 1 }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    assert.throws(
      () => ledger.compact({ nowMs: Number.NaN }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );

    // Tenant-scoped compaction with a cutoff of BASE+2_000: tenant-a r1
    // expires while running r2, younger r3 and tenant-b r4 stay.
    const first = ledger.compact({
      tenant: 'tenant-a',
      retentionMs: 60_000,
      nowMs: BASE_MS + 62_000,
    });
    assert.deepEqual(first, { kept: 3, removed: ['r1'], rewritten: true });
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(
      (stored['runs'] as Record<string, unknown>[]).map((run) => run['runId']),
      ['r2', 'r3', 'r4'],
    );
    const beforeRepeat = readFileSync(file, 'utf8');
    assert.deepEqual(
      ledger.compact({ tenant: 'tenant-a', retentionMs: 60_000, nowMs: BASE_MS + 62_000 }),
      { kept: 3, removed: [], rewritten: false },
    );
    assert.equal(readFileSync(file, 'utf8'), beforeRepeat);

    // Without a tenant scope the same window also evicts tenant-b r4.
    assert.deepEqual(ledger.compact({ retentionMs: 60_000, nowMs: BASE_MS + 62_000 }), {
      kept: 2,
      removed: ['r4'],
      rewritten: true,
    });
    // Without an explicit override the ledger default (disabled) prunes nothing.
    assert.deepEqual(ledger.compact(), { kept: 2, removed: [], rewritten: false });

    // A tampered document with a duplicate and a malformed entry is cleaned
    // and rewritten canonically even though no valid record is pruned.
    const tampered = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const runs = tampered['runs'] as Record<string, unknown>[];
    runs.push({ ...runs[0] }, { runId: 'bad' });
    writeFileSync(file, JSON.stringify(tampered));
    const cleaned = ledger.compact();
    assert.deepEqual(cleaned, { kept: 2, removed: [], rewritten: true });
    const rewritten = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(
      (rewritten['runs'] as Record<string, unknown>[]).map((run) => run['runId']),
      ['r2', 'r3'],
    );

    // Capacity trimming participates in compaction: a document grown under a
    // larger capacity shrinks to this ledger's bound on the next pass.
    const absorbed = join(root, 'absorbed.json');
    const full = new SnapshotScheduleRunLedger({ file: absorbed, capacity: 16, now: () => BASE_MS });
    for (let index = 0; index < 12; index += 1) {
      const run = full.startRun(startInput({ startedAtMs: BASE_MS + index }));
      full.completeRun(run.runId, {
        status: 'captured',
        snapshotId: `s${index}`,
        finishedAtMs: BASE_MS + index + 1,
      });
    }
    const shrunk = new SnapshotScheduleRunLedger({ file: absorbed, capacity: 10, now: () => BASE_MS });
    assert.deepEqual(shrunk.compact(), {
      kept: 10,
      removed: ['r1', 'r2'],
      rewritten: true,
    });
    assert.deepEqual(shrunk.compact(), { kept: 10, removed: [], rewritten: false });
    assert.deepEqual(
      shrunk.list('tenant-a', { limit: 20 }).runs.map((run) => run.runId),
      ['r12', 'r11', 'r10', 'r9', 'r8', 'r7', 'r6', 'r5', 'r4', 'r3'],
    );

    // Retention applies to in-memory ledgers too.
    const expiring = new SnapshotScheduleRunLedger({
      capacity: 16,
      retentionMs: 60_000,
      now: () => BASE_MS + 62_000,
    });
    expiring.startRun(startInput({ startedAtMs: BASE_MS }));
    expiring.completeRun('r1', {
      status: 'captured',
      snapshotId: 's1',
      finishedAtMs: BASE_MS + 1_000,
    });
    expiring.startRun(startInput({ startedAtMs: BASE_MS + 50_000 }));
    assert.deepEqual(expiring.compact(), { kept: 1, removed: ['r1'], rewritten: true });
    assert.deepEqual(expiring.compact(), { kept: 1, removed: [], rewritten: false });
    assert.deepEqual(expiring.list('tenant-a').runs.map((run) => run.runId), ['r2']);

    // Compaction of a missing document reports an empty, unrewritten ledger.
    const missingFile = join(root, 'absent.json');
    const absent = new SnapshotScheduleRunLedger({ file: missingFile, now: () => BASE_MS });
    assert.deepEqual(absent.compact(), { kept: 0, removed: [], rewritten: false });
    assert.equal(existsSync(missingFile), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recovery requeues abandoned scheduled runs and reports skip reasons over HTTP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-requeue-http-'));
  let clockMs = BASE_MS;
  const started = await startServer({
    clock: () => clockMs,
    holderId: 'node-a',
    backend: new InMemoryStorageBackend(),
    root,
    cleanupRoot: false,
  });
  try {
    await seedOrders(started.base);
    assertOk(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 2 },
        misfirePolicy: 'skip',
        startingDeadlineSeconds: 1,
      }),
    );
    assertOk(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 2 },
        misfirePolicy: 'catchup',
        startingDeadlineSeconds: 1,
      }),
    );
    assertOk(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 2 },
        paused: true,
      }),
    );
    assertOk(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 3600,
        retention: { keepLast: 2 },
      }),
    );

    const ledgerFile = join(root, SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE);
    const external = new SnapshotScheduleRunLedger({ file: ledgerFile, now: () => clockMs });
    const orphan = (
      scheduleId: string,
      trigger: SnapshotScheduleRunStartInput['trigger'],
      retryOf: string | null = null,
    ): void => {
      external.startRun({
        tenant: 'default',
        scheduleId,
        table: 'orders',
        trigger,
        retryOf,
        scheduledForMs: trigger === 'schedule' || trigger === 'catchup' ? BASE_MS + 60_000 : null,
        holderId: 'peer-1',
      });
    };
    orphan('c1', 'schedule');
    orphan('c2', 'schedule');
    orphan('c3', 'schedule');
    orphan('c4', 'schedule');
    orphan('c9', 'schedule');
    orphan('c1', 'manual');
    orphan('c1', 'catchup');
    orphan('c1', 'auto', 'j1');

    clockMs = BASE_MS + 90_000;
    const recovered = await call(started.base, 'POST', '/snapshots/schedules/runs/recover', {});
    assertOk(recovered);
    assert.equal(resultsArray(recovered, 'abandoned').length, 8);
    assert.deepEqual(resultsArray(recovered, 'requeued'), [
      {
        runId: 'r1',
        tenant: 'default',
        scheduleId: 'c1',
        trigger: 'schedule',
        status: 'requeued',
        reason: null,
        nextRunAt: new Date(BASE_MS + 90_000).toISOString(),
      },
      {
        runId: 'r2',
        tenant: 'default',
        scheduleId: 'c2',
        trigger: 'schedule',
        status: 'skipped',
        reason: SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_CATCHUP,
        nextRunAt: null,
      },
      {
        runId: 'r3',
        tenant: 'default',
        scheduleId: 'c3',
        trigger: 'schedule',
        status: 'skipped',
        reason: SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_PAUSED,
        nextRunAt: null,
      },
      {
        runId: 'r4',
        tenant: 'default',
        scheduleId: 'c4',
        trigger: 'schedule',
        status: 'skipped',
        reason: SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_ALREADY_SCHEDULED,
        nextRunAt: null,
      },
      {
        runId: 'r5',
        tenant: 'default',
        scheduleId: 'c9',
        trigger: 'schedule',
        status: 'skipped',
        reason: SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_MISSING,
        nextRunAt: null,
      },
      {
        runId: 'r6',
        tenant: 'default',
        scheduleId: 'c1',
        trigger: 'manual',
        status: 'skipped',
        reason: SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_TRIGGER,
        nextRunAt: null,
      },
      {
        runId: 'r7',
        tenant: 'default',
        scheduleId: 'c1',
        trigger: 'catchup',
        status: 'skipped',
        reason: SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_CATCHUP,
        nextRunAt: null,
      },
      {
        runId: 'r8',
        tenant: 'default',
        scheduleId: 'c1',
        trigger: 'auto',
        status: 'skipped',
        reason: SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_TRIGGER,
        nextRunAt: null,
      },
    ]);

    const c1 = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(c1);
    const c1Body = resultsOf(c1);
    assert.equal(c1Body['nextRunAt'], new Date(BASE_MS + 90_000).toISOString());
    assert.equal(c1Body['missedRunCount'], 0);
    assert.equal(c1Body['lastStatus'], 'pending');
    const c2 = await call(started.base, 'GET', '/snapshots/schedules/c2');
    assertOk(c2);
    assert.equal(resultsOf(c2)['nextRunAt'], new Date(BASE_MS + 60_000).toISOString());
    const c4 = await call(started.base, 'GET', '/snapshots/schedules/c4');
    assertOk(c4);
    assert.equal(resultsOf(c4)['nextRunAt'], new Date(BASE_MS + 3600 * 1000).toISOString());

    const requeuedEvents = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_requeued&limit=10',
    );
    assertOk(requeuedEvents);
    const requeuedActivity = resultsArray(requeuedEvents, 'events');
    assert.equal(requeuedActivity.length, 1);
    const requeuedSummary = String(requeuedActivity[0]!['summary']);
    assert.match(requeuedSummary, /Schedule c1 run r1 abandoned; requeued next run at/);
    assert.ok(requeuedSummary.includes(new Date(BASE_MS + 90_000).toISOString()));
    const abandonedEvents = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_abandoned&limit=20',
    );
    assertOk(abandonedEvents);
    assert.equal(resultsArray(abandonedEvents, 'events').length, 8);

    const second = await call(started.base, 'POST', '/snapshots/schedules/runs/recover', {});
    assertOk(second);
    assert.deepEqual(resultsArray(second, 'abandoned'), []);
    assert.deepEqual(resultsArray(second, 'requeued'), []);
  } finally {
    await started.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('tick recovery requeues an abandoned run and captures it in the same tick', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-requeue-tick-'));
  let clockMs = BASE_MS;
  const started = await startServer({
    clock: () => clockMs,
    holderId: 'node-a',
    backend: new InMemoryStorageBackend(),
    root,
    cleanupRoot: false,
  });
  try {
    await seedOrders(started.base);
    assertOk(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 2 },
        misfirePolicy: 'skip',
        startingDeadlineSeconds: 1,
      }),
    );
    const ledgerFile = join(root, SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE);
    const external = new SnapshotScheduleRunLedger({ file: ledgerFile, now: () => clockMs });
    const orphan = external.startRun({
      tenant: 'default',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'schedule',
      retryOf: null,
      scheduledForMs: BASE_MS + 60_000,
      holderId: 'node-crashed',
    });
    assert.equal(orphan.runId, 'r1');

    clockMs = BASE_MS + 90_000;
    const ticked = await call(started.base, 'POST', '/snapshots/schedules/tick', {});
    assertOk(ticked);
    const runs = resultsArray(ticked, 'runs');
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!['status'], 'captured');
    assert.equal(runs[0]!['trigger'], 'schedule');
    assert.equal(runs[0]!['scheduledFor'], new Date(BASE_MS + 90_000).toISOString());

    const schedule = await call(started.base, 'GET', '/snapshots/schedules/c1');
    assertOk(schedule);
    const body = resultsOf(schedule);
    assert.equal(body['lastStatus'], 'captured');
    assert.equal(body['missedRunCount'], 0);
    assert.equal(body['nextRunAt'], new Date(BASE_MS + 150_000).toISOString());

    const ledger = await call(started.base, 'GET', '/snapshots/schedules/runs?limit=10');
    assertOk(ledger);
    assert.deepEqual(
      resultsArray(ledger, 'runs').map((run) => [
        run['runId'],
        run['status'],
        run['trigger'],
        run['scheduledFor'],
      ]),
      [
        ['r2', 'captured', 'schedule', new Date(BASE_MS + 90_000).toISOString()],
        ['r1', 'abandoned', 'schedule', new Date(BASE_MS + 60_000).toISOString()],
      ],
    );
    const missed = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_missed&limit=10',
    );
    assertOk(missed);
    assert.deepEqual(resultsArray(missed, 'events'), []);
    const requeued = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.run_requeued&limit=10',
    );
    assertOk(requeued);
    assert.equal(resultsArray(requeued, 'events').length, 1);
  } finally {
    await started.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('compacts the run ledger over HTTP with an optional retention override', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-compact-http-'));
  const clockMs = BASE_MS + 100_000;
  const started = await startServer({
    clock: () => clockMs,
    holderId: 'node-a',
    backend: new InMemoryStorageBackend(),
    root,
    cleanupRoot: false,
  });
  try {
    const ledgerFile = join(root, SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE);
    const external = new SnapshotScheduleRunLedger({ file: ledgerFile, now: () => BASE_MS });
    external.startRun({
      tenant: 'default',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'manual',
      retryOf: null,
      holderId: 'node-a',
      startedAtMs: BASE_MS - 10_000,
    });
    external.completeRun('r1', {
      status: 'captured',
      snapshotId: 's1',
      finishedAtMs: BASE_MS,
    });
    external.startRun({
      tenant: 'default',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'schedule',
      retryOf: null,
      holderId: 'node-a',
      startedAtMs: BASE_MS + 1_000,
    });
    external.startRun({
      tenant: 'default',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'manual',
      retryOf: null,
      holderId: 'node-a',
      startedAtMs: BASE_MS + 50_000,
    });
    external.completeRun('r3', {
      status: 'captured',
      snapshotId: 's3',
      finishedAtMs: BASE_MS + 50_000,
    });
    external.startRun({
      tenant: 'other',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'manual',
      retryOf: null,
      holderId: 'node-a',
      startedAtMs: BASE_MS - 10_000,
    });
    external.completeRun('r4', {
      status: 'captured',
      snapshotId: 's4',
      finishedAtMs: BASE_MS,
    });

    for (const path of [
      '/snapshots/schedules/runs/compact?retentionMs=1',
      '/snapshots/schedules/runs/compact?nope=1',
    ]) {
      const bad = await call(started.base, 'POST', path, {});
      assertProblem(bad, 400, 'E_VALIDATION_FAILED');
    }
    const withBody = await call(started.base, 'POST', '/snapshots/schedules/runs/compact', {
      force: true,
    });
    assertProblem(withBody, 400, 'E_VALIDATION_FAILED');

    // Cutoff BASE+40_000: default r1 expires, r3 and running r2 stay, other r4 is out of scope.
    const compacted = await call(
      started.base,
      'POST',
      '/snapshots/schedules/runs/compact?retentionMs=60000',
      {},
    );
    assertOk(compacted);
    assert.deepEqual(resultsOf(compacted)['compaction'], {
      kept: 3,
      removed: ['r1'],
      rewritten: true,
    });
    const compactEvents = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.runs_compacted&limit=10',
    );
    assertOk(compactEvents);
    const compactedActivity = resultsArray(compactEvents, 'events');
    assert.equal(compactedActivity.length, 1);
    assert.match(
      String(compactedActivity[0]!['summary']),
      /Compacted schedule run ledger: kept 3, removed 1 run\(s\)/,
    );

    const repeated = await call(
      started.base,
      'POST',
      '/snapshots/schedules/runs/compact?retentionMs=60000',
      {},
    );
    assertOk(repeated);
    assert.deepEqual(resultsOf(repeated)['compaction'], {
      kept: 3,
      removed: [],
      rewritten: false,
    });
    const stillOne = await call(
      started.base,
      'GET',
      '/snapshots/events/history?type=schedule.runs_compacted&limit=10',
    );
    assertOk(stillOne);
    assert.equal(resultsArray(stillOne, 'events').length, 1);

    const plain = await call(started.base, 'POST', '/snapshots/schedules/runs/compact', {});
    assertOk(plain);
    assert.deepEqual(resultsOf(plain)['compaction'], {
      kept: 3,
      removed: [],
      rewritten: false,
    });
    const listed = await call(started.base, 'GET', '/snapshots/schedules/runs?status=captured');
    assertOk(listed);
    assert.deepEqual(
      resultsArray(listed, 'runs').map((run) => run['runId']),
      ['r3'],
    );
  } finally {
    await started.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('configured ledger retention prunes settled runs on the next run mutation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-ledger-retention-http-'));
  const clockMs = BASE_MS + 100_000;
  const started = await startServer({
    clock: () => clockMs,
    holderId: 'node-a',
    backend: new InMemoryStorageBackend(),
    root,
    cleanupRoot: false,
    ledger: { retentionMs: 60_000 },
  });
  try {
    await seedOrders(started.base);
    assertOk(
      await call(started.base, 'POST', '/snapshots/schedules', {
        table: 'orders',
        intervalSeconds: 60,
        retention: { keepLast: 2 },
      }),
    );
    const ledgerFile = join(root, SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE);
    const external = new SnapshotScheduleRunLedger({ file: ledgerFile, now: () => BASE_MS });
    external.startRun({
      tenant: 'default',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'manual',
      retryOf: null,
      holderId: 'node-a',
      startedAtMs: BASE_MS - 10_000,
    });
    external.completeRun('r1', {
      status: 'captured',
      snapshotId: 's1',
      finishedAtMs: BASE_MS,
    });

    // The manual run records r2 at BASE+100_000 and evicts r1 (cutoff BASE+40_000).
    const ran = await call(started.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(ran);
    const listed = await call(started.base, 'GET', '/snapshots/schedules/runs?limit=10');
    assertOk(listed);
    assert.deepEqual(
      resultsArray(listed, 'runs').map((run) => run['runId']),
      ['r2'],
    );
  } finally {
    await started.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('retention keeps settled records that carry no settlement instant', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-schedule-run-ledger-undated-'));
  try {
    const file = join(root, 'ledger.json');
    const record = (runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      runId,
      tenant: 'tenant-a',
      scheduleId: 'c1',
      table: 'orders',
      trigger: 'schedule',
      retryOf: null,
      scheduledFor: null,
      holderId: 'node-a',
      startedAt: BASE_ISO,
      finishedAt: null,
      abandonedAt: null,
      status: 'abandoned',
      reason: null,
      snapshotId: null,
      error: null,
      jobId: null,
      ...overrides,
    });
    writeFileSync(
      file,
      JSON.stringify({
        schema: 3,
        nextSequence: 4,
        runs: [
          record('r1'),
          record('r2', { status: 'captured', finishedAt: BASE_ISO, snapshotId: 's2' }),
        ],
      }),
    );
    const ledger = new SnapshotScheduleRunLedger({
      file,
      retentionMs: 60_000,
      now: () => BASE_MS + 120_000,
    });
    ledger.startRun(startInput({ startedAtMs: BASE_MS + 120_000 }));
    assert.deepEqual(
      ledger.list('tenant-a', { limit: 10 }).runs.map((run) => run.runId),
      ['r4', 'r1'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
