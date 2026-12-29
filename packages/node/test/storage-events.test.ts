import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_STORAGE_EVENT_CAPACITY,
  DEFAULT_STORAGE_EVENT_HEARTBEAT_MS,
  DEFAULT_STORAGE_EVENT_MAX_EVENTS,
  DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
  MAX_STORAGE_EVENT_CAPACITY,
  MAX_STORAGE_EVENT_REPLAY_LIMIT,
  STORAGE_EVENT_TYPES,
  StorageEventLog,
  formatStorageEventId,
  parseStorageEventHistoryRequest,
  parseStorageEventId,
  parseStorageEventStreamRequest,
  parseStorageEventTypeFilter,
  pipeStorageEventStream,
  type StorageEvent,
  type StorageEventHistoryRequest,
  type StorageEventStreamRequest,
  type StorageEventStreamResponse,
  type StorageEventType,
} from '../src/http/storage-events.ts';

const BASE_ISO = '2026-12-29T00:00:00.000Z';

interface FakeResponse extends StorageEventStreamResponse {
  status: number | null;
  headers: Record<string, string> | null;
  flushed: boolean;
  ended: boolean;
  readonly chunks: string[];
  emitClose(): void;
}

function fakeResponse(options: { readonly withFlush?: boolean } = {}): FakeResponse {
  const closeListeners: Array<() => void> = [];
  const response: FakeResponse = {
    status: null,
    headers: null,
    flushed: false,
    ended: false,
    chunks: [],
    writeHead(status, headers) {
      response.status = status;
      response.headers = { ...headers };
    },
    write(chunk) {
      response.chunks.push(chunk);
      return true;
    },
    end() {
      response.ended = true;
    },
    on(event, listener) {
      if (event === 'close') closeListeners.push(listener);
    },
    emitClose() {
      for (const listener of closeListeners) listener();
    },
    ...(options.withFlush === false
      ? {}
      : {
          flushHeaders() {
            response.flushed = true;
          },
        }),
  };
  return response;
}

function streamRequest(
  overrides: Partial<StorageEventStreamRequest> = {},
): StorageEventStreamRequest {
  return {
    limit: 50,
    types: null,
    heartbeatMs: 60_000,
    timeoutMs: 0,
    maxEvents: 500,
    lastSequence: null,
    lastEventId: null,
    ...overrides,
  };
}

test('storage event ids format and parse only positive safe sequences', () => {
  assert.equal(formatStorageEventId(1), 'storage-1');
  assert.equal(formatStorageEventId(42), 'storage-42');
  assert.equal(parseStorageEventId('storage-1'), 1);
  assert.equal(parseStorageEventId('storage-42'), 42);
  assert.equal(parseStorageEventId('storage-0'), null);
  assert.equal(parseStorageEventId('storage-01'), null);
  assert.equal(parseStorageEventId('storage-'), null);
  assert.equal(parseStorageEventId('alarm-1'), null);
  assert.equal(parseStorageEventId('storage-999999999999999999999999'), null);
});

test('storage event log validates inputs and retains per-tenant windows', () => {
  assert.throws(
    () => new StorageEventLog({ capacity: 0 }),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.throws(
    () => new StorageEventLog({ capacity: MAX_STORAGE_EVENT_CAPACITY + 1 }),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.throws(
    () => new StorageEventLog({ capacity: 1.5 }),
    { code: 'E_VALIDATION_FAILED' },
  );
  const defaults = new StorageEventLog();
  assert.equal(defaults.capacity, DEFAULT_STORAGE_EVENT_CAPACITY);
  assert.deepEqual(defaults.recent('default', 10), []);
  const defaultEvent = defaults.record({
    type: 'snapshot.created',
    tenant: 'default',
    summary: 'Default clock event',
  });
  assert.match(defaultEvent.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  let tick = 0;
  const log = new StorageEventLog({
    capacity: 2,
    now: () => `2026-12-29T00:00:0${(tick += 1)}.000Z`,
  });
  const first = log.record({
    type: 'snapshot.created',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'Snapshot s1 captured',
  });
  assert.deepEqual(first, {
    eventId: 'storage-1',
    sequence: 1,
    type: 'snapshot.created',
    tenant: 'alpha',
    at: '2026-12-29T00:00:01.000Z',
    subjectId: 's1',
    summary: 'Snapshot s1 captured',
  });
  const second = log.record({
    type: 'snapshot.deleted',
    tenant: 'alpha',
    summary: 'Snapshot s1 deleted',
  });
  assert.equal(second.subjectId, null);
  assert.equal(second.sequence, 2);
  const other = log.record({
    type: 'retention.applied',
    tenant: 'beta',
    summary: 'Retention applied',
  });
  assert.equal(other.eventId, 'storage-1');
  assert.equal(other.sequence, 1);

  const third = log.record({
    type: 'snapshot.verified',
    tenant: 'alpha',
    summary: 'Snapshot s2 verified',
  });
  assert.equal(third.sequence, 3);
  assert.deepEqual(
    log.recent('alpha', 10).map((event) => event.eventId),
    ['storage-2', 'storage-3'],
  );
  assert.deepEqual(
    log.recent('alpha', 1).map((event) => event.eventId),
    ['storage-3'],
  );
  assert.deepEqual(log.after('alpha', 2).map((event) => event.eventId), ['storage-3']);
  assert.deepEqual(log.after('alpha', 3), []);
  assert.throws(() => log.after('alpha', 0), { code: 'E_RESUME_UNAVAILABLE' });
  assert.throws(() => log.after('alpha', 4), { code: 'E_RESUME_UNAVAILABLE' });
  assert.deepEqual(log.after('beta', 0).map((event) => event.eventId), ['storage-1']);
  assert.deepEqual(log.after('gamma', 0), []);
  assert.throws(() => log.after('gamma', 1), { code: 'E_RESUME_UNAVAILABLE' });
  assert.throws(() => log.after('alpha', -1), { code: 'E_VALIDATION_FAILED' });
  assert.throws(() => log.after('alpha', 1.5), { code: 'E_VALIDATION_FAILED' });
  assert.throws(() => log.recent('alpha', 0), { code: 'E_VALIDATION_FAILED' });
  assert.throws(() => log.recent('alpha', MAX_STORAGE_EVENT_REPLAY_LIMIT + 1), {
    code: 'E_VALIDATION_FAILED',
  });
  assert.throws(
    () => log.record({ type: 'snapshot.created', tenant: '', summary: 'x' }),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.throws(
    () =>
      log.record({
        type: 'not.a.type' as StorageEventType,
        tenant: 'alpha',
        summary: 'x',
      }),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.throws(
    () => log.record({ type: 'snapshot.created', tenant: 'alpha', summary: '' }),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.equal(STORAGE_EVENT_TYPES.length, 23);
});

test('storage event log fans out per tenant and isolates subscriber failures', () => {
  const log = new StorageEventLog({ now: () => BASE_ISO });
  const alphaSeen: StorageEvent[] = [];
  const betaSeen: StorageEvent[] = [];
  const unsubscribeAlpha = log.subscribe('alpha', (event) => alphaSeen.push(event));
  log.subscribe('alpha', () => {
    throw new Error('broken subscriber');
  });
  log.subscribe('beta', (event) => betaSeen.push(event));
  const first = log.record({
    type: 'schedule.created',
    tenant: 'alpha',
    summary: 'Schedule created',
  });
  log.record({
    type: 'schedule.deleted',
    tenant: 'beta',
    summary: 'Schedule deleted',
  });
  assert.deepEqual(alphaSeen, [first]);
  assert.equal(betaSeen.length, 1);
  assert.equal(betaSeen[0]?.eventId, 'storage-1');
  unsubscribeAlpha();
  log.record({ type: 'schedule.ticked', tenant: 'alpha', summary: 'Tick' });
  assert.equal(alphaSeen.length, 1);
  assert.throws(() => log.subscribe('', () => undefined), { code: 'E_VALIDATION_FAILED' });
});

test('storage event stream request parses bounds and resume markers', () => {
  const defaults = parseStorageEventStreamRequest(
    new URL('http://localhost/snapshots/events'),
    undefined,
  );
  assert.deepEqual(defaults, {
    limit: DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
    types: null,
    heartbeatMs: DEFAULT_STORAGE_EVENT_HEARTBEAT_MS,
    timeoutMs: 0,
    maxEvents: DEFAULT_STORAGE_EVENT_MAX_EVENTS,
    lastSequence: null,
    lastEventId: null,
  });
  const parsed = parseStorageEventStreamRequest(
    new URL(
      'http://localhost/snapshots/events?limit=5&heartbeatMs=100&timeoutMs=1000&maxEvents=7&type=snapshot.created,approval.approved',
    ),
    'storage-9',
  );
  assert.deepEqual(parsed, {
    limit: 5,
    types: ['snapshot.created', 'approval.approved'],
    heartbeatMs: 100,
    timeoutMs: 1000,
    maxEvents: 7,
    lastSequence: 9,
    lastEventId: 'storage-9',
  });
  assert.equal(
    parseStorageEventStreamRequest(
      new URL('http://localhost/snapshots/events?timeoutMs=0'),
      undefined,
    ).timeoutMs,
    0,
  );
  for (const query of [
    'limit=0',
    'limit=201',
    'limit=abc',
    'heartbeatMs=99',
    'heartbeatMs=60001',
    'timeoutMs=999',
    'timeoutMs=600001',
    'timeoutMs=-1',
    'maxEvents=0',
    'maxEvents=1001',
  ]) {
    assert.throws(
      () =>
        parseStorageEventStreamRequest(
          new URL(`http://localhost/snapshots/events?${query}`),
          undefined,
        ),
      { code: 'E_VALIDATION_FAILED' },
      query,
    );
  }
  assert.throws(
    () =>
      parseStorageEventStreamRequest(
        new URL('http://localhost/snapshots/events'),
        'alarm-1',
      ),
    { code: 'E_VALIDATION_FAILED' },
  );
});

test('pipeStorageEventStream replays, dedupes stale markers and streams live events', () => {
  const log = new StorageEventLog({ now: () => BASE_ISO });
  const first = log.record({
    type: 'snapshot.created',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'Snapshot s1 captured',
  });
  const second = log.record({
    type: 'snapshot.verified',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'Snapshot s1 verified',
  });
  const response = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ lastSequence: 2, lastEventId: 'storage-2' }),
    [first, second],
    response,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-nova-storage-stream': 'sse',
    'x-accel-buffering': 'no',
  });
  assert.equal(response.flushed, true);
  assert.deepEqual(response.chunks, []);
  const third = log.record({
    type: 'snapshot.locked',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'Snapshot s1 locked',
  });
  assert.deepEqual(response.chunks, [
    `id: ${third.eventId}\nevent: storage\ndata: ${JSON.stringify(third)}\n\n`,
  ]);
  response.emitClose();
  log.record({
    type: 'snapshot.restored',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'Snapshot s1 restored',
  });
  assert.equal(response.chunks.length, 1);

  const fresh = fakeResponse({ withFlush: false });
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ maxEvents: 10 }),
    log.recent('alpha', 10),
    fresh,
  );
  assert.equal(fresh.flushed, false);
  assert.equal(fresh.chunks.length, 4);
  assert.equal(fresh.ended, false);
  fresh.emitClose();
});

test('pipeStorageEventStream enforces the frame budget and timeout and emits heartbeats', async () => {
  const log = new StorageEventLog({ now: () => BASE_ISO });
  const first = log.record({
    type: 'schedule.created',
    tenant: 'alpha',
    summary: 'Schedule 1 created',
  });
  const second = log.record({
    type: 'schedule.ticked',
    tenant: 'alpha',
    summary: 'Schedule tick ran 1 due schedule(s)',
  });
  const budgeted = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ maxEvents: 1 }),
    [first, second],
    budgeted,
  );
  assert.equal(budgeted.ended, true);
  assert.equal(budgeted.chunks.length, 2);
  assert.match(budgeted.chunks[0]!, /^id: storage-1\nevent: storage\ndata: /);
  assert.equal(budgeted.chunks[1], 'event: closed\ndata: {"reason":"max_events"}\n\n');

  const timed = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ heartbeatMs: 5, timeoutMs: 25, maxEvents: 100 }),
    [first],
    timed,
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(timed.ended, true);
  assert.ok(timed.chunks.includes(': heartbeat\n\n'));
  assert.equal(timed.chunks.at(-1), 'event: closed\ndata: {"reason":"timeout"}\n\n');
  timed.emitClose();
});

test('storage event journal persists records, windows and sequences across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-storage-events-'));
  try {
    const file = join(dir, 'nested', 'storage-events.json');
    assert.throws(
      () => new StorageEventLog({ file: '' }),
      { code: 'E_VALIDATION_FAILED' },
    );
    const log = new StorageEventLog({
      file,
      capacity: 2,
      now: () => BASE_ISO,
    });
    assert.equal(log.file, file);
    log.record({ type: 'snapshot.created', tenant: 'alpha', subjectId: 's1', summary: 'one' });
    log.record({ type: 'snapshot.verified', tenant: 'alpha', subjectId: 's1', summary: 'two' });
    log.record({ type: 'snapshot.locked', tenant: 'alpha', subjectId: 's1', summary: 'three' });
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      tenants: { alpha: { latest: number; events: StorageEvent[] } };
    };
    assert.equal(stored.schema, 1);
    assert.equal(stored.tenants.alpha.latest, 3);
    assert.deepEqual(
      stored.tenants.alpha.events.map((event) => event.sequence),
      [2, 3],
    );

    const reopened = new StorageEventLog({ file, capacity: 2 });
    assert.deepEqual(
      reopened.recent('alpha', 10).map((event) => event.eventId),
      ['storage-2', 'storage-3'],
    );
    assert.deepEqual(reopened.after('alpha', 2).map((event) => event.eventId), ['storage-3']);
    const next = reopened.record({
      type: 'snapshot.restored',
      tenant: 'alpha',
      subjectId: 's1',
      summary: 'four',
    });
    assert.equal(next.eventId, 'storage-4');

    const trimmed = new StorageEventLog({ file, capacity: 1 });
    assert.deepEqual(trimmed.recent('alpha', 10).map((event) => event.eventId), ['storage-4']);

    const missing = new StorageEventLog({ file: join(dir, 'absent.json') });
    assert.deepEqual(missing.recent('alpha', 10), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage event journal rejects corrupt documents and reports I/O failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-storage-events-corrupt-'));
  const write = (name: string, content: string): string => {
    const file = join(dir, name);
    writeFileSync(file, content, 'utf8');
    return file;
  };
  const validEvent = (sequence: number, overrides: Record<string, unknown> = {}) => ({
    eventId: formatStorageEventId(sequence),
    sequence,
    type: 'snapshot.created',
    tenant: 'alpha',
    at: BASE_ISO,
    subjectId: null,
    summary: 'ok',
    ...overrides,
  });
  const doc = (overrides: Record<string, unknown> = {}) => ({
    schema: 1,
    tenants: {
      alpha: { latest: 1, events: [validEvent(1)] },
      ...overrides,
    },
  });
  const cases: Array<[string, string]> = [
    ['not-json', '{'],
    ['not-object', 'null'],
    ['schema', JSON.stringify({ schema: 2, tenants: {} })],
    ['tenants-not-object', JSON.stringify({ schema: 1, tenants: [] })],
    ['empty-tenant', JSON.stringify({ schema: 1, tenants: { '': { latest: 0, events: [] } } })],
    ['state-not-object', JSON.stringify({ schema: 1, tenants: { alpha: 1 } })],
    ['latest-type', JSON.stringify({ schema: 1, tenants: { alpha: { latest: '1', events: [] } } })],
    ['latest-float', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1.5, events: [] } } })],
    ['latest-negative', JSON.stringify({ schema: 1, tenants: { alpha: { latest: -1, events: [] } } })],
    ['events-not-array', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 0, events: {} } } })],
    ['event-not-object', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [1] } } })],
    ['sequence-type', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { sequence: '1', eventId: 'storage-1' })] } } })],
    ['sequence-float', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { sequence: 1.5 })] } } })],
    ['sequence-zero', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 0, events: [validEvent(0)] } } })],
    ['event-id', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { eventId: 'storage-9' })] } } })],
    ['event-type', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { type: 'unknown.type' })] } } })],
    ['event-tenant', JSON.stringify(doc({ alpha: { latest: 1, events: [validEvent(1, { tenant: 'beta' })] } }))],
    ['event-at-type', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { at: 5 })] } } })],
    ['event-at-empty', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { at: '' })] } } })],
    ['event-subject', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { subjectId: 5 })] } } })],
    ['event-summary-type', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { summary: 5 })] } } })],
    ['event-summary-empty', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [validEvent(1, { summary: '' })] } } })],
    ['order', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 2, events: [validEvent(2), validEvent(1)] } } })],
    ['latest-empty', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 1, events: [] } } })],
    ['latest-mismatch', JSON.stringify({ schema: 1, tenants: { alpha: { latest: 2, events: [validEvent(1)] } } })],
  ];
  try {
    for (const [name, content] of cases) {
      const file = write(`${name}.json`, content);
      assert.throws(
        () => new StorageEventLog({ file }),
        { code: 'E_STORAGE_EVENT_LOG_CORRUPT' },
        name,
      );
    }
    const dirAsFile = join(dir, 'as-directory');
    mkdirSync(dirAsFile);
    assert.throws(
      () => new StorageEventLog({ file: dirAsFile }),
      { code: 'E_STORAGE_EVENT_LOG_FAILED' },
    );

    // A blocked parent rolls the append back without an eviction.
    const blockedParent = join(dir, 'blocked-parent');
    const blockedFile = join(blockedParent, 'events.json');
    const blocked = new StorageEventLog({ file: blockedFile, capacity: 2 });
    writeFileSync(blockedParent, 'blocker', 'utf8');
    assert.throws(
      () => blocked.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'blocked' }),
      { code: 'E_STORAGE_EVENT_LOG_FAILED' },
    );
    assert.deepEqual(blocked.recent('alpha', 10), []);
    rmSync(blockedParent, { force: true });
    assert.equal(
      blocked.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'recovered' }).eventId,
      'storage-1',
    );

    // A temporary-path directory fails the write, gets cleaned and rolls back an eviction.
    const rollbackFile = join(dir, 'rollback', 'events.json');
    const rollback = new StorageEventLog({ file: rollbackFile, capacity: 1 });
    rollback.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'first' });
    const temporary = `${rollbackFile}.${process.pid}.tmp`;
    mkdirSync(temporary);
    assert.throws(
      () => rollback.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'second' }),
      { code: 'E_STORAGE_EVENT_LOG_FAILED' },
    );
    assert.deepEqual(rollback.recent('alpha', 10).map((event) => event.summary), ['first']);
    assert.equal(
      rollback.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'second' }).eventId,
      'storage-2',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage event type filters apply to replay, resume and history pages', () => {
  assert.equal(parseStorageEventTypeFilter(null), null);
  assert.deepEqual(parseStorageEventTypeFilter('snapshot.created,snapshot.created'), [
    'snapshot.created',
  ]);
  for (const raw of ['', ',', 'snapshot.created,', 'unknown.type']) {
    assert.throws(() => parseStorageEventTypeFilter(raw), { code: 'E_VALIDATION_FAILED' }, raw);
  }
  const defaults = parseStorageEventHistoryRequest(new URL('http://localhost/snapshots/events/history'));
  assert.deepEqual(defaults, {
    limit: DEFAULT_STORAGE_EVENT_REPLAY_LIMIT,
    types: null,
    beforeSequence: null,
    format: 'json',
  });
  const parsed = parseStorageEventHistoryRequest(
    new URL(
      'http://localhost/snapshots/events/history?limit=2&type=snapshot.created,upload.completed&before=storage-5&format=ndjson',
    ),
  );
  assert.deepEqual(parsed, {
    limit: 2,
    types: ['snapshot.created', 'upload.completed'],
    beforeSequence: 5,
    format: 'ndjson',
  });
  for (const query of [
    'limit=0',
    'limit=201',
    'limit=abc',
    'before=alarm-1',
    'format=xml',
    'type=unknown.type',
  ]) {
    assert.throws(
      () =>
        parseStorageEventHistoryRequest(
          new URL(`http://localhost/snapshots/events/history?${query}`),
        ),
      { code: 'E_VALIDATION_FAILED' },
      query,
    );
  }
  assert.deepEqual(parsed.types, ['snapshot.created', 'upload.completed']);

  const log = new StorageEventLog({ now: () => BASE_ISO });
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
  const second = log.record({ type: 'approval.approved', tenant: 'alpha', summary: 'two' });
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'three' });
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'four' });
  log.record({ type: 'upload.completed', tenant: 'alpha', summary: 'five' });
  assert.deepEqual(log.recent('alpha', 2, ['approval.approved']).map((e) => e.sequence), [2]);
  assert.deepEqual(
    log.after('alpha', 1, ['snapshot.created']).map((e) => e.sequence),
    [3, 4],
  );
  assert.deepEqual(log.after('alpha', 0, ['approval.approved']).map((e) => e.sequence), [2]);

  const request = (
    overrides: Partial<StorageEventHistoryRequest> = {},
  ): StorageEventHistoryRequest => ({
    limit: 2,
    types: null,
    beforeSequence: null,
    format: 'json',
    ...overrides,
  });
  const empty = log.history('gamma', request());
  assert.deepEqual(empty, {
    events: [],
    latestSequence: 0,
    oldestSequence: null,
    nextBefore: null,
  });
  const newest = log.history('alpha', request());
  assert.deepEqual(newest.events.map((e) => e.sequence), [4, 5]);
  assert.equal(newest.latestSequence, 5);
  assert.equal(newest.oldestSequence, 1);
  assert.equal(newest.nextBefore, 'storage-4');
  const middle = log.history('alpha', request({ beforeSequence: 4 }));
  assert.deepEqual(middle.events.map((e) => e.sequence), [2, 3]);
  assert.equal(middle.nextBefore, 'storage-2');
  const oldest = log.history('alpha', request({ beforeSequence: 2 }));
  assert.deepEqual(oldest.events.map((e) => e.sequence), [1]);
  assert.equal(oldest.nextBefore, null);
  const filtered = log.history(
    'alpha',
    request({ types: ['snapshot.created'], limit: 2, beforeSequence: null }),
  );
  assert.deepEqual(filtered.events.map((e) => e.sequence), [3, 4]);
  assert.equal(filtered.nextBefore, 'storage-3');
  assert.equal(second.sequence, 2);
  for (const bad of [
    request({ limit: 0 }),
    request({ limit: MAX_STORAGE_EVENT_REPLAY_LIMIT + 1 }),
    request({ limit: 1.5 }),
    request({ beforeSequence: -1 }),
    request({ beforeSequence: 1.5 }),
  ]) {
    assert.throws(() => log.history('alpha', bad), { code: 'E_VALIDATION_FAILED' });
  }
});

test('pipeStorageEventStream filters replay and live events by type', () => {
  const log = new StorageEventLog({ now: () => BASE_ISO });
  const created = log.record({
    type: 'snapshot.created',
    tenant: 'alpha',
    summary: 'created',
  });
  const approved = log.record({
    type: 'approval.approved',
    tenant: 'alpha',
    summary: 'approved',
  });
  const response = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ types: ['approval.approved'], maxEvents: 10 }),
    [created, approved],
    response,
  );
  assert.equal(response.chunks.length, 1);
  assert.match(response.chunks[0]!, /^id: storage-2\nevent: storage\ndata: /);
  log.record({ type: 'approval.approved', tenant: 'alpha', summary: 'approved again' });
  log.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'ignored' });
  assert.equal(response.chunks.length, 2);
  assert.match(response.chunks[1]!, /^id: storage-3\nevent: storage\ndata: /);
  response.emitClose();
});
