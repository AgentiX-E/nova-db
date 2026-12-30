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
import {
  formatStorageEventId,
  type StorageEvent,
  type StorageEventType,
} from '../src/http/storage-events.ts';
import type { SnapshotScheduleJob } from '../src/http/storage-snapshot-schedules.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';
import {
  DEFAULT_STORAGE_FLEET_ACTIVITY_CAPACITY,
  DEFAULT_STORAGE_FLEET_BACKOFF_BASE_MS,
  DEFAULT_STORAGE_FLEET_BACKOFF_MAX_MS,
  DEFAULT_STORAGE_FLEET_JOB_CAPACITY,
  DEFAULT_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
  DEFAULT_STORAGE_FLEET_REPLICATION_MAX_PAGES,
  DEFAULT_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
  DEFAULT_STORAGE_FLEET_STREAM_MAX_EVENTS,
  MAX_STORAGE_FLEET_ACTIVITY_CAPACITY,
  MAX_STORAGE_FLEET_BACKOFF_BASE_MS,
  MAX_STORAGE_FLEET_BACKOFF_MAX_MS,
  MAX_STORAGE_FLEET_INGEST_RECORDS,
  MAX_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
  MAX_STORAGE_FLEET_REPLICATION_MAX_PAGES,
  MAX_STORAGE_FLEET_REPLICATION_SOURCES,
  MAX_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
  MAX_STORAGE_FLEET_STREAM_MAX_EVENTS,
  MIN_STORAGE_FLEET_ACTIVITY_CAPACITY,
  MIN_STORAGE_FLEET_BACKOFF_BASE_MS,
  MIN_STORAGE_FLEET_BACKOFF_MAX_MS,
  MIN_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
  MIN_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
  STORAGE_FLEET_REPLICATION_FILE,
  STORAGE_FLEET_REPLICATION_READABLE_SCHEMAS,
  STORAGE_FLEET_REPLICATION_SCHEMA,
  STORAGE_FLEET_SEQUENCE_ID_PATTERN,
  STORAGE_FLEET_SOURCE_DOWN_FAILURES,
  STORAGE_FLEET_SOURCE_HEALTH_STATES,
  StorageFleetReplicator,
  formatStorageFleetSequenceId,
  parseStorageFleetActivityQuery,
  parseStorageFleetIngestBody,
  parseStorageFleetJobsQuery,
  parseStorageFleetReplicationOptions,
  parseStorageFleetSequenceId,
  parseStorageFleetStreamQuery,
  parseStorageFleetTickQuery,
  pipeStorageFleetStream,
  type StorageFleetActivityRecord,
  type StorageFleetReplicationOptions,
  type StorageFleetStreamRequest,
  type StorageFleetStreamResponse,
} from '../src/http/storage-fleet-replication.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');
const TENANT_QUOTA = { concurrency: 8, rows: 100, bytes: 100_000 };
const S3_ARCHIVE_TIERS = [
  { tier: 'archive', location: 's3://novadb-fleet-archive/snapshots?region=us-east-1' },
];

function atOffset(seconds: number): string {
  return new Date(BASE_MS + seconds * 1000).toISOString();
}

function remoteEvent(sequence: number, overrides: Partial<StorageEvent> = {}): StorageEvent {
  return {
    eventId: formatStorageEventId(sequence),
    sequence,
    type: 'snapshot.created',
    tenant: 'default',
    at: atOffset(sequence),
    subjectId: null,
    summary: `activity ${sequence}`,
    ...overrides,
  };
}

function remoteJob(
  jobId: string,
  scheduleId: string,
  overrides: Partial<SnapshotScheduleJob> = {},
): SnapshotScheduleJob {
  const number = Number(jobId.slice(1));
  return {
    jobId,
    scheduleId,
    tenant: 'default',
    table: 'orders',
    trigger: 'manual',
    attempt: 1,
    retryOf: null,
    status: 'captured',
    snapshotId: `s${number}`,
    error: null,
    startedAt: atOffset(number),
    finishedAt: atOffset(number + 1),
    scheduledFor: null,
    nextRetryAt: null,
    retryCancelledAt: null,
    retryCancelledReason: null,
    retrySuppressed: false,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function expectConfigError(fn: () => unknown, path: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.path, path, error.message);
    return true;
  });
}

function assertValidation(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_VALIDATION_FAILED');
    return true;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error('timed out waiting for condition');
}

/** In-memory peer node implementing the history, schedule list and job pages. */
class FakeRemote {
  events: StorageEvent[] = [];
  schedules = new Map<string, SnapshotScheduleJob[]>();
  calls: string[] = [];
  historyOverride: ((url: URL) => Response) | null = null;
  schedulesOverride: ((url: URL) => Response) | null = null;
  jobsOverride: ((url: URL, scheduleId: string) => Response) | null = null;

  readonly fetch = (async (
    input: string | URL | Request,
    _init?: RequestInit,
  ): Promise<Response> => {
    const raw =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    this.calls.push(`${url.pathname}${url.search}`);
    if (url.pathname === '/snapshots/events/history') {
      if (this.historyOverride !== null) return this.historyOverride(url);
      return this.#history(url);
    }
    if (url.pathname === '/snapshots/schedules') {
      if (this.schedulesOverride !== null) return this.schedulesOverride(url);
      return jsonResponse({
        results: {
          schedules: [...this.schedules.keys()].map((scheduleId) => ({ scheduleId })),
        },
      });
    }
    const match = /^\/snapshots\/schedules\/(c[1-9][0-9]*)\/jobs$/.exec(url.pathname);
    if (match !== null) {
      const scheduleId = match[1]!;
      if (this.jobsOverride !== null) return this.jobsOverride(url, scheduleId);
      return this.#jobs(url, scheduleId);
    }
    return jsonResponse({ code: 'E_NOT_FOUND' }, 404);
  }) as typeof fetch;

  #history(url: URL): Response {
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    const sorted = [...this.events].sort((left, right) => left.sequence - right.sequence);
    const latest = sorted.length === 0 ? 0 : sorted[sorted.length - 1]!.sequence;
    const oldest = sorted.length === 0 ? null : sorted[0]!.sequence;
    const rawAfter = url.searchParams.get('after');
    if (rawAfter !== null) {
      const after = Number(rawAfter.slice('storage-'.length));
      if (after >= latest) {
        return jsonResponse({
          results: {
            events: [],
            latestSequence: latest,
            oldestSequence: oldest,
            nextBefore: null,
            nextAfter: null,
          },
        });
      }
      if (oldest === null || after < oldest - 1) {
        return jsonResponse({ code: 'E_RESUME_UNAVAILABLE' }, 409);
      }
      const matched = sorted.filter((event) => event.sequence > after);
      const page = matched.slice(0, limit);
      const nextAfter =
        matched.length > page.length && page.length > 0
          ? page[page.length - 1]!.eventId
          : null;
      return jsonResponse({
        results: {
          events: page,
          latestSequence: latest,
          oldestSequence: oldest,
          nextBefore: null,
          nextAfter,
        },
      });
    }
    const rawBefore = url.searchParams.get('before');
    const before = rawBefore === null ? null : Number(rawBefore.slice('storage-'.length));
    const matched = sorted.filter((event) => before === null || event.sequence < before);
    const page = matched.slice(-limit);
    const nextBefore =
      matched.length > page.length && page.length > 0 ? page[0]!.eventId : null;
    return jsonResponse({
      results: {
        events: page,
        latestSequence: latest,
        oldestSequence: oldest,
        nextBefore,
        nextAfter: null,
      },
    });
  }

  #jobs(url: URL, scheduleId: string): Response {
    const jobs = this.schedules.get(scheduleId);
    if (jobs === undefined) return jsonResponse({ code: 'E_NOT_FOUND' }, 404);
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? 20 : Number(rawLimit);
    const rawBefore = url.searchParams.get('before');
    const before = rawBefore === null ? null : Number(rawBefore.slice(1));
    const matched = jobs
      .filter((job) => before === null || Number(job.jobId.slice(1)) < before)
      .sort((left, right) => Number(right.jobId.slice(1)) - Number(left.jobId.slice(1)));
    const page = matched.slice(0, limit);
    const nextBefore =
      matched.length > page.length && page.length > 0 ? page[page.length - 1]!.jobId : null;
    return jsonResponse({ results: { scheduleId, jobs: page, nextBefore } });
  }
}

function parseOptions(
  overrides: Partial<StorageFleetReplicationOptions>,
): StorageFleetReplicationOptions & { sources: NonNullable<StorageFleetReplicationOptions['sources']> } {
  return { sources: [{ id: 'node-a', baseUrl: 'http://node-a.test' }], ...overrides };
}

test('parseStorageFleetReplicationOptions resolves defaults and validates every field', () => {
  assert.equal(parseStorageFleetReplicationOptions(undefined), null);
  const defaults = parseStorageFleetReplicationOptions({
    sources: [{ id: 'node-a', baseUrl: 'http://127.0.0.1:8080///' }],
  });
  assert.ok(defaults !== null);
  assert.ok(Object.isFrozen(defaults));
  assert.ok(Object.isFrozen(defaults.sources));
  assert.equal(defaults.sources.length, 1);
  assert.equal(defaults.sources[0]!.id, 'node-a');
  assert.equal(defaults.sources[0]!.baseUrl, 'http://127.0.0.1:8080');
  assert.equal(defaults.sources[0]!.headers, undefined);
  assert.equal(defaults.stateFile, null);
  assert.equal(defaults.intervalMs, DEFAULT_STORAGE_FLEET_REPLICATION_INTERVAL_MS);
  assert.equal(defaults.activityLimit, 50);
  assert.equal(defaults.jobLimit, 20);
  assert.equal(defaults.maxPages, DEFAULT_STORAGE_FLEET_REPLICATION_MAX_PAGES);
  assert.equal(defaults.activityCapacity, DEFAULT_STORAGE_FLEET_ACTIVITY_CAPACITY);
  assert.equal(defaults.jobCapacity, DEFAULT_STORAGE_FLEET_JOB_CAPACITY);
  assert.equal(defaults.backoffBaseMs, DEFAULT_STORAGE_FLEET_BACKOFF_BASE_MS);
  assert.equal(defaults.backoffMaxMs, DEFAULT_STORAGE_FLEET_BACKOFF_MAX_MS);
  assert.equal(defaults.fetch, undefined);
  assert.ok(Number.isFinite(defaults.now()));

  const now = (): number => 1234;
  const fakeFetch = (async () => new Response('{}')) as typeof fetch;
  const custom = parseStorageFleetReplicationOptions({
    sources: [
      {
        id: 'node-a',
        baseUrl: 'https://a.example:9000/',
        headers: { 'x-nova-tenant': 'default' },
      },
      { id: 'node@b:1', baseUrl: 'http://b.example' },
    ],
    stateFile: '/tmp/fleet-state.json',
    intervalMs: null,
    activityLimit: 1,
    jobLimit: 100,
    maxPages: MAX_STORAGE_FLEET_REPLICATION_MAX_PAGES,
    activityCapacity: 1,
    jobCapacity: MAX_STORAGE_FLEET_ACTIVITY_CAPACITY,
    fetch: fakeFetch,
    now,
  });
  assert.ok(custom !== null);
  assert.deepEqual(custom.sources[0], {
    id: 'node-a',
    baseUrl: 'https://a.example:9000',
    headers: { 'x-nova-tenant': 'default' },
  });
  assert.ok(Object.isFrozen(custom.sources[0]!.headers));
  assert.equal(custom.stateFile, '/tmp/fleet-state.json');
  assert.equal(custom.intervalMs, null);
  assert.equal(custom.activityLimit, 1);
  assert.equal(custom.jobLimit, 100);
  assert.equal(custom.maxPages, MAX_STORAGE_FLEET_REPLICATION_MAX_PAGES);
  assert.equal(custom.activityCapacity, 1);
  assert.equal(custom.jobCapacity, MAX_STORAGE_FLEET_ACTIVITY_CAPACITY);
  assert.equal(custom.fetch, fakeFetch);
  assert.equal(custom.now, now);

  const edges = parseStorageFleetReplicationOptions({
    sources: [{ id: 'a', baseUrl: 'http://a.example' }],
    stateFile: null,
    intervalMs: MIN_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
    activityLimit: 200,
    jobLimit: 1,
    maxPages: 1,
    activityCapacity: MAX_STORAGE_FLEET_ACTIVITY_CAPACITY,
    jobCapacity: MIN_STORAGE_FLEET_ACTIVITY_CAPACITY,
  });
  assert.ok(edges !== null);
  assert.equal(edges.intervalMs, MIN_STORAGE_FLEET_REPLICATION_INTERVAL_MS);
  assert.equal(edges.activityLimit, 200);
  assert.equal(edges.jobLimit, 1);
  assert.equal(edges.maxPages, 1);
  assert.equal(edges.activityCapacity, MAX_STORAGE_FLEET_ACTIVITY_CAPACITY);
  assert.equal(edges.jobCapacity, MIN_STORAGE_FLEET_ACTIVITY_CAPACITY);
  assert.equal(
    parseStorageFleetReplicationOptions({
      sources: [{ id: 'a', baseUrl: 'http://a.example' }],
      intervalMs: MAX_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
    })!.intervalMs,
    MAX_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
  );

  const sources = [{ id: 'node-a', baseUrl: 'http://a.example' }];
  expectConfigError(() => parseStorageFleetReplicationOptions(null), 'storageFleetReplication');
  expectConfigError(() => parseStorageFleetReplicationOptions([]), 'storageFleetReplication');
  expectConfigError(
    () => parseStorageFleetReplicationOptions('sources'),
    'storageFleetReplication',
  );
  expectConfigError(
    () => parseStorageFleetReplicationOptions({ unknown: true, sources }),
    'storageFleetReplication.unknown',
  );
  expectConfigError(() => parseStorageFleetReplicationOptions({}), 'storageFleetReplication.sources');
  expectConfigError(
    () => parseStorageFleetReplicationOptions({ sources: [] }),
    'storageFleetReplication.sources',
  );
  expectConfigError(
    () =>
      parseStorageFleetReplicationOptions({
        sources: Array.from({ length: MAX_STORAGE_FLEET_REPLICATION_SOURCES + 1 }, (_value, index) => ({
          id: `n${index}`,
          baseUrl: 'http://a.example',
        })),
      }),
    'storageFleetReplication.sources',
  );
  for (const [entry, path] of [
    [null, 'storageFleetReplication.sources[0]'],
    [{ id: 'bad id', baseUrl: 'http://a.example' }, 'storageFleetReplication.sources[0].id'],
    [{ id: 'node-a', baseUrl: '' }, 'storageFleetReplication.sources[0].baseUrl'],
    [{ id: 'node-a', baseUrl: 'not a url' }, 'storageFleetReplication.sources[0].baseUrl'],
    [{ id: 'node-a', baseUrl: 'ftp://a.example' }, 'storageFleetReplication.sources[0].baseUrl'],
    [{ id: 'node-a', baseUrl: 'http://a.example', headers: 'host' }, 'storageFleetReplication.sources[0].headers'],
    [
      { id: 'node-a', baseUrl: 'http://a.example', headers: { 'x-nova-tenant': 7 } },
      'storageFleetReplication.sources[0].headers.x-nova-tenant',
    ],
    [{ id: 'node-a', baseUrl: 'http://a.example', timeoutMs: 1 }, 'storageFleetReplication.sources[0].timeoutMs'],
  ] as const) {
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources: [entry] }),
      path,
    );
  }
  expectConfigError(
    () =>
      parseStorageFleetReplicationOptions({
        sources: [
          { id: 'node-a', baseUrl: 'http://a.example' },
          { id: 'node-a', baseUrl: 'http://b.example' },
        ],
      }),
    'storageFleetReplication.sources[1].id',
  );

  for (const value of ['', 42, {}]) {
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, stateFile: value }),
      'storageFleetReplication.stateFile',
    );
  }
  for (const value of [MIN_STORAGE_FLEET_REPLICATION_INTERVAL_MS - 1, 60_001, 12.5, '1000']) {
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, intervalMs: value }),
      'storageFleetReplication.intervalMs',
    );
  }
  for (const value of [0, 201, 1.5, '50']) {
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, activityLimit: value }),
      'storageFleetReplication.activityLimit',
    );
  }
  for (const value of [0, 101, 2.5]) {
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, jobLimit: value }),
      'storageFleetReplication.jobLimit',
    );
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, maxPages: value }),
      'storageFleetReplication.maxPages',
    );
  }
  for (const value of [0, MAX_STORAGE_FLEET_ACTIVITY_CAPACITY + 1, 3.5]) {
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, activityCapacity: value }),
      'storageFleetReplication.activityCapacity',
    );
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, jobCapacity: value }),
      'storageFleetReplication.jobCapacity',
    );
  }
  for (const value of [
    MIN_STORAGE_FLEET_BACKOFF_BASE_MS - 1,
    MAX_STORAGE_FLEET_BACKOFF_BASE_MS + 1,
    1.5,
    '1000',
  ]) {
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, backoffBaseMs: value }),
      'storageFleetReplication.backoffBaseMs',
    );
  }
  for (const value of [
    MIN_STORAGE_FLEET_BACKOFF_MAX_MS - 1,
    MAX_STORAGE_FLEET_BACKOFF_MAX_MS + 1,
    2.5,
    '30000',
  ]) {
    expectConfigError(
      () => parseStorageFleetReplicationOptions({ sources, backoffMaxMs: value }),
      'storageFleetReplication.backoffMaxMs',
    );
  }
  expectConfigError(
    () => parseStorageFleetReplicationOptions({ sources, backoffBaseMs: 2000, backoffMaxMs: 1000 }),
    'storageFleetReplication.backoffMaxMs',
  );
  const backoffEdges = parseStorageFleetReplicationOptions({
    sources,
    backoffBaseMs: MAX_STORAGE_FLEET_BACKOFF_BASE_MS,
    backoffMaxMs: MAX_STORAGE_FLEET_BACKOFF_MAX_MS,
  });
  assert.ok(backoffEdges !== null);
  assert.equal(backoffEdges.backoffBaseMs, MAX_STORAGE_FLEET_BACKOFF_BASE_MS);
  assert.equal(backoffEdges.backoffMaxMs, MAX_STORAGE_FLEET_BACKOFF_MAX_MS);
  assert.equal(
    parseStorageFleetReplicationOptions({
      sources,
      backoffBaseMs: MIN_STORAGE_FLEET_BACKOFF_BASE_MS,
      backoffMaxMs: MIN_STORAGE_FLEET_BACKOFF_BASE_MS,
    })!.backoffMaxMs,
    MIN_STORAGE_FLEET_BACKOFF_BASE_MS,
  );
  expectConfigError(
    () => parseStorageFleetReplicationOptions({ sources, fetch: 'fetch' }),
    'storageFleetReplication.fetch',
  );
  expectConfigError(
    () => parseStorageFleetReplicationOptions({ sources, now: 7 }),
    'storageFleetReplication.now',
  );
});

test('fleet activity and job query parsers validate filters and bounds', () => {
  const activityDefaults = parseStorageFleetActivityQuery(
    new URL('http://node.test/snapshots/fleet/activity'),
  );
  assert.deepEqual(activityDefaults, { limit: 50, source: null, type: null });
  assert.ok(Object.isFrozen(activityDefaults));
  const activity = parseStorageFleetActivityQuery(
    new URL('http://node.test/?limit=7&source=node-a&type=schedule.ran'),
  );
  assert.deepEqual(activity, { limit: 7, source: 'node-a', type: 'schedule.ran' });
  assert.equal(
    parseStorageFleetActivityQuery(new URL('http://node.test/?limit=200')).limit,
    200,
  );
  assert.equal(
    parseStorageFleetActivityQuery(new URL('http://node.test/?limit=1')).limit,
    1,
  );
  assertValidation(() =>
    parseStorageFleetActivityQuery(new URL('http://node.test/?limit=abc')),
  );
  assertValidation(() =>
    parseStorageFleetActivityQuery(new URL('http://node.test/?limit=0')),
  );
  assertValidation(() =>
    parseStorageFleetActivityQuery(new URL('http://node.test/?limit=201')),
  );
  assertValidation(() =>
    parseStorageFleetActivityQuery(new URL('http://node.test/?source=')),
  );
  assertValidation(() =>
    parseStorageFleetActivityQuery(new URL('http://node.test/?type=bogus')),
  );

  const jobDefaults = parseStorageFleetJobsQuery(new URL('http://node.test/snapshots/fleet/jobs'));
  assert.deepEqual(jobDefaults, { limit: 20, source: null, scheduleId: null, status: null });
  assert.ok(Object.isFrozen(jobDefaults));
  const job = parseStorageFleetJobsQuery(
    new URL('http://node.test/?limit=3&source=node-a&scheduleId=c2&status=failed'),
  );
  assert.deepEqual(job, { limit: 3, source: 'node-a', scheduleId: 'c2', status: 'failed' });
  assert.equal(parseStorageFleetJobsQuery(new URL('http://node.test/?limit=100')).limit, 100);
  assert.equal(parseStorageFleetJobsQuery(new URL('http://node.test/?limit=1')).limit, 1);
  assert.equal(
    parseStorageFleetJobsQuery(new URL('http://node.test/?status=captured')).status,
    'captured',
  );
  assertValidation(() => parseStorageFleetJobsQuery(new URL('http://node.test/?limit=x')));
  assertValidation(() => parseStorageFleetJobsQuery(new URL('http://node.test/?limit=0')));
  assertValidation(() => parseStorageFleetJobsQuery(new URL('http://node.test/?limit=101')));
  assertValidation(() => parseStorageFleetJobsQuery(new URL('http://node.test/?source=')));
  assertValidation(() => parseStorageFleetJobsQuery(new URL('http://node.test/?scheduleId=1')));
  assertValidation(() => parseStorageFleetJobsQuery(new URL('http://node.test/?status=weird')));
});

test('replicator bootstraps, pages, merges and persists activity and schedule jobs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-fleet-unit-'));
  try {
    const stateFile = join(root, 'nested', 'fleet-state.json');
    const remote = new FakeRemote();
    remote.events = [1, 2, 3, 4, 5].map((sequence) => remoteEvent(sequence));
    remote.schedules.set('c1', [1, 2, 3, 4, 5].map((sequence) => remoteJob(`j${sequence}`, 'c1')));
    remote.schedules.set('c2', []);
    const options = parseStorageFleetReplicationOptions(
      parseOptions({
        stateFile,
        intervalMs: null,
        activityLimit: 2,
        jobLimit: 2,
        maxPages: 5,
        fetch: remote.fetch,
        now: () => BASE_MS,
      }),
    );
    assert.ok(options !== null);
    const replicator = new StorageFleetReplicator(options);
    const first = await replicator.pullOnce();
    assert.equal(first.at, BASE_MS);
    assert.equal(first.activity, 5);
    assert.equal(first.jobs, 5);
    assert.equal(first.sources.length, 1);
    const firstSource = first.sources[0]!;
    assert.equal(firstSource.sourceId, 'node-a');
    assert.deepEqual(firstSource.activity, {
      ok: true,
      skipped: false,
      cursor: 5,
      ingested: 5,
      pages: 3,
      reset: false,
    });
    assert.deepEqual(firstSource.jobs, {
      ok: true,
      skipped: false,
      cursor: 5,
      ingested: 5,
      pages: 4,
      schedules: 2,
    });

    const activity = replicator.activity();
    assert.deepEqual(
      activity.map((record) => record.event.eventId),
      ['storage-1', 'storage-2', 'storage-3', 'storage-4', 'storage-5'],
    );
    assert.ok(activity.every((record) => record.source === 'node-a'));
    assert.equal(replicator.activity({ limit: 2 }).length, 2);
    assert.deepEqual(
      replicator.activity({ limit: 2 }).map((record) => record.event.sequence),
      [4, 5],
    );
    assert.equal(replicator.activity({ source: 'node-a' }).length, 5);
    assert.equal(replicator.activity({ source: 'node-b' }).length, 0);
    assertValidation(() => replicator.activity({ limit: 0 }));
    assertValidation(() => replicator.activity({ limit: 201 }));
    assertValidation(() => replicator.activity({ type: 'not.a.type' as StorageEventType }));

    const jobs = replicator.jobs();
    assert.deepEqual(
      jobs.map((record) => record.job.jobId),
      ['j1', 'j2', 'j3', 'j4', 'j5'],
    );
    assert.ok(jobs.every((record) => record.source === 'node-a' && record.scheduleId === 'c1'));
    assert.deepEqual(
      replicator.jobs({ limit: 1 }).map((record) => record.job.jobId),
      ['j5'],
    );
    assert.equal(replicator.jobs({ source: 'node-a' }).length, 5);
    assert.equal(replicator.jobs({ source: 'node-b' }).length, 0);
    assert.equal(replicator.jobs({ scheduleId: 'c1' }).length, 5);
    assert.equal(replicator.jobs({ scheduleId: 'c2' }).length, 0);
    assert.equal(replicator.jobs({ status: 'captured' }).length, 5);
    assert.equal(replicator.jobs({ status: 'failed' }).length, 0);
    assertValidation(() => replicator.jobs({ limit: 0 }));
    assertValidation(() => replicator.jobs({ limit: 101 }));
    assertValidation(() => replicator.jobs({ scheduleId: 'bad' }));
    assertValidation(() => replicator.jobs({ status: 'weird' as 'captured' }));

    const status = replicator.status();
    assert.deepEqual(status.sources, ['node-a']);
    assert.deepEqual(status.cursors, [{ sourceId: 'node-a', activityCursor: 5, jobsCursor: 5 }]);
    assert.equal(status.activityCount, 5);
    assert.equal(status.jobCount, 5);
    assert.equal(status.lastReport, first);
    assert.equal(replicator.disposed, false);

    const stored = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(stored['schema'], STORAGE_FLEET_REPLICATION_SCHEMA);
    assert.deepEqual(stored['cursors'], { 'node-a': { activity: 5, jobs: 5 } });
    assert.equal((stored['activity'] as unknown[]).length, 5);
    assert.equal((stored['jobs'] as unknown[]).length, 5);

    remote.calls.length = 0;
    const second = await replicator.pullOnce();
    assert.equal(second.activity, 0);
    assert.equal(second.jobs, 0);
    assert.deepEqual(second.sources[0]!.activity, {
      ok: true,
      skipped: false,
      cursor: 5,
      ingested: 0,
      pages: 1,
      reset: false,
    });
    assert.deepEqual(second.sources[0]!.jobs, {
      ok: true,
      skipped: false,
      cursor: 5,
      ingested: 0,
      pages: 2,
      schedules: 2,
    });
    assert.ok(remote.calls.includes('/snapshots/events/history?after=storage-5&limit=2'));
    assert.equal(replicator.activity().length, 5);
    assert.equal(replicator.jobs().length, 5);

    remote.events.push(
      ...[6, 7, 8].map((sequence) => remoteEvent(sequence, { type: 'schedule.ran' })),
    );
    remote.schedules
      .get('c1')!
      .push(remoteJob('j6', 'c1', { status: 'failed', error: 'boom', snapshotId: null }));
    remote.schedules.get('c2')!.push(remoteJob('j7', 'c2'));
    const third = await replicator.pullOnce();
    assert.equal(third.activity, 3);
    assert.equal(third.jobs, 2);
    assert.equal(third.sources[0]!.activity.cursor, 8);
    assert.equal(third.sources[0]!.activity.pages, 2);
    assert.equal(third.sources[0]!.jobs.cursor, 7);
    assert.equal(third.sources[0]!.jobs.pages, 3);
    assert.deepEqual(
      replicator.activity({ type: 'schedule.ran' }).map((record) => record.event.sequence),
      [6, 7, 8],
    );
    const failed = replicator.jobs({ status: 'failed' });
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.job.error, 'boom');
    assert.deepEqual(
      replicator.jobs({ scheduleId: 'c2' }).map((record) => record.job.jobId),
      ['j7'],
    );
    assert.equal(replicator.status().cursors[0]!.jobsCursor, 7);

    remote.calls.length = 0;
    const restored = new StorageFleetReplicator(options);
    assert.equal(restored.activity().length, 8);
    assert.equal(restored.jobs().length, 7);
    assert.deepEqual(restored.status().cursors, [
      { sourceId: 'node-a', activityCursor: 8, jobsCursor: 7 },
    ]);
    const restoredPull = await restored.pullOnce();
    assert.equal(restoredPull.activity, 0);
    assert.equal(restoredPull.jobs, 0);
    assert.ok(remote.calls.includes('/snapshots/events/history?after=storage-8&limit=2'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('replicator resets stale activity cursors and isolates failing sources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-fleet-reset-'));
  try {
    const stateFile = join(root, 'fleet-state.json');
    writeFileSync(
      stateFile,
      JSON.stringify({
        schema: STORAGE_FLEET_REPLICATION_SCHEMA,
        cursors: { 'node-a': { activity: 1, jobs: 0 }, 'node-b': { activity: 0, jobs: 0 } },
        activity: [],
        jobs: [],
      }),
    );
    const remoteA = new FakeRemote();
    remoteA.events = [5, 6, 7, 8].map((sequence) => remoteEvent(sequence));
    remoteA.schedules.set('c1', [remoteJob('j1', 'c1')]);
    let failingCalls = 0;
    const failingFetch = (async (): Promise<Response> => {
      failingCalls += 1;
      return jsonResponse({ code: 'E_INTERNAL' }, 500);
    }) as typeof fetch;
    const routes: Record<string, typeof fetch> = {
      'http://node-a.test': remoteA.fetch,
      'http://node-b.test': failingFetch,
    };
    const combined = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const raw =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const handler = routes[new URL(raw).origin];
      if (handler === undefined) throw new Error(`unexpected host ${raw}`);
      return handler(raw, init);
    }) as typeof fetch;
    const options = parseStorageFleetReplicationOptions({
      sources: [
        { id: 'node-a', baseUrl: 'http://node-a.test' },
        { id: 'node-b', baseUrl: 'http://node-b.test' },
      ],
      stateFile,
      intervalMs: null,
      activityLimit: 2,
      jobLimit: 2,
      maxPages: 5,
      fetch: combined,
      now: () => 555,
    });
    assert.ok(options !== null);
    const replicator = new StorageFleetReplicator(options);
    const report = await replicator.pullOnce();
    assert.equal(report.at, 555);
    assert.equal(report.activity, 4);
    assert.equal(report.jobs, 1);
    const first = report.sources[0]!;
    assert.equal(first.sourceId, 'node-a');
    assert.deepEqual(first.activity, {
      ok: true,
      skipped: false,
      cursor: 8,
      ingested: 4,
      pages: 3,
      reset: true,
    });
    assert.equal(first.jobs.ok, true);
    assert.equal(first.jobs.cursor, 1);
    const second = report.sources[1]!;
    assert.equal(second.sourceId, 'node-b');
    assert.equal(second.activity.ok, false);
    assert.match(second.activity.error ?? '', /HTTP 500/);
    assert.equal(second.activity.cursor, 0);
    assert.equal(second.activity.ingested, 0);
    assert.equal(second.activity.pages, 0);
    assert.equal(second.activity.reset, false);
    assert.equal(second.jobs.ok, false);
    assert.match(second.jobs.error ?? '', /HTTP 500/);
    assert.equal(second.jobs.cursor, 0);
    assert.equal(second.jobs.ingested, 0);
    assert.equal(second.jobs.schedules, 0);
    assert.equal(failingCalls, 2);
    assert.deepEqual(replicator.status().cursors, [
      { sourceId: 'node-a', activityCursor: 8, jobsCursor: 1 },
      { sourceId: 'node-b', activityCursor: 0, jobsCursor: 0 },
    ]);

    const unavailableFetch = (async (): Promise<Response> =>
      jsonResponse({ code: 'E_RESUME_UNAVAILABLE' }, 409)) as typeof fetch;
    const unavailable = new StorageFleetReplicator(
      parseStorageFleetReplicationOptions(
        parseOptions({ stateFile: null, intervalMs: null, fetch: unavailableFetch }),
      )!,
    );
    const unavailableReport = await unavailable.pullOnce();
    assert.equal(unavailableReport.sources[0]!.activity.ok, false);
    assert.match(
      unavailableReport.sources[0]!.activity.error ?? '',
      /remote storage activity history is unavailable/,
    );
    assert.equal(unavailableReport.sources[0]!.activity.cursor, 0);
    assert.equal(unavailableReport.sources[0]!.activity.pages, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('replicator records malformed remote pages and skips malformed records', async () => {
  const replicatorFor = (
    fetchImpl: typeof fetch,
    overrides: Partial<StorageFleetReplicationOptions> = {},
  ): StorageFleetReplicator => {
    const options = parseStorageFleetReplicationOptions(
      parseOptions({
        stateFile: null,
        intervalMs: null,
        maxPages: 1,
        activityLimit: 5,
        jobLimit: 5,
        fetch: fetchImpl,
        ...overrides,
      }),
    );
    assert.ok(options !== null);
    return new StorageFleetReplicator(options);
  };

  for (const document of [
    [],
    { results: [] },
    { results: { events: 'nope' } },
    { results: { events: [], nextBefore: 'bad' } },
    { results: { events: [], nextAfter: 5 } },
  ]) {
    const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/snapshots/schedules') {
        return jsonResponse({ results: { schedules: [] } });
      }
      return jsonResponse(document);
    }) as typeof fetch;
    const report = await replicatorFor(fetchImpl).pullOnce();
    const source = report.sources[0]!;
    assert.equal(source.activity.ok, false);
    assert.match(source.activity.error ?? '', /remote fleet ledger page is invalid/);
    assert.equal(source.activity.pages, 0);
    assert.equal(source.jobs.ok, true);
    assert.equal(source.jobs.schedules, 0);
  }

  const validEvent = remoteEvent(1);
  const malformedEvents: unknown[] = [
    null,
    { ...validEvent, eventId: 'bad' },
    { ...validEvent, sequence: 0 },
    { ...validEvent, type: 'not.a.type' },
    { ...validEvent, tenant: '' },
    { ...validEvent, at: '' },
    { ...validEvent, subjectId: 7 },
    { ...validEvent, summary: '' },
  ];
  const tolerantFetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname === '/snapshots/schedules') {
      return jsonResponse({ results: { schedules: [] } });
    }
    return jsonResponse({ results: { events: [validEvent, ...malformedEvents] } });
  }) as typeof fetch;
  const tolerant = replicatorFor(tolerantFetch);
  const tolerantReport = await tolerant.pullOnce();
  assert.equal(tolerantReport.sources[0]!.activity.ok, true);
  assert.equal(tolerantReport.sources[0]!.activity.ingested, 1);
  assert.equal(tolerantReport.sources[0]!.activity.cursor, 1);
  assert.deepEqual(tolerant.activity().map((record) => record.event.eventId), ['storage-1']);

  for (const document of [
    [],
    { results: [] },
    { results: { schedules: {} } },
    { results: { schedules: [null] } },
    { results: { schedules: [{ scheduleId: 'bad' }] } },
  ]) {
    const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/snapshots/schedules') return jsonResponse(document);
      return jsonResponse({ results: { events: [] } });
    }) as typeof fetch;
    const report = await replicatorFor(fetchImpl).pullOnce();
    const source = report.sources[0]!;
    assert.equal(source.activity.ok, true);
    assert.equal(source.jobs.ok, false);
    assert.match(source.jobs.error ?? '', /remote fleet ledger page is invalid/);
    assert.equal(source.jobs.pages, 0);
    assert.equal(source.jobs.schedules, 0);
  }

  for (const document of [
    [],
    { results: [] },
    { results: { jobs: {} } },
    { results: { jobs: [], nextBefore: 7 } },
    { results: { jobs: [], nextBefore: 'x1' } },
  ]) {
    const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/snapshots/schedules') {
        return jsonResponse({ results: { schedules: [{ scheduleId: 'c1' }] } });
      }
      if (url.pathname === '/snapshots/events/history') {
        return jsonResponse({ results: { events: [] } });
      }
      return jsonResponse(document);
    }) as typeof fetch;
    const report = await replicatorFor(fetchImpl).pullOnce();
    const source = report.sources[0]!;
    assert.equal(source.jobs.ok, false);
    assert.match(source.jobs.error ?? '', /remote fleet ledger page is invalid/);
    assert.equal(source.jobs.pages, 0);
    assert.equal(source.jobs.schedules, 1);
  }

  const validJob = remoteJob('j1', 'c1');
  const malformedJobs: unknown[] = [
    null,
    { ...validJob, jobId: 'j0' },
    { ...validJob, scheduleId: 'c2' },
    { ...validJob, tenant: '' },
    { ...validJob, status: 'weird' },
    { ...validJob, startedAt: '' },
  ];
  const jobsFetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.pathname === '/snapshots/schedules') {
      return jsonResponse({
        results: { schedules: [{ scheduleId: 'c1' }, { scheduleId: 'c2' }] },
      });
    }
    if (url.pathname === '/snapshots/events/history') {
      return jsonResponse({ results: { events: [] } });
    }
    if (url.pathname === '/snapshots/schedules/c1/jobs') {
      return jsonResponse({ results: { jobs: [validJob, ...malformedJobs] } });
    }
    return jsonResponse({ code: 'E_NOT_FOUND' }, 404);
  }) as typeof fetch;
  const tolerantJobs = replicatorFor(jobsFetch);
  const jobsReport = await tolerantJobs.pullOnce();
  const jobsSource = jobsReport.sources[0]!;
  assert.equal(jobsSource.jobs.ok, true);
  assert.equal(jobsSource.jobs.schedules, 2);
  assert.equal(jobsSource.jobs.pages, 1);
  assert.equal(jobsSource.jobs.ingested, 1);
  assert.equal(jobsSource.jobs.cursor, 1);
  assert.deepEqual(
    tolerantJobs.jobs().map((record) => record.job.jobId),
    ['j1'],
  );
});

test('replicator tolerates damaged, foreign and partially invalid state documents', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-fleet-state-'));
  try {
    const validEvent = remoteEvent(3);
    const validJob = remoteJob('j2', 'c1');
    const cases: {
      readonly name: string;
      readonly content: string;
      readonly activityCount: number;
      readonly jobCount: number;
      readonly activityCursor: number;
      readonly jobsCursor: number;
    }[] = [
      {
        name: 'invalid json',
        content: '{not json',
        activityCount: 0,
        jobCount: 0,
        activityCursor: 0,
        jobsCursor: 0,
      },
      {
        name: 'not an object',
        content: '[]',
        activityCount: 0,
        jobCount: 0,
        activityCursor: 0,
        jobsCursor: 0,
      },
      {
        name: 'foreign schema',
        content: JSON.stringify({
          schema: 3,
          cursors: { 'node-a': { activity: 4, jobs: 4 } },
          activity: [{ source: 'node-a', event: validEvent }],
          jobs: [{ source: 'node-a', scheduleId: 'c1', job: validJob }],
        }),
        activityCount: 0,
        jobCount: 0,
        activityCursor: 0,
        jobsCursor: 0,
      },
      {
        name: 'minimal schema only',
        content: JSON.stringify({ schema: 1, cursors: 'nope', activity: 'nope', jobs: {} }),
        activityCount: 0,
        jobCount: 0,
        activityCursor: 0,
        jobsCursor: 0,
      },
      {
        name: 'invalid cursors',
        content: JSON.stringify({
          schema: 1,
          cursors: { 'node-a': { activity: -1, jobs: 'x' }, 'node-b': 5 },
          activity: [],
          jobs: [],
        }),
        activityCount: 0,
        jobCount: 0,
        activityCursor: 0,
        jobsCursor: 0,
      },
      {
        name: 'invalid and duplicated records',
        content: JSON.stringify({
          schema: 1,
          cursors: { 'node-a': { activity: 4, jobs: 2 } },
          activity: [
            null,
            { source: '', event: validEvent },
            { source: 'node-a', event: { ...validEvent, eventId: 'bad' } },
            { source: 'node-a', event: validEvent },
            { source: 'node-a', event: validEvent },
          ],
          jobs: [
            null,
            { source: '', scheduleId: 'c1', job: validJob },
            { source: 'node-a', scheduleId: 'bad', job: validJob },
            { source: 'node-a', scheduleId: 'c1', job: { ...validJob, jobId: 'bad' } },
            { source: 'node-a', scheduleId: 'c1', job: validJob },
            { source: 'node-a', scheduleId: 'c1', job: validJob },
          ],
        }),
        activityCount: 1,
        jobCount: 1,
        activityCursor: 4,
        jobsCursor: 2,
      },
    ];
    for (const entry of cases) {
      const stateFile = join(root, `${entry.name.replace(/\s+/g, '-')}.json`);
      writeFileSync(stateFile, entry.content);
      const options = parseStorageFleetReplicationOptions(
        parseOptions({ stateFile, intervalMs: null }),
      );
      assert.ok(options !== null);
      const replicator = new StorageFleetReplicator(options);
      assert.equal(replicator.activity().length, entry.activityCount, entry.name);
      assert.equal(replicator.jobs().length, entry.jobCount, entry.name);
      const status = replicator.status();
      assert.deepEqual(
        status.cursors,
        [{ sourceId: 'node-a', activityCursor: entry.activityCursor, jobsCursor: entry.jobsCursor }],
        entry.name,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('replicator enforces ledger capacities and survives state persistence failures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-fleet-capacity-'));
  try {
    const remote = new FakeRemote();
    remote.events = [remoteEvent(1), remoteEvent(2)];
    remote.schedules.set('c1', [remoteJob('j1', 'c1'), remoteJob('j2', 'c1')]);
    remote.schedules.set('c2', [remoteJob('j3', 'c2')]);
    const bounded = parseStorageFleetReplicationOptions(
      parseOptions({
        stateFile: null,
        intervalMs: null,
        activityCapacity: 1,
        jobCapacity: 1,
        fetch: remote.fetch,
      }),
    );
    assert.ok(bounded !== null);
    const replicator = new StorageFleetReplicator(bounded);
    const report = await replicator.pullOnce();
    assert.equal(report.activity, 2);
    assert.equal(report.jobs, 3);
    assert.deepEqual(
      replicator.activity().map((record) => record.event.eventId),
      ['storage-2'],
    );
    assert.deepEqual(
      replicator.jobs().map((record) => record.job.jobId),
      ['j3'],
    );
    const status = replicator.status();
    assert.equal(status.activityCount, 1);
    assert.equal(status.jobCount, 1);

    const blocker = join(root, 'blocker');
    writeFileSync(blocker, 'not a directory');
    const blocked = parseStorageFleetReplicationOptions(
      parseOptions({
        stateFile: join(blocker, 'fleet-state.json'),
        intervalMs: null,
        fetch: remote.fetch,
      }),
    );
    assert.ok(blocked !== null);
    const blockedReport = await new StorageFleetReplicator(blocked).pullOnce();
    assert.equal(blockedReport.sources[0]!.activity.ok, true);
    assert.equal(blockedReport.sources[0]!.jobs.ok, true);

    const directoryState = join(root, 'state-directory');
    mkdirSync(directoryState);
    const directoryBound = parseStorageFleetReplicationOptions(
      parseOptions({
        stateFile: directoryState,
        intervalMs: null,
        fetch: remote.fetch,
      }),
    );
    assert.ok(directoryBound !== null);
    const directoryReport = await new StorageFleetReplicator(directoryBound).pullOnce();
    assert.equal(directoryReport.sources[0]!.activity.ok, true);
    assert.deepEqual(
      readdirSync(root).filter((name) => name.includes('.tmp')),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('background polling runs on the configured interval and stops on dispose', async () => {
  const remote = new FakeRemote();
  remote.events = [remoteEvent(1)];
  let fetches = 0;
  const counting = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    fetches += 1;
    return remote.fetch(input, init);
  }) as typeof fetch;
  const options = parseStorageFleetReplicationOptions(
    parseOptions({
      stateFile: null,
      intervalMs: MIN_STORAGE_FLEET_REPLICATION_INTERVAL_MS,
      maxPages: 2,
      fetch: counting,
    }),
  );
  assert.ok(options !== null);
  const replicator = new StorageFleetReplicator(options);
  try {
    await waitFor(() => replicator.status().lastReport !== null);
    assert.equal(replicator.disposed, false);
    assert.equal(replicator.activity().length, 1);
    assert.equal(replicator.jobs().length, 0);
    replicator.dispose();
    assert.equal(replicator.disposed, true);
    await sleep(150);
    const settled = fetches;
    await sleep(250);
    assert.equal(fetches, settled);
    replicator.dispose();
    assert.equal(replicator.disposed, true);
  } finally {
    replicator.dispose();
  }
});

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

interface NodeHandle {
  readonly base: string;
  readonly root: string;
  close(): Promise<void>;
}

async function startNode(
  dataDir: string,
  options: {
    readonly replication?: StorageFleetReplicationOptions;
    readonly withArchive?: boolean;
  },
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: options.withArchive === true
      ? { fsync: false, tiers: S3_ARCHIVE_TIERS }
      : { fsync: false },
  });
  const server = createNovaServer(config, {
    ...(options.withArchive === true
      ? { objectStoreRegistry: new ObjectStoreRegistry([registration(new InMemoryStorageBackend())]) }
      : {}),
    snapshotSchedules: { now: () => BASE_MS, autoTickMs: null },
    ...(options.replication === undefined ? {} : { storageFleetReplication: options.replication }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root: dataDir,
    async close(): Promise<void> {
      await server.close();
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

test('HTTP fleet replication mirrors activity and schedule jobs between live nodes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-fleet-http-'));
  const handles: NodeHandle[] = [];
  try {
    const nodeA = await startNode(join(root, 'a'), { withArchive: true });
    handles.push(nodeA);
    const nodeB = await startNode(join(root, 'b'), {
      replication: {
        sources: [{ id: 'node-a', baseUrl: nodeA.base }],
        intervalMs: null,
      },
    });
    handles.push(nodeB);
    const nodeC = await startNode(join(root, 'c'), {});
    handles.push(nodeC);

    for (const [method, path, body] of [
      ['GET', '/snapshots/fleet/activity', undefined],
      ['GET', '/snapshots/fleet/jobs', undefined],
      ['GET', '/snapshots/fleet/replication', undefined],
      ['POST', '/snapshots/fleet/replication/tick', {}],
    ] as const) {
      const unconfigured = await call(nodeC.base, method, path, body);
      assertProblem(unconfigured, 404, 'E_NOT_FOUND');
      assert.ok(
        JSON.stringify(unconfigured.json).includes('storage fleet replication is not configured'),
      );
    }

    await seedOrders(nodeA.base);
    const created = await call(nodeA.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 5 },
    });
    assertOk(created);
    assert.equal(resultsOf(created)['scheduleId'], 'c1');
    const run1 = await call(nodeA.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(run1);
    const added = await call(nodeA.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'PUT', key: { partitionKey: 'b' }, value: { n: 2 } }],
    });
    assertOk(added);
    const run2 = await call(nodeA.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(run2);

    const sourceHistory = await call(nodeA.base, 'GET', '/snapshots/events/history?limit=200');
    assertOk(sourceHistory);
    const sourceEventIds = (resultsOf(sourceHistory)['events'] as Record<string, unknown>[]).map(
      (event) => String(event['eventId']),
    );
    const latestSequence = Math.max(
      ...sourceEventIds.map((eventId) => Number(eventId.slice('storage-'.length))),
    );
    const sourceJobs = await call(nodeA.base, 'GET', '/snapshots/schedules/c1/jobs?limit=20');
    assertOk(sourceJobs);
    const sourceJobIds = (resultsOf(sourceJobs)['jobs'] as Record<string, unknown>[]).map((job) =>
      String(job['jobId']),
    );
    assert.equal(sourceJobIds.length, 2);

    const tick = await call(nodeB.base, 'POST', '/snapshots/fleet/replication/tick', {});
    assertOk(tick);
    const report = resultsOf(tick)['report'] as Record<string, unknown>;
    assert.equal(report['activity'], sourceEventIds.length);
    assert.equal(report['jobs'], 2);
    const reportSources = report['sources'] as Record<string, unknown>[];
    assert.equal(reportSources.length, 1);
    assert.equal(reportSources[0]!['sourceId'], 'node-a');
    const reportActivity = reportSources[0]!['activity'] as Record<string, unknown>;
    assert.equal(reportActivity['ok'], true);
    assert.equal(reportActivity['cursor'], latestSequence);
    assert.equal(reportActivity['reset'], false);
    const reportJobs = reportSources[0]!['jobs'] as Record<string, unknown>;
    assert.equal(reportJobs['ok'], true);
    assert.equal(reportJobs['cursor'], 2);
    assert.equal(reportJobs['schedules'], 1);

    const activity = await call(nodeB.base, 'GET', '/snapshots/fleet/activity?limit=200');
    assertOk(activity);
    const replicated = resultsOf(activity)['activity'] as Record<string, unknown>[];
    assert.deepEqual(
      replicated.map((record) => String((record['event'] as Record<string, unknown>)['eventId'])),
      sourceEventIds,
    );
    assert.ok(replicated.every((record) => record['source'] === 'node-a'));

    const ran = await call(nodeB.base, 'GET', '/snapshots/fleet/activity?type=schedule.ran&limit=10');
    assertOk(ran);
    const ranRecords = resultsOf(ran)['activity'] as Record<string, unknown>[];
    assert.ok(ranRecords.length > 0);
    assert.ok(
      ranRecords.every(
        (record) => (record['event'] as Record<string, unknown>)['type'] === 'schedule.ran',
      ),
    );
    const otherSource = await call(
      nodeB.base,
      'GET',
      '/snapshots/fleet/activity?source=node-b&limit=10',
    );
    assertOk(otherSource);
    assert.deepEqual(resultsOf(otherSource)['activity'], []);

    const jobs = await call(
      nodeB.base,
      'GET',
      '/snapshots/fleet/jobs?scheduleId=c1&status=captured',
    );
    assertOk(jobs);
    const replicatedJobs = resultsOf(jobs)['jobs'] as Record<string, unknown>[];
    assert.deepEqual(
      replicatedJobs.map((record) => String((record['job'] as Record<string, unknown>)['jobId'])),
      [...sourceJobIds].reverse(),
    );
    assert.ok(
      replicatedJobs.every((record) => record['source'] === 'node-a' && record['scheduleId'] === 'c1'),
    );
    const failedJobs = await call(nodeB.base, 'GET', '/snapshots/fleet/jobs?status=failed');
    assertOk(failedJobs);
    assert.deepEqual(resultsOf(failedJobs)['jobs'], []);

    const replication = await call(nodeB.base, 'GET', '/snapshots/fleet/replication');
    assertOk(replication);
    const replicationStatus = resultsOf(replication);
    assert.deepEqual(replicationStatus['sources'], ['node-a']);
    assert.equal(replicationStatus['activityCount'], sourceEventIds.length);
    assert.equal(replicationStatus['jobCount'], 2);
    const statusCursors = replicationStatus['cursors'] as Record<string, unknown>[];
    assert.equal(statusCursors.length, 1);
    assert.equal(statusCursors[0]!['sourceId'], 'node-a');
    assert.equal(statusCursors[0]!['activityCursor'], latestSequence);
    assert.equal(statusCursors[0]!['jobsCursor'], 2);
    assert.deepEqual(replicationStatus['lastReport'], report);

    const statePath = join(nodeB.root, STORAGE_FLEET_REPLICATION_FILE);
    assert.ok(existsSync(statePath));
    const stateDocument = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    assert.equal(stateDocument['schema'], STORAGE_FLEET_REPLICATION_SCHEMA);

    const noop = await call(nodeB.base, 'POST', '/snapshots/fleet/replication/tick', {});
    assertOk(noop);
    const noopReport = resultsOf(noop)['report'] as Record<string, unknown>;
    assert.equal(noopReport['activity'], 0);
    assert.equal(noopReport['jobs'], 0);

    const added2 = await call(nodeA.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'PUT', key: { partitionKey: 'c' }, value: { n: 3 } }],
    });
    assertOk(added2);
    const run3 = await call(nodeA.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(run3);
    const deltaTick = await call(nodeB.base, 'POST', '/snapshots/fleet/replication/tick', {});
    assertOk(deltaTick);
    const deltaReport = resultsOf(deltaTick)['report'] as Record<string, unknown>;
    assert.ok(Number(deltaReport['activity']) > 0);
    assert.equal(deltaReport['jobs'], 1);
    const jobsAfter = await call(nodeB.base, 'GET', '/snapshots/fleet/jobs?limit=100');
    assertOk(jobsAfter);
    assert.equal((resultsOf(jobsAfter)['jobs'] as unknown[]).length, 3);

    assertProblem(
      await call(nodeB.base, 'GET', '/snapshots/fleet/activity?unknown=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeB.base, 'GET', '/snapshots/fleet/activity?limit=0'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeB.base, 'GET', '/snapshots/fleet/jobs?status=weird'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeB.base, 'POST', '/snapshots/fleet/replication/tick', { extra: true }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeB.base, 'GET', '/snapshots/fleet/replication?x=1'),
      400,
      'E_VALIDATION_FAILED',
    );

    await nodeB.close();
    const reopened = await startNode(join(root, 'b'), {
      replication: {
        sources: [{ id: 'node-a', baseUrl: nodeA.base }],
        intervalMs: null,
      },
    });
    handles.push(reopened);
    const restoredStatus = await call(reopened.base, 'GET', '/snapshots/fleet/replication');
    assertOk(restoredStatus);
    const restored = resultsOf(restoredStatus);
    assert.equal(
      restored['activityCount'],
      sourceEventIds.length + Number(deltaReport['activity']),
    );
    assert.equal(restored['jobCount'], 3);
    assert.equal(restored['lastReport'], null);
    const restoredCursors = restored['cursors'] as Record<string, unknown>[];
    assert.equal(restoredCursors[0]!['jobsCursor'], 3);
    const restoredTick = await call(reopened.base, 'POST', '/snapshots/fleet/replication/tick', {});
    assertOk(restoredTick);
    const restoredReport = resultsOf(restoredTick)['report'] as Record<string, unknown>;
    assert.equal(restoredReport['activity'], 0);
    assert.equal(restoredReport['jobs'], 0);
  } finally {
    for (const handle of handles.reverse()) {
      await handle.close();
    }
    rmSync(root, { recursive: true, force: true });
  }
});


test('source health backs off after consecutive failures and recovers on success or force', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-fleet-health-'));
  try {
    const remote = new FakeRemote();
    remote.events = [remoteEvent(1)];
    const stateFile = join(root, 'fleet-health.json');
    let clock = 1000;
    let failing = true;
    let calls = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      if (failing) return jsonResponse({ code: 'E_INTERNAL' }, 500);
      return remote.fetch(input, init);
    }) as typeof fetch;
    const options = parseStorageFleetReplicationOptions(
      parseOptions({
        stateFile,
        intervalMs: null,
        backoffBaseMs: 1000,
        backoffMaxMs: 5000,
        fetch: fetchImpl,
        now: () => clock,
      }),
    );
    assert.ok(options !== null);
    const replicator = new StorageFleetReplicator(options);
    const health = () => replicator.status().health[0]!;
    assert.deepEqual(health(), {
      sourceId: 'node-a',
      state: 'healthy',
      consecutiveFailures: 0,
      lastAttemptAt: null,
      lastSuccessAt: null,
      nextAttemptAt: null,
      lastError: null,
    });

    const first = await replicator.pullOnce();
    assert.equal(first.sources[0]!.skipped, false);
    assert.equal(first.sources[0]!.activity.ok, false);
    assert.equal(first.sources[0]!.jobs.ok, false);
    assert.equal(calls, 2);
    assert.deepEqual(health(), {
      sourceId: 'node-a',
      state: 'degraded',
      consecutiveFailures: 1,
      lastAttemptAt: 1000,
      lastSuccessAt: null,
      nextAttemptAt: 2000,
      lastError: 'HTTP 500',
    });

    clock = 1500;
    const skipped = await replicator.pullOnce();
    assert.equal(calls, 2);
    assert.equal(skipped.activity, 0);
    assert.equal(skipped.jobs, 0);
    assert.deepEqual(skipped.sources[0], {
      sourceId: 'node-a',
      skipped: true,
      activity: { ok: true, skipped: true, cursor: 0, ingested: 0, pages: 0, reset: false },
      jobs: { ok: true, skipped: true, cursor: 0, ingested: 0, pages: 0, schedules: 0 },
    });
    assert.equal(health().consecutiveFailures, 1);

    clock = 2000;
    await replicator.pullOnce();
    assert.equal(health().consecutiveFailures, 2);
    assert.equal(health().state, 'degraded');
    assert.equal(health().nextAttemptAt, 4000);
    clock = 4000;
    await replicator.pullOnce();
    assert.equal(health().consecutiveFailures, 3);
    assert.equal(health().state, 'down');
    assert.equal(health().nextAttemptAt, 8000);
    clock = 8000;
    await replicator.pullOnce();
    assert.equal(health().consecutiveFailures, 4);
    assert.equal(health().nextAttemptAt, 13000);
    const beforeForce = calls;
    clock = 9000;
    const forced = await replicator.pullOnce({ force: true });
    assert.equal(forced.sources[0]!.skipped, false);
    assert.ok(calls > beforeForce);
    assert.equal(health().consecutiveFailures, 5);
    assert.equal(health().nextAttemptAt, 14000);

    failing = false;
    clock = 10000;
    const stillSkipped = await replicator.pullOnce();
    assert.equal(stillSkipped.sources[0]!.skipped, true);
    clock = 14000;
    const recovered = await replicator.pullOnce();
    assert.equal(recovered.sources[0]!.skipped, false);
    assert.equal(recovered.sources[0]!.activity.ok, true);
    assert.equal(recovered.activity, 1);
    assert.deepEqual(health(), {
      sourceId: 'node-a',
      state: 'healthy',
      consecutiveFailures: 0,
      lastAttemptAt: 14000,
      lastSuccessAt: 14000,
      nextAttemptAt: null,
      lastError: null,
    });
    assert.equal(STORAGE_FLEET_SOURCE_DOWN_FAILURES, 3);
    assert.deepEqual([...STORAGE_FLEET_SOURCE_HEALTH_STATES], ['healthy', 'degraded', 'down']);

    const persisted = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['schema'], STORAGE_FLEET_REPLICATION_SCHEMA);
    assert.deepEqual(persisted['health'], {
      'node-a': {
        consecutiveFailures: 0,
        lastAttemptAt: 14000,
        lastSuccessAt: 14000,
        nextAttemptAt: null,
        lastError: null,
      },
    });

    const jobsOnly = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/snapshots/schedules') return jsonResponse({ code: 'E_INTERNAL' }, 500);
      return jsonResponse({ results: { events: [] } });
    }) as typeof fetch;
    const jobsOnlyReplicator = new StorageFleetReplicator(
      parseStorageFleetReplicationOptions(
        parseOptions({ stateFile: null, intervalMs: null, fetch: jobsOnly, now: () => 50_000 }),
      )!,
    );
    const jobsOnlyReport = await jobsOnlyReplicator.pullOnce();
    assert.equal(jobsOnlyReport.sources[0]!.activity.ok, true);
    assert.equal(jobsOnlyReport.sources[0]!.jobs.ok, false);
    const jobsOnlyHealth = jobsOnlyReplicator.status().health[0]!;
    assert.equal(jobsOnlyHealth.state, 'degraded');
    assert.equal(jobsOnlyHealth.lastError, 'HTTP 500');
    assert.equal(jobsOnlyHealth.nextAttemptAt, 51_000);
    assert.equal(jobsOnlyHealth.lastSuccessAt, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('replicator upgrades schema 1 state, persists local sequences and tolerates invalid health', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-fleet-upgrade-'));
  try {
    assert.deepEqual([...STORAGE_FLEET_REPLICATION_READABLE_SCHEMAS], [1, 2]);
    const stateFile = join(root, 'schema1.json');
    const validEvent1 = remoteEvent(1);
    const validEvent2 = remoteEvent(2);
    const validJob = remoteJob('j1', 'c1');
    writeFileSync(
      stateFile,
      JSON.stringify({
        schema: 1,
        cursors: { 'node-a': { activity: 2, jobs: 1 } },
        activity: [
          { source: 'node-a', event: validEvent1 },
          { source: 'node-a', event: validEvent2 },
        ],
        jobs: [{ source: 'node-a', scheduleId: 'c1', job: validJob }],
      }),
    );
    const loaded = new StorageFleetReplicator(
      parseStorageFleetReplicationOptions(
        parseOptions({ stateFile, intervalMs: null, now: () => 100 }),
      )!,
    );
    assert.deepEqual(
      loaded
        .activity()
        .map((record) => ({ sequence: record.sequence, eventId: record.event.eventId })),
      [
        { sequence: 1, eventId: 'storage-1' },
        { sequence: 2, eventId: 'storage-2' },
      ],
    );
    assert.deepEqual(
      loaded.activityBacklog({ after: 1 }).map((record) => record.sequence),
      [2],
    );
    assert.deepEqual(
      loaded.activityBacklog({ limit: 1 }).map((record) => record.sequence),
      [2],
    );
    assertValidation(() => loaded.activityBacklog({ after: -1 }));
    assertValidation(() => loaded.activityBacklog({ after: 1.5 }));
    assertValidation(() => loaded.activityBacklog({ limit: 0 }));

    const pushed = loaded.ingest({
      source: 'node-a',
      activity: [remoteEvent(3)],
      jobs: [],
    });
    assert.deepEqual(pushed, {
      source: 'node-a',
      activity: { accepted: 1, duplicates: 0 },
      jobs: { accepted: 0, duplicates: 0 },
    });
    assert.deepEqual(
      loaded.activityBacklog().map((record) => record.sequence),
      [1, 2, 3],
    );
    const upgraded = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(upgraded['schema'], 2);
    assert.equal(upgraded['nextSequence'], 3);
    assert.deepEqual(
      (upgraded['activity'] as Record<string, unknown>[]).map((record) => record['sequence']),
      [1, 2, 3],
    );

    const bounded = new StorageFleetReplicator(
      parseStorageFleetReplicationOptions(
        parseOptions({ stateFile, intervalMs: null, activityCapacity: 1, now: () => 101 }),
      )!,
    );
    bounded.ingest({ source: 'node-a', activity: [remoteEvent(4)], jobs: [] });
    assert.deepEqual(bounded.activityBacklog().map((record) => record.sequence), [4]);
    const reopened = new StorageFleetReplicator(
      parseStorageFleetReplicationOptions(
        parseOptions({ stateFile, intervalMs: null, now: () => 102 }),
      )!,
    );
    reopened.ingest({ source: 'node-a', activity: [remoteEvent(5)], jobs: [] });
    assert.deepEqual(reopened.activityBacklog().map((record) => record.sequence), [4, 5]);

    const corruptFile = join(root, 'corrupt.json');
    writeFileSync(
      corruptFile,
      JSON.stringify({
        schema: 2,
        nextSequence: -5,
        cursors: { 'node-a': { activity: 3, jobs: 1 } },
        health: {
          'node-a': {
            consecutiveFailures: 2,
            lastAttemptAt: 500,
            lastSuccessAt: 'bad',
            nextAttemptAt: null,
            lastError: 'boom',
          },
          'node-b': 'nope',
        },
        activity: [
          { sequence: 0, source: 'node-a', event: validEvent1 },
          { sequence: 1, source: 'node-a', event: validEvent2 },
        ],
        jobs: [],
      }),
    );
    const corrupt = new StorageFleetReplicator(
      parseStorageFleetReplicationOptions(
        parseOptions({ stateFile: corruptFile, intervalMs: null, now: () => 200 }),
      )!,
    );
    assert.deepEqual(corrupt.status().health[0], {
      sourceId: 'node-a',
      state: 'degraded',
      consecutiveFailures: 2,
      lastAttemptAt: 500,
      lastSuccessAt: null,
      nextAttemptAt: null,
      lastError: 'boom',
    });
    assert.deepEqual(corrupt.activity().map((record) => record.sequence), [1]);
    corrupt.ingest({ source: 'node-a', activity: [remoteEvent(3)], jobs: [] });
    assert.deepEqual(corrupt.activity().map((record) => record.sequence), [1, 2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fleet tick and stream query parsers validate closed parameters and resume ids', () => {
  assert.deepEqual(parseStorageFleetTickQuery(new URL('http://x/snapshots/fleet/replication/tick')), {
    force: false,
  });
  assert.deepEqual(parseStorageFleetTickQuery(new URL('http://x/t?force=true')), { force: true });
  assert.deepEqual(parseStorageFleetTickQuery(new URL('http://x/t?force=false')), { force: false });
  for (const raw of ['1', 'TRUE', 'yes', '']) {
    assertValidation(() => parseStorageFleetTickQuery(new URL(`http://x/t?force=${raw}`)));
  }

  assert.deepEqual(parseStorageFleetStreamQuery(new URL('http://x/snapshots/fleet/stream')), {
    limit: 50,
    source: null,
    type: null,
    after: null,
    heartbeatMs: DEFAULT_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
    maxEvents: DEFAULT_STORAGE_FLEET_STREAM_MAX_EVENTS,
  });
  const custom = parseStorageFleetStreamQuery(
    new URL(
      'http://x/stream?limit=10&source=node-a&type=schedule.ran&after=f7&heartbeatMs=250&maxEvents=5',
    ),
    'f7',
  );
  assert.deepEqual(custom, {
    limit: 10,
    source: 'node-a',
    type: 'schedule.ran',
    after: 7,
    heartbeatMs: 250,
    maxEvents: 5,
  });
  assert.equal(parseStorageFleetStreamQuery(new URL('http://x/stream'), 'f9').after, 9);
  assertValidation(() =>
    parseStorageFleetStreamQuery(new URL('http://x/stream?after=f7'), 'f8'),
  );
  for (const query of [
    'limit=0',
    'limit=201',
    'limit=abc',
    'heartbeatMs=99',
    'heartbeatMs=60001',
    'maxEvents=0',
    'maxEvents=1001',
    'source=bad%20id',
    'type=not.a.type',
    'after=7',
    'after=f0',
    'after=f9999999999999999',
  ]) {
    assertValidation(() => parseStorageFleetStreamQuery(new URL(`http://x/stream?${query}`)));
  }
  assertValidation(() => parseStorageFleetStreamQuery(new URL('http://x/stream'), 'bad'));
  assertValidation(() => parseStorageFleetStreamQuery(new URL('http://x/stream'), 'f0'));

  assert.equal(formatStorageFleetSequenceId(12), 'f12');
  assert.equal(parseStorageFleetSequenceId('f12'), 12);
  assert.equal(parseStorageFleetSequenceId('f0'), null);
  assert.equal(parseStorageFleetSequenceId('12'), null);
  assert.equal(parseStorageFleetSequenceId('f9999999999999999'), null);
  assert.equal(STORAGE_FLEET_SEQUENCE_ID_PATTERN.test('f1'), true);
  assert.equal(
    parseStorageFleetStreamQuery(
      new URL(
        `http://x/stream?limit=200&heartbeatMs=${MIN_STORAGE_FLEET_STREAM_HEARTBEAT_MS}&maxEvents=${MAX_STORAGE_FLEET_STREAM_MAX_EVENTS}`,
      ),
    ).heartbeatMs,
    MIN_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
  );
  assert.equal(
    parseStorageFleetStreamQuery(
      new URL(`http://x/stream?heartbeatMs=${MAX_STORAGE_FLEET_STREAM_HEARTBEAT_MS}`),
    ).heartbeatMs,
    MAX_STORAGE_FLEET_STREAM_HEARTBEAT_MS,
  );
});

test('parseStorageFleetIngestBody validates the closed push ingestion contract', () => {
  assert.equal(MAX_STORAGE_FLEET_INGEST_RECORDS, 500);
  const event = remoteEvent(1);
  const job = remoteJob('j1', 'c1');
  const parsed = parseStorageFleetIngestBody({
    source: 'node-a',
    activity: [event],
    jobs: [{ scheduleId: 'c1', job }],
  });
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.activity));
  assert.ok(Object.isFrozen(parsed.jobs));
  assert.equal(parsed.source, 'node-a');
  assert.deepEqual(parsed.activity, [event]);
  assert.deepEqual(parsed.jobs, [{ scheduleId: 'c1', job }]);

  const minimal = parseStorageFleetIngestBody({ source: 'node-a' });
  assert.deepEqual(minimal.activity, []);
  assert.deepEqual(minimal.jobs, []);

  for (const body of [null, [], 'body', 7]) {
    assertValidation(() => parseStorageFleetIngestBody(body));
  }
  for (const [body, pattern] of [
    [{ source: 'node-a', extra: true }, /body\.extra/],
    [{}, /body\.source/],
    [{ source: '' }, /body\.source/],
    [{ source: 'bad id' }, /body\.source/],
    [{ source: 'node-a', activity: 'nope' }, /body\.activity/],
    [{ source: 'node-a', activity: [null] }, /body\.activity\[0\]/],
    [{ source: 'node-a', activity: [{ ...event, eventId: 'bad' }] }, /body\.activity\[0\]/],
    [{ source: 'node-a', jobs: 'nope' }, /body\.jobs/],
    [{ source: 'node-a', jobs: [null] }, /body\.jobs\[0\]/],
    [{ source: 'node-a', jobs: [{ scheduleId: 'c1', job, extra: 1 }] }, /body\.jobs\[0\]\.extra/],
    [{ source: 'node-a', jobs: [{ scheduleId: 'bad', job }] }, /body\.jobs\[0\]\.scheduleId/],
    [{ source: 'node-a', jobs: [{ scheduleId: 'c1', job: { ...job, scheduleId: 'c2' } }] }, /body\.jobs\[0\]\.job/],
    [{ source: 'node-a', jobs: [{ scheduleId: 'c1', job: { ...job, jobId: 'bad' } }] }, /body\.jobs\[0\]\.job/],
    [
      {
        source: 'node-a',
        activity: Array.from({ length: MAX_STORAGE_FLEET_INGEST_RECORDS + 1 }, () => event),
      },
      /body\.activity/,
    ],
    [
      {
        source: 'node-a',
        jobs: Array.from({ length: MAX_STORAGE_FLEET_INGEST_RECORDS + 1 }, () => ({
          scheduleId: 'c1',
          job,
        })),
      },
      /body\.jobs/,
    ],
  ] as const) {
    assert.throws(
      () => parseStorageFleetIngestBody(body),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VALIDATION_FAILED');
        assert.match(error.message, pattern);
        return true;
      },
    );
  }
});

interface FakeFleetStreamResponse extends StorageFleetStreamResponse {
  status: number;
  headers: Record<string, string>;
  chunks: string[];
  ended: boolean;
  flushed: boolean;
  emitClose(): void;
}

function fakeFleetStreamResponse(withFlush = true): FakeFleetStreamResponse {
  let closeListener: (() => void) | null = null;
  const response: FakeFleetStreamResponse = {
    status: 0,
    headers: {},
    chunks: [],
    ended: false,
    flushed: false,
    writeHead(status, headers) {
      response.status = status;
      response.headers = headers;
      return response;
    },
    write(chunk) {
      response.chunks.push(chunk);
      return true;
    },
    end() {
      response.ended = true;
    },
    on(_event, listener) {
      closeListener = listener;
      return response;
    },
    emitClose() {
      closeListener?.();
    },
  };
  if (withFlush) {
    response.flushHeaders = () => {
      response.flushed = true;
    };
  }
  return response;
}

test('pipeStorageFleetStream replays backlog, streams live records, filters and enforces budgets', async () => {
  const replicator = new StorageFleetReplicator(
    parseStorageFleetReplicationOptions(
      parseOptions({ stateFile: null, intervalMs: null, now: () => 1000 }),
    )!,
  );
  const ingestEvents = (events: StorageEvent[]) =>
    replicator.ingest({ source: 'node-a', activity: events, jobs: [] });
  ingestEvents([remoteEvent(1), remoteEvent(2, { type: 'schedule.ran' }), remoteEvent(3)]);
  const baseRequest: StorageFleetStreamRequest = {
    limit: 10,
    source: null,
    type: null,
    after: null,
    heartbeatMs: 60_000,
    maxEvents: 100,
  };

  const seen: number[] = [];
  const unsubscribeThrower = replicator.subscribe(() => {
    throw new Error('boom');
  });
  const unsubscribeSeen = replicator.subscribe((record) => seen.push(record.sequence));
  ingestEvents([remoteEvent(4)]);
  assert.deepEqual(seen, [4]);
  unsubscribeThrower();
  unsubscribeSeen();

  const response = fakeFleetStreamResponse();
  pipeStorageFleetStream(replicator, baseRequest, response);
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-nova-storage-fleet-stream': 'sse',
    'x-accel-buffering': 'no',
  });
  assert.equal(response.flushed, true);
  assert.equal(response.chunks.length, 4);
  assert.match(response.chunks[0]!, /^id: f1\nevent: fleet\ndata: /);
  assert.match(response.chunks[3]!, /^id: f4\nevent: fleet\ndata: /);
  const firstPayload = JSON.parse(response.chunks[0]!.split('data: ')[1]!) as Record<string, unknown>;
  assert.equal(firstPayload['sequence'], 1);
  assert.equal(firstPayload['source'], 'node-a');
  assert.equal((firstPayload['event'] as Record<string, unknown>)['eventId'], 'storage-1');
  assert.equal(response.ended, false);

  ingestEvents([remoteEvent(5)]);
  assert.equal(response.chunks.length, 5);
  assert.match(response.chunks[4]!, /^id: f5\nevent: fleet\ndata: /);
  response.emitClose();
  response.emitClose();
  ingestEvents([remoteEvent(6)]);
  assert.equal(response.chunks.length, 5);

  const resumed = fakeFleetStreamResponse(false);
  pipeStorageFleetStream(
    replicator,
    { ...baseRequest, after: 5, source: 'node-a', type: 'snapshot.created' },
    resumed,
  );
  assert.equal(resumed.flushed, false);
  assert.equal(resumed.chunks.length, 1);
  assert.equal(resumed.chunks[0]!.split('\n')[0], 'id: f6');
  const resumedPayload = JSON.parse(resumed.chunks[0]!.split('data: ')[1]!) as Record<string, unknown>;
  assert.equal(resumedPayload['sequence'], 6);
  resumed.emitClose();

  const ahead = fakeFleetStreamResponse();
  pipeStorageFleetStream(replicator, { ...baseRequest, after: 100 }, ahead);
  ingestEvents([remoteEvent(7)]);
  assert.equal(ahead.chunks.length, 0);
  ahead.emitClose();

  const filtered = fakeFleetStreamResponse();
  pipeStorageFleetStream(replicator, { ...baseRequest, source: 'node-other' }, filtered);
  assert.equal(filtered.chunks.length, 0);
  ingestEvents([remoteEvent(8)]);
  assert.equal(filtered.chunks.length, 0);
  filtered.emitClose();

  const typeFiltered = fakeFleetStreamResponse();
  pipeStorageFleetStream(
    replicator,
    { ...baseRequest, source: 'node-a', type: 'snapshot.locked' },
    typeFiltered,
  );
  assert.equal(typeFiltered.chunks.length, 0);
  ingestEvents([remoteEvent(9, { type: 'schedule.ran' })]);
  assert.equal(typeFiltered.chunks.length, 0);
  ingestEvents([remoteEvent(10, { type: 'snapshot.locked' })]);
  assert.equal(typeFiltered.chunks.length, 1);
  assert.equal(typeFiltered.chunks[0]!.split('\n')[0], 'id: f10');
  typeFiltered.emitClose();

  const budgeted = fakeFleetStreamResponse();
  pipeStorageFleetStream(replicator, { ...baseRequest, limit: 2, maxEvents: 1 }, budgeted);
  assert.equal(budgeted.ended, true);
  assert.equal(budgeted.chunks.length, 2);
  assert.equal(budgeted.chunks[1], 'event: closed\ndata: {"reason":"max_events"}\n\n');
  budgeted.emitClose();
  ingestEvents([remoteEvent(11)]);
  assert.equal(budgeted.chunks.length, 2);

  const budgetedEarly = fakeFleetStreamResponse();
  pipeStorageFleetStream(replicator, { ...baseRequest, limit: 10, maxEvents: 1 }, budgetedEarly);
  assert.equal(budgetedEarly.ended, true);
  assert.equal(budgetedEarly.chunks.length, 2);
  budgetedEarly.emitClose();

  const heartbeat = fakeFleetStreamResponse();
  pipeStorageFleetStream(replicator, { ...baseRequest, after: 100, heartbeatMs: 30 }, heartbeat);
  await sleep(90);
  heartbeat.emitClose();
  const heartbeats = heartbeat.chunks.filter((chunk) => chunk === ': heartbeat\n\n').length;
  assert.ok(heartbeats >= 1);
  const afterClose = heartbeat.chunks.length;
  await sleep(60);
  assert.equal(heartbeat.chunks.length, afterClose);
});

interface SseHandle {
  readonly response: Response;
  buffer(): string;
  waitFor(predicate: (text: string) => boolean, timeoutMs?: number): Promise<void>;
  close(): void;
}

async function openSse(
  url: string,
  headers: Record<string, string> = {},
): Promise<SseHandle> {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      // The test aborted the stream.
    }
  })();
  return {
    response,
    buffer: () => text,
    async waitFor(predicate, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(text)) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for fleet stream; got ${JSON.stringify(text)}`);
        }
        await sleep(10);
      }
    },
    close() {
      controller.abort();
    },
  };
}

test('HTTP fleet replication pushes records, streams increments and backs off unreachable peers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-fleet-push-http-'));
  const handles: NodeHandle[] = [];
  const streams: SseHandle[] = [];
  let clock = 100_000;
  try {
    const nodeA = await startNode(join(root, 'a'), { withArchive: true });
    handles.push(nodeA);
    const nodeB = await startNode(join(root, 'b'), {
      replication: {
        sources: [{ id: 'node-a', baseUrl: nodeA.base }],
        intervalMs: null,
      },
    });
    handles.push(nodeB);
    const nodeC = await startNode(join(root, 'c'), {});
    handles.push(nodeC);
    const brokenBase = 'http://127.0.0.1:1';
    const nodeD = await startNode(join(root, 'd'), {
      replication: {
        sources: [{ id: 'node-a', baseUrl: brokenBase }],
        intervalMs: null,
        backoffBaseMs: 1000,
        backoffMaxMs: 4000,
        now: () => clock,
      },
    });
    handles.push(nodeD);

    assertProblem(
      await call(nodeC.base, 'GET', '/snapshots/fleet/stream'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(nodeC.base, 'POST', '/snapshots/fleet/ingest', { source: 'node-a' }),
      404,
      'E_NOT_FOUND',
    );

    await seedOrders(nodeA.base);
    const created = await call(nodeA.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 60,
      retention: { keepLast: 5 },
    });
    assertOk(created);
    const run = await call(nodeA.base, 'POST', '/snapshots/schedules/c1/run', {});
    assertOk(run);
    const sourceHistory = await call(nodeA.base, 'GET', '/snapshots/events/history?limit=200');
    assertOk(sourceHistory);
    const sourceEvents = resultsOf(sourceHistory)['events'] as Record<string, unknown>[];
    const sourceJobs = await call(nodeA.base, 'GET', '/snapshots/schedules/c1/jobs?limit=20');
    assertOk(sourceJobs);
    const sourceJob = (resultsOf(sourceJobs)['jobs'] as Record<string, unknown>[])[0]!;
    assert.ok(sourceEvents.length > 0);

    const pushed = await call(nodeB.base, 'POST', '/snapshots/fleet/ingest', {
      source: 'node-a',
      activity: sourceEvents,
      jobs: [{ scheduleId: 'c1', job: sourceJob }],
    });
    assertOk(pushed);
    const ingest = resultsOf(pushed)['ingest'] as Record<string, unknown>;
    assert.equal(ingest['source'], 'node-a');
    assert.deepEqual(ingest['activity'], { accepted: sourceEvents.length, duplicates: 0 });
    assert.deepEqual(ingest['jobs'], { accepted: 1, duplicates: 0 });

    const duplicate = await call(nodeB.base, 'POST', '/snapshots/fleet/ingest', {
      source: 'node-a',
      activity: sourceEvents,
      jobs: [{ scheduleId: 'c1', job: sourceJob }],
    });
    assertOk(duplicate);
    const duplicateIngest = resultsOf(duplicate)['ingest'] as Record<string, unknown>;
    assert.deepEqual(duplicateIngest['activity'], { accepted: 0, duplicates: sourceEvents.length });
    assert.deepEqual(duplicateIngest['jobs'], { accepted: 0, duplicates: 1 });

    const jobsAfterPush = await call(nodeB.base, 'GET', '/snapshots/fleet/jobs?limit=10');
    assertOk(jobsAfterPush);
    assert.equal((resultsOf(jobsAfterPush)['jobs'] as unknown[]).length, 1);
    const statusAfterPush = await call(nodeB.base, 'GET', '/snapshots/fleet/replication');
    assertOk(statusAfterPush);
    const healthAfterPush = (resultsOf(statusAfterPush)['health'] as Record<string, unknown>[])[0]!;
    assert.equal(healthAfterPush['state'], 'healthy');
    assert.equal(healthAfterPush['consecutiveFailures'], 0);
    assert.equal(typeof healthAfterPush['lastSuccessAt'], 'number');

    assertProblem(
      await call(nodeB.base, 'POST', '/snapshots/fleet/ingest', {
        source: 'node-unknown',
        activity: sourceEvents,
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeB.base, 'POST', '/snapshots/fleet/ingest?x=1', {
        source: 'node-a',
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeB.base, 'POST', '/snapshots/fleet/ingest', { source: 'node-a', activity: [null] }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeB.base, 'POST', '/snapshots/fleet/replication/tick?force=maybe', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    for (const query of ['limit=0', 'source=bad%20id', 'type=weird', 'after=nope']) {
      assertProblem(
        await call(nodeB.base, 'GET', `/snapshots/fleet/stream?${query}`),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    assertProblem(
      await call(nodeB.base, 'GET', '/snapshots/fleet/stream?x=1'),
      400,
      'E_VALIDATION_FAILED',
    );

    const stream = await openSse(`${nodeB.base}/snapshots/fleet/stream?limit=200`);
    streams.push(stream);
    assert.equal(stream.response.status, 200);
    assert.match(stream.response.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(stream.response.headers.get('x-nova-storage-fleet-stream'), 'sse');
    const expectedFrames = sourceEvents.length;
    await stream.waitFor((text) => (text.match(/event: fleet/g) ?? []).length >= expectedFrames);
    assert.match(stream.buffer(), /^id: f1\nevent: fleet\ndata: /);
    const lastFrameId = `f${expectedFrames}`;
    assert.ok(stream.buffer().includes(`id: ${lastFrameId}\nevent: fleet\n`));

    const liveEvent = {
      ...sourceEvents[0]!,
      eventId: formatStorageEventId(999),
      sequence: 999,
      summary: 'live pushed activity',
    };
    const livePush = await call(nodeB.base, 'POST', '/snapshots/fleet/ingest', {
      source: 'node-a',
      activity: [liveEvent],
    });
    assertOk(livePush);
    await stream.waitFor((text) => text.includes(`id: f${expectedFrames + 1}\nevent: fleet\n`));
    assert.ok(stream.buffer().includes('live pushed activity'));
    stream.close();

    const resumed = await openSse(`${nodeB.base}/snapshots/fleet/stream?limit=10`, {
      'last-event-id': `f${expectedFrames + 1}`,
    });
    streams.push(resumed);
    await sleep(80);
    assert.equal(resumed.buffer(), '');
    const nextEvent = {
      ...sourceEvents[0]!,
      eventId: formatStorageEventId(1000),
      sequence: 1000,
      summary: 'resumed pushed activity',
    };
    assertOk(
      await call(nodeB.base, 'POST', '/snapshots/fleet/ingest', {
        source: 'node-a',
        activity: [nextEvent],
      }),
    );
    await resumed.waitFor((text) => text.includes(`id: f${expectedFrames + 2}\nevent: fleet\n`));
    assert.ok(resumed.buffer().includes('resumed pushed activity'));
    resumed.close();

    const budgeted = await openSse(
      `${nodeB.base}/snapshots/fleet/stream?limit=200&maxEvents=1&heartbeatMs=${MIN_STORAGE_FLEET_STREAM_HEARTBEAT_MS}`,
    );
    streams.push(budgeted);
    await budgeted.waitFor((text) => text.includes('event: closed\ndata: {"reason":"max_events"}'));
    budgeted.close();

    const filtered = await openSse(
      `${nodeB.base}/snapshots/fleet/stream?limit=200&source=node-a&type=schedule.ran`,
    );
    streams.push(filtered);
    await filtered.waitFor((text) => text.includes('event: fleet'));
    const filteredLines = filtered.buffer().split('\n\n').filter((frame) => frame.length > 0);
    for (const frame of filteredLines) {
      const payload = JSON.parse(frame.split('data: ')[1]!) as Record<string, unknown>;
      assert.equal(payload['source'], 'node-a');
      assert.equal((payload['event'] as Record<string, unknown>)['type'], 'schedule.ran');
    }
    filtered.close();

    const disagree = await fetch(`${nodeB.base}/snapshots/fleet/stream?after=f1`, {
      headers: { 'last-event-id': 'f2' },
    });
    assert.equal(disagree.status, 400);
    assert.equal((await disagree.json() as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const invalidHeader = await fetch(`${nodeB.base}/snapshots/fleet/stream`, {
      headers: { 'last-event-id': 'bad' },
    });
    assert.equal(invalidHeader.status, 400);

    const failed = await call(nodeD.base, 'POST', '/snapshots/fleet/replication/tick', {});
    assertOk(failed);
    const failedReport = resultsOf(failed)['report'] as Record<string, unknown>;
    const failedSource = (failedReport['sources'] as Record<string, unknown>[])[0]!;
    assert.equal(failedSource['skipped'], false);
    const degradedStatus = resultsOf(await call(nodeD.base, 'GET', '/snapshots/fleet/replication'));
    const degradedHealth = (degradedStatus['health'] as Record<string, unknown>[])[0]!;
    assert.equal(degradedHealth['state'], 'degraded');
    assert.equal(degradedHealth['consecutiveFailures'], 1);
    assert.equal(degradedHealth['nextAttemptAt'], clock + 1000);
    assert.match(String(degradedHealth['lastError']), /fetch failed|ECONNREFUSED/);

    clock += 500;
    const skipped = await call(nodeD.base, 'POST', '/snapshots/fleet/replication/tick', {});
    assertOk(skipped);
    const skippedReport = resultsOf(skipped)['report'] as Record<string, unknown>;
    assert.equal((skippedReport['sources'] as Record<string, unknown>[])[0]!['skipped'], true);
    const forced = await call(
      nodeD.base,
      'POST',
      '/snapshots/fleet/replication/tick?force=true',
      {},
    );
    assertOk(forced);
    assert.equal(
      ((resultsOf(forced)['report'] as Record<string, unknown>)['sources'] as Record<string, unknown>[])[0]!['skipped'],
      false,
    );
    const forcedStatus = resultsOf(await call(nodeD.base, 'GET', '/snapshots/fleet/replication'));
    assert.equal(
      ((forcedStatus['health'] as Record<string, unknown>[])[0]!['consecutiveFailures']),
      2,
    );
  } finally {
    for (const stream of streams) stream.close();
    for (const handle of handles.reverse()) {
      await handle.close();
    }
    rmSync(root, { recursive: true, force: true });
  }
});
