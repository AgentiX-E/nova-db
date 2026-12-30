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
  DEFAULT_STORAGE_EVENT_STREAM_QUEUE_LIMIT,
  DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
  MAX_STORAGE_EVENT_CAPACITY,
  MAX_STORAGE_EVENT_MAX_AGE_MS,
  MAX_STORAGE_EVENT_MAX_BYTES,
  MAX_STORAGE_EVENT_PRUNE_INTERVAL_MS,
  MAX_STORAGE_EVENT_REPLAY_LIMIT,
  MAX_STORAGE_EVENT_STREAM_QUEUE_LIMIT,
  MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
  MAX_STORAGE_EVENT_SUBJECT_LENGTH,
  MIN_STORAGE_EVENT_MAX_AGE_MS,
  MIN_STORAGE_EVENT_MAX_BYTES,
  MIN_STORAGE_EVENT_PRUNE_INTERVAL_MS,
  MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
  STORAGE_EVENT_TYPES,
  StorageEventLog,
  formatStorageEventId,
  formatStorageEventMetricsPrometheus,
  parseStorageEventExportRequest,
  parseStorageEventHistoryRequest,
  parseStorageEventId,
  parseStorageEventMetricsFormat,
  parseStorageEventStreamRequest,
  parseStorageEventSubjectFilter,
  parseStorageEventSubjectPatternFilter,
  parseStorageEventSubjectTopicFilter,
  parseStorageEventTimeRange,
  parseStorageEventTypeFilter,
  pipeStorageEventExport,
  pipeStorageEventStream,
  type StorageEvent,
  type StorageEventExportRequest,
  type StorageEventExportResponse,
  type StorageEventHistoryRequest,
  type StorageEventStreamRequest,
  type StorageEventStreamResponse,
  type StorageEventType,
} from '../src/http/storage-events.ts';

const BASE_ISO = '2026-12-29T00:00:00.000Z';
const BASE_MS = Date.parse(BASE_ISO);

interface FakeResponse extends StorageEventStreamResponse {
  status: number | null;
  headers: Record<string, string> | null;
  flushed: boolean;
  ended: boolean;
  readonly chunks: string[];
  emitClose(): void;
  emitDrain(): void;
}

function fakeResponse(
  options: {
    readonly withFlush?: boolean;
    readonly writeResult?: (index: number, chunk: string) => boolean;
  } = {},
): FakeResponse {
  const closeListeners: Array<() => void> = [];
  const drainListeners: Array<() => void> = [];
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
      return options.writeResult?.(response.chunks.length, chunk) ?? true;
    },
    end() {
      response.ended = true;
    },
    on(event, listener) {
      if (event === 'close') closeListeners.push(listener);
    },
    once(event, listener) {
      if (event === 'drain') drainListeners.push(listener);
    },
    emitClose() {
      for (const listener of closeListeners) listener();
    },
    emitDrain() {
      for (const listener of drainListeners.splice(0)) listener();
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
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    fromMs: null,
    toMs: null,
    heartbeatMs: 60_000,
    timeoutMs: 0,
    maxEvents: 500,
    queueLimit: DEFAULT_STORAGE_EVENT_STREAM_QUEUE_LIMIT,
    queueMaxBytes: DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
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
  assert.equal(STORAGE_EVENT_TYPES.length, 32);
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
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    fromMs: null,
    toMs: null,
    heartbeatMs: DEFAULT_STORAGE_EVENT_HEARTBEAT_MS,
    timeoutMs: 0,
    maxEvents: DEFAULT_STORAGE_EVENT_MAX_EVENTS,
    queueLimit: DEFAULT_STORAGE_EVENT_STREAM_QUEUE_LIMIT,
    queueMaxBytes: DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
    lastSequence: null,
    lastEventId: null,
  });
  const parsed = parseStorageEventStreamRequest(
    new URL(
      'http://localhost/snapshots/events?limit=5&heartbeatMs=100&timeoutMs=1000&maxEvents=7&queueLimit=8&queueMaxBytes=1024&type=snapshot.created,approval.approved&subject=s1&from=2026-12-29T00:00:00Z&to=2026-12-29T00:00:05.500Z',
    ),
    'storage-9',
  );
  assert.deepEqual(parsed, {
    limit: 5,
    types: ['snapshot.created', 'approval.approved'],
    subject: 's1',
    subjectPattern: null,
    subjectTopic: null,
    fromMs: Date.parse('2026-12-29T00:00:00Z'),
    toMs: Date.parse('2026-12-29T00:00:05.500Z'),
    heartbeatMs: 100,
    timeoutMs: 1000,
    maxEvents: 7,
    queueLimit: 8,
    queueMaxBytes: 1024,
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
    'queueLimit=0',
    `queueLimit=${MAX_STORAGE_EVENT_STREAM_QUEUE_LIMIT + 1}`,
    'queueMaxBytes=1',
    `queueMaxBytes=${MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES - 1}`,
    `queueMaxBytes=${MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES + 1}`,
    'queueMaxBytes=abc',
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
  assert.equal(
    parseStorageEventStreamRequest(
      new URL('http://localhost/snapshots/events'),
      undefined,
      { queueMaxBytes: 1024 },
    ).queueMaxBytes,
    1024,
  );
  assert.equal(
    parseStorageEventStreamRequest(
      new URL('http://localhost/snapshots/events?queueMaxBytes=2048'),
      undefined,
      { queueMaxBytes: 1024 },
    ).queueMaxBytes,
    2048,
  );
  assert.equal(
    parseStorageEventStreamRequest(
      new URL('http://localhost/snapshots/events?queueMaxBytes=0'),
      undefined,
      { queueMaxBytes: 1024 },
    ).queueMaxBytes,
    0,
  );
  for (const invalidDefault of [-1, 1, 255, MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES + 1, 1.5]) {
    assert.throws(
      () =>
        parseStorageEventStreamRequest(
          new URL('http://localhost/snapshots/events'),
          undefined,
          { queueMaxBytes: invalidDefault },
        ),
      { code: 'E_VALIDATION_FAILED' },
      String(invalidDefault),
    );
  }
});

test('storage activity metrics parse formats and render Prometheus text', () => {
  assert.equal(parseStorageEventMetricsFormat(null), 'json');
  assert.equal(parseStorageEventMetricsFormat('json'), 'json');
  assert.equal(parseStorageEventMetricsFormat('prometheus'), 'prometheus');
  for (const invalid of ['', 'text', 'openmetrics', 'JSON']) {
    assert.throws(() => parseStorageEventMetricsFormat(invalid), {
      code: 'E_VALIDATION_FAILED',
    });
  }
  assert.equal(
    formatStorageEventMetricsPrometheus({
      activeStreams: 2,
      openedStreams: 9,
      maxEventsCloses: 3,
      timeoutCloses: 2,
      slowConsumerCloses: 1,
      disconnectCloses: 1,
      droppedFrames: 4,
      droppedBytes: 512,
    }),
    [
      '# HELP novadb_storage_event_streams_opened_total Streams opened since the journal was created.',
      '# TYPE novadb_storage_event_streams_opened_total counter',
      'novadb_storage_event_streams_opened_total 9',
      '# HELP novadb_storage_event_streams_active Streams currently open.',
      '# TYPE novadb_storage_event_streams_active gauge',
      'novadb_storage_event_streams_active 2',
      '# HELP novadb_storage_event_streams_closed_total Streams closed, partitioned by close reason.',
      '# TYPE novadb_storage_event_streams_closed_total counter',
      'novadb_storage_event_streams_closed_total{reason="max_events"} 3',
      'novadb_storage_event_streams_closed_total{reason="timeout"} 2',
      'novadb_storage_event_streams_closed_total{reason="slow_consumer"} 1',
      'novadb_storage_event_streams_closed_total{reason="disconnect"} 1',
      '# HELP novadb_storage_event_stream_dropped_frames_total Frames discarded because a consumer could not keep up or disconnected.',
      '# TYPE novadb_storage_event_stream_dropped_frames_total counter',
      'novadb_storage_event_stream_dropped_frames_total 4',
      '# HELP novadb_storage_event_stream_dropped_bytes_total UTF-8 payload bytes discarded from streams.',
      '# TYPE novadb_storage_event_stream_dropped_bytes_total counter',
      'novadb_storage_event_stream_dropped_bytes_total 512',
      '',
    ].join('\n'),
  );
  assert.match(
    formatStorageEventMetricsPrometheus({
      activeStreams: 0,
      openedStreams: 0,
      maxEventsCloses: 0,
      timeoutCloses: 0,
      slowConsumerCloses: 0,
      disconnectCloses: 0,
      droppedFrames: 0,
      droppedBytes: 0,
    }),
    /novadb_storage_event_streams_closed_total\{reason="slow_consumer"\} 0\n/,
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
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    beforeSequence: null,
    afterSequence: null,
    fromMs: null,
    toMs: null,
    format: 'json',
  });
  const parsed = parseStorageEventHistoryRequest(
    new URL(
      'http://localhost/snapshots/events/history?limit=2&type=snapshot.created,upload.completed&subject=s1&before=storage-5&format=ndjson&from=2026-12-29T00:00:00Z&to=2026-12-29T09:00:00%2B08:00',
    ),
  );
  assert.deepEqual(parsed, {
    limit: 2,
    types: ['snapshot.created', 'upload.completed'],
    subject: 's1',
    subjectPattern: null,
    subjectTopic: null,
    beforeSequence: 5,
    afterSequence: null,
    fromMs: Date.parse('2026-12-29T00:00:00Z'),
    toMs: Date.parse('2026-12-29T09:00:00+08:00'),
    format: 'ndjson',
  });
  for (const query of [
    'limit=0',
    'limit=201',
    'limit=abc',
    'before=alarm-1',
    'format=xml',
    'type=unknown.type',
    'subject=',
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
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    beforeSequence: null,
    afterSequence: null,
    fromMs: null,
    toMs: null,
    format: 'json',
    ...overrides,
  });
  const empty = log.history('gamma', request());
  assert.deepEqual(empty, {
    events: [],
    latestSequence: 0,
    oldestSequence: null,
    nextBefore: null,
    nextAfter: null,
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

test('storage event age retention prunes expired windows on append, prune and load', () => {
  for (const bad of [0, MIN_STORAGE_EVENT_MAX_AGE_MS - 1, 1.5, MAX_STORAGE_EVENT_MAX_AGE_MS + 1]) {
    assert.throws(
      () => new StorageEventLog({ maxAgeMs: bad }),
      { code: 'E_VALIDATION_FAILED' },
      String(bad),
    );
  }
  assert.throws(
    () => new StorageEventLog({ maxAgeMs: '1000' as unknown as number }),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.equal(new StorageEventLog().maxAgeMs, null);
  const dir = mkdtempSync(join(tmpdir(), 'novadb-storage-events-age-'));
  try {
    let nowMs = BASE_MS;
    const file = join(dir, 'events.json');
    const log = new StorageEventLog({
      file,
      capacity: 10,
      maxAgeMs: 1_000,
      now: () => new Date(nowMs).toISOString(),
    });
    assert.equal(log.maxAgeMs, 1_000);
    log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'first' });
    log.record({ type: 'snapshot.created', tenant: 'beta', summary: 'beta first' });
    nowMs += 600;
    log.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'second' });
    assert.deepEqual(log.recent('alpha', 10).map((event) => event.sequence), [1, 2]);
    nowMs += 600;
    log.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'third' });
    assert.deepEqual(log.recent('alpha', 10).map((event) => event.sequence), [2, 3]);
    assert.deepEqual(log.recent('beta', 10), []);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      tenants: Record<string, { latest: number; events: StorageEvent[] }>;
    };
    assert.deepEqual(stored.tenants['alpha']!.events.map((event) => event.sequence), [2, 3]);
    assert.equal(stored.tenants['beta']!.latest, 1);
    assert.deepEqual(stored.tenants['beta']!.events, []);

    nowMs += 1_000;
    assert.equal(log.prune(), 2);
    assert.equal(log.prune(), 0);
    assert.deepEqual(log.recent('alpha', 10), []);
    assert.throws(() => log.after('alpha', 1), { code: 'E_RESUME_UNAVAILABLE' });
    assert.deepEqual(log.after('alpha', 3), []);
    assert.throws(() => log.after('alpha', 4), { code: 'E_RESUME_UNAVAILABLE' });
    assert.equal(
      log.record({ type: 'snapshot.restored', tenant: 'alpha', summary: 'fourth' }).sequence,
      4,
    );

    // Failed appends and failed prunes restore previously pruned records.
    const rollbackFile = join(dir, 'rollback.json');
    let clock = BASE_MS;
    const rollback = new StorageEventLog({
      file: rollbackFile,
      maxAgeMs: 1_000,
      now: () => new Date(clock).toISOString(),
    });
    const seen: StorageEvent[] = [];
    rollback.subscribe('alpha', (event) => seen.push(event));
    rollback.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
    const temporary = `${rollbackFile}.${process.pid}.tmp`;
    mkdirSync(temporary);
    clock += 2_000;
    assert.throws(
      () => rollback.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'two' }),
      { code: 'E_STORAGE_EVENT_LOG_FAILED' },
    );
    assert.deepEqual(rollback.recent('alpha', 10).map((event) => event.summary), ['one']);
    assert.equal(seen.length, 1);
    mkdirSync(temporary);
    assert.throws(() => rollback.prune(), { code: 'E_STORAGE_EVENT_LOG_FAILED' });
    assert.deepEqual(rollback.recent('alpha', 10).map((event) => event.summary), ['one']);
    rmSync(temporary, { recursive: true, force: true });
    const appended = rollback.record({
      type: 'snapshot.verified',
      tenant: 'alpha',
      summary: 'two',
    });
    assert.equal(appended.sequence, 2);
    assert.deepEqual(rollback.recent('alpha', 10).map((event) => event.summary), ['two']);
    assert.equal(seen.length, 2);
    assert.equal(rollback.prune(), 0);
    clock += 2_000;
    assert.equal(rollback.prune(), 1);

    // Loading a persisted journal applies the age window without rewriting it.
    const reloadFile = join(dir, 'reload.json');
    let reloadClock = BASE_MS;
    const writer = new StorageEventLog({
      file: reloadFile,
      now: () => new Date(reloadClock).toISOString(),
    });
    writer.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'old' });
    reloadClock += 500;
    writer.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'recent' });
    reloadClock += 600;
    const reloaded = new StorageEventLog({
      file: reloadFile,
      maxAgeMs: 1_000,
      now: () => new Date(reloadClock).toISOString(),
    });
    assert.deepEqual(reloaded.recent('alpha', 10).map((event) => event.eventId), ['storage-2']);
    assert.equal(reloaded.file, reloadFile);

    // Events with an unparseable timestamp are never considered expired.
    const oddFile = join(dir, 'odd.json');
    writeFileSync(
      oddFile,
      JSON.stringify({
        schema: 1,
        tenants: {
          alpha: {
            latest: 1,
            events: [
              {
                eventId: 'storage-1',
                sequence: 1,
                type: 'snapshot.created',
                tenant: 'alpha',
                at: 'yesterday',
                subjectId: null,
                summary: 'odd timestamp',
              },
            ],
          },
        },
      }),
      'utf8',
    );
    const odd = new StorageEventLog({
      file: oddFile,
      maxAgeMs: 1_000,
      now: () => new Date(BASE_MS + 60_000).toISOString(),
    });
    assert.deepEqual(odd.recent('alpha', 10).map((event) => event.sequence), [1]);
    assert.deepEqual(odd.prune(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage event time range parsing and inclusive filters', () => {
  assert.deepEqual(
    parseStorageEventTimeRange(new URL('http://localhost/snapshots/events')),
    { fromMs: null, toMs: null },
  );
  assert.deepEqual(
    parseStorageEventTimeRange(
      new URL(
        'http://localhost/snapshots/events?from=2026-12-29T00:00:00.000Z&to=2026-12-29',
      ),
    ),
    { fromMs: BASE_MS, toMs: Date.parse('2026-12-29') },
  );
  assert.deepEqual(
    parseStorageEventTimeRange(
      new URL('http://localhost/snapshots/events?from=2026-12-29T08:00:00%2B08:00'),
    ),
    { fromMs: BASE_MS, toMs: null },
  );
  assert.deepEqual(
    parseStorageEventTimeRange(
      new URL('http://localhost/snapshots/events?to=2026-12-29T00:00:00Z&from=2026-12-29T00:00:00Z'),
    ),
    { fromMs: BASE_MS, toMs: BASE_MS },
  );
  for (const query of [
    'from=',
    'to=',
    'from=yesterday',
    'to=1750000000000',
    'from=2026-13-01T00:00:00Z',
    'to=2026-12-29T99:00:00Z',
    'from=2026-12-30T00:00:00Z&to=2026-12-29T00:00:00Z',
  ]) {
    assert.throws(
      () => parseStorageEventTimeRange(new URL(`http://localhost/snapshots/events?${query}`)),
      { code: 'E_VALIDATION_FAILED' },
      query,
    );
  }

  let nowMs = BASE_MS;
  const log = new StorageEventLog({ now: () => new Date(nowMs).toISOString() });
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'first' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'second' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'third' });
  const historyRequest = (
    overrides: Partial<StorageEventHistoryRequest> = {},
  ): StorageEventHistoryRequest => ({
    limit: 10,
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    beforeSequence: null,
    afterSequence: null,
    fromMs: null,
    toMs: null,
    format: 'json',
    ...overrides,
  });
  const exportRequest = (
    overrides: Partial<StorageEventExportRequest> = {},
  ): StorageEventExportRequest => ({
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    fromMs: null,
    toMs: null,
    afterSequence: null,
    beforeSequence: null,
    ...overrides,
  });

  assert.deepEqual(
    log.recent('alpha', 10, null, { fromMs: BASE_MS + 1_000, toMs: BASE_MS + 1_000 })
      .map((event) => event.sequence),
    [2],
  );
  assert.deepEqual(
    log.recent('alpha', 10, ['snapshot.verified'], { fromMs: null, toMs: BASE_MS + 1_000 })
      .map((event) => event.sequence),
    [2],
  );
  assert.deepEqual(
    log.recent('alpha', 10, null, { fromMs: BASE_MS + 1_000, toMs: null })
      .map((event) => event.sequence),
    [2, 3],
  );
  assert.deepEqual(
    log.recent('alpha', 10, null, { fromMs: null, toMs: BASE_MS - 1 }),
    [],
  );
  assert.deepEqual(
    log.recent('alpha', 10, null, { fromMs: null, toMs: null }).map((event) => event.sequence),
    [1, 2, 3],
  );
  assert.deepEqual(
    log.after('alpha', 0, null, { fromMs: BASE_MS + 1_000, toMs: BASE_MS + 2_000 })
      .map((event) => event.sequence),
    [2, 3],
  );
  assert.deepEqual(
    log.after('alpha', 1, ['snapshot.locked'], { fromMs: null, toMs: BASE_MS + 1_000 }),
    [],
  );
  assert.deepEqual(
    log.history('alpha', historyRequest({ fromMs: BASE_MS, toMs: BASE_MS + 1_000 }))
      .events.map((event) => event.sequence),
    [1, 2],
  );
  assert.deepEqual(
    log.matching('alpha', exportRequest({ types: ['snapshot.created'], toMs: BASE_MS + 1_000 }))
      .map((event) => event.sequence),
    [1],
  );
  assert.deepEqual(
    log.matching('alpha', exportRequest({ fromMs: BASE_MS + 1_000 })).map((event) => event.sequence),
    [2, 3],
  );

  const dir = mkdtempSync(join(tmpdir(), 'novadb-storage-events-range-'));
  try {
    const oddFile = join(dir, 'odd.json');
    writeFileSync(
      oddFile,
      JSON.stringify({
        schema: 1,
        tenants: {
          alpha: {
            latest: 1,
            events: [
              {
                eventId: 'storage-1',
                sequence: 1,
                type: 'snapshot.created',
                tenant: 'alpha',
                at: 'yesterday',
                subjectId: null,
                summary: 'odd timestamp',
              },
            ],
          },
        },
      }),
      'utf8',
    );
    const odd = new StorageEventLog({ file: oddFile });
    assert.deepEqual(odd.matching('alpha', exportRequest()).map((event) => event.sequence), [1]);
    assert.deepEqual(
      odd.matching('alpha', exportRequest({ fromMs: BASE_MS })).map((event) => event.sequence),
      [],
    );
    assert.deepEqual(
      odd.matching('alpha', exportRequest({ toMs: BASE_MS })).map((event) => event.sequence),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage event history forward cursor and export matching enforce cursor bounds', () => {
  assert.throws(
    () =>
      parseStorageEventHistoryRequest(
        new URL('http://localhost/snapshots/events/history?before=storage-2&after=storage-1'),
      ),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.throws(
    () =>
      parseStorageEventHistoryRequest(
        new URL('http://localhost/snapshots/events/history?after=bogus'),
      ),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.throws(
    () =>
      parseStorageEventHistoryRequest(
        new URL('http://localhost/snapshots/events/history?from=bad'),
      ),
    { code: 'E_VALIDATION_FAILED' },
  );
  const parsedHistory = parseStorageEventHistoryRequest(
    new URL('http://localhost/snapshots/events/history?after=storage-3&limit=4&from=2026-12-29T00:00:00Z'),
  );
  assert.equal(parsedHistory.afterSequence, 3);
  assert.equal(parsedHistory.beforeSequence, null);
  assert.equal(parsedHistory.fromMs, BASE_MS);

  assert.deepEqual(
    parseStorageEventExportRequest(new URL('http://localhost/snapshots/events/export')),
    {
      types: null,
      subject: null,
      subjectPattern: null,
      subjectTopic: null,
      fromMs: null,
      toMs: null,
      afterSequence: null,
      beforeSequence: null,
    },
  );
  const parsedExport = parseStorageEventExportRequest(
    new URL(
      'http://localhost/snapshots/events/export?type=snapshot.created&subject=s1&after=storage-2&to=2026-12-29T00:00:05Z',
    ),
  );
  assert.equal(parsedExport.subject, 's1');
  assert.deepEqual(parsedExport.types, ['snapshot.created']);
  assert.equal(parsedExport.afterSequence, 2);
  assert.equal(parsedExport.beforeSequence, null);
  assert.equal(parsedExport.toMs, BASE_MS + 5_000);
  for (const query of [
    'after=bogus',
    'before=bogus',
    'from=bad',
    'type=unknown.type',
  ]) {
    assert.throws(
      () =>
        parseStorageEventExportRequest(
          new URL(`http://localhost/snapshots/events/export?${query}`),
        ),
      { code: 'E_VALIDATION_FAILED' },
      query,
    );
  }

  let nowMs = BASE_MS;
  const log = new StorageEventLog({ now: () => new Date(nowMs).toISOString() });
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'two' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'three' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'four' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'five' });
  const request = (
    overrides: Partial<StorageEventHistoryRequest> = {},
  ): StorageEventHistoryRequest => ({
    limit: 2,
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    beforeSequence: null,
    afterSequence: null,
    fromMs: null,
    toMs: null,
    format: 'json',
    ...overrides,
  });
  const firstPage = log.history('alpha', request({ afterSequence: 1 }));
  assert.deepEqual(firstPage.events.map((event) => event.sequence), [2, 3]);
  assert.equal(firstPage.nextAfter, 'storage-3');
  assert.equal(firstPage.nextBefore, null);
  assert.equal(firstPage.latestSequence, 5);
  assert.equal(firstPage.oldestSequence, 1);
  const secondPage = log.history('alpha', request({ afterSequence: 3 }));
  assert.deepEqual(secondPage.events.map((event) => event.sequence), [4, 5]);
  assert.equal(secondPage.nextAfter, null);
  const filtered = log.history(
    'alpha',
    request({ afterSequence: 0, types: ['snapshot.created'], limit: 2 }),
  );
  assert.deepEqual(filtered.events.map((event) => event.sequence), [1, 3]);
  assert.equal(filtered.nextAfter, 'storage-3');
  const ranged = log.history(
    'alpha',
    request({ afterSequence: 0, fromMs: BASE_MS + 1_000, toMs: BASE_MS + 3_000, limit: 10 }),
  );
  assert.deepEqual(ranged.events.map((event) => event.sequence), [2, 3, 4]);
  assert.equal(ranged.nextAfter, null);
  for (const cursor of [5, 6]) {
    const empty = log.history('alpha', request({ afterSequence: cursor }));
    assert.deepEqual(empty.events, []);
    assert.equal(empty.nextAfter, null);
    assert.equal(empty.nextBefore, null);
  }
  for (const bad of [
    request({ afterSequence: -1 }),
    request({ afterSequence: 1.5 }),
    request({ afterSequence: 1, beforeSequence: 3 }),
  ]) {
    assert.throws(() => log.history('alpha', bad), { code: 'E_VALIDATION_FAILED' });
  }

  const exportRequest = (
    overrides: Partial<StorageEventExportRequest> = {},
  ): StorageEventExportRequest => ({
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    fromMs: null,
    toMs: null,
    afterSequence: null,
    beforeSequence: null,
    ...overrides,
  });
  assert.deepEqual(
    log.matching('alpha', exportRequest()).map((event) => event.sequence),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(
    log.matching('alpha', exportRequest({ afterSequence: 2, beforeSequence: 5 }))
      .map((event) => event.sequence),
    [3, 4],
  );
  assert.deepEqual(
    log.matching('alpha', exportRequest({ types: ['snapshot.created'], afterSequence: 2 }))
      .map((event) => event.sequence),
    [3, 5],
  );
  assert.deepEqual(
    log.matching('alpha', exportRequest({ fromMs: BASE_MS + 2_000, toMs: BASE_MS + 3_000 }))
      .map((event) => event.sequence),
    [3, 4],
  );
  assert.deepEqual(log.matching('alpha', exportRequest({ afterSequence: 10 })), []);
  assert.deepEqual(log.matching('gamma', exportRequest()), []);
  for (const bad of [
    exportRequest({ afterSequence: -1 }),
    exportRequest({ beforeSequence: 1.5 }),
  ]) {
    assert.throws(() => log.matching('alpha', bad), { code: 'E_VALIDATION_FAILED' });
  }

  // A narrow retained window reports gaps for both pages and exports.
  const narrow = new StorageEventLog({ capacity: 2 });
  for (let index = 0; index < 4; index += 1) {
    narrow.record({ type: 'snapshot.created', tenant: 'alpha', summary: `event ${index}` });
  }
  assert.throws(
    () => narrow.history('alpha', request({ afterSequence: 1 })),
    { code: 'E_RESUME_UNAVAILABLE' },
  );
  assert.deepEqual(
    narrow.history('alpha', request({ afterSequence: 2 })).events.map((event) => event.sequence),
    [3, 4],
  );
  assert.throws(
    () => narrow.matching('alpha', exportRequest({ afterSequence: 1 })),
    { code: 'E_RESUME_UNAVAILABLE' },
  );
  assert.deepEqual(
    narrow.matching('alpha', exportRequest({ afterSequence: 2 })).map((event) => event.sequence),
    [3, 4],
  );

  // An age-emptied window keeps the sequence and rejects older forward cursors.
  let ageClock = BASE_MS;
  const aged = new StorageEventLog({
    maxAgeMs: 1_000,
    now: () => new Date(ageClock).toISOString(),
  });
  aged.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'old one' });
  aged.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'old two' });
  ageClock += 2_000;
  assert.equal(aged.prune(), 2);
  assert.throws(
    () => aged.history('alpha', request({ afterSequence: 1 })),
    { code: 'E_RESUME_UNAVAILABLE' },
  );
  assert.throws(
    () => aged.matching('alpha', exportRequest({ afterSequence: 1 })),
    { code: 'E_RESUME_UNAVAILABLE' },
  );
  const caughtUp = aged.history('alpha', request({ afterSequence: 2 }));
  assert.deepEqual(caughtUp.events, []);
  assert.equal(caughtUp.latestSequence, 2);
  assert.equal(caughtUp.oldestSequence, null);

  const wide = new StorageEventLog({ capacity: 300 });
  for (let index = 0; index < 230; index += 1) {
    wide.record({ type: 'snapshot.created', tenant: 'alpha', summary: `bulk ${index}` });
  }
  assert.equal(wide.matching('alpha', exportRequest()).length, 230);
});

test('pipeStorageEventStream applies time range filters to replay and live events', () => {
  let nowMs = BASE_MS;
  const log = new StorageEventLog({ now: () => new Date(nowMs).toISOString() });
  const first = log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'first' });
  nowMs += 1_000;
  const second = log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'second' });
  const response = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ toMs: BASE_MS + 1_000, maxEvents: 10 }),
    [first, second],
    response,
  );
  assert.equal(response.chunks.length, 2);
  nowMs += 1_000;
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'too late' });
  assert.equal(response.chunks.length, 2);
  nowMs -= 1_500;
  const inside = log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'inside' });
  assert.equal(response.chunks.length, 3);
  assert.match(response.chunks[2]!, new RegExp(`^id: ${inside.eventId}\\n`));
  response.emitClose();
});

interface ExportFakeResponse extends StorageEventExportResponse {
  ended: boolean;
  readonly chunks: string[];
  emitClose(): void;
  emitDrain(): void;
}

function exportFakeResponse(
  options: {
    writeResult?: (index: number) => boolean;
    closeOnWrite?: (index: number) => boolean;
  } = {},
): ExportFakeResponse {
  const closeListeners: Array<() => void> = [];
  const drainListeners: Array<() => void> = [];
  const response: ExportFakeResponse = {
    ended: false,
    chunks: [],
    write(chunk) {
      response.chunks.push(chunk);
      const index = response.chunks.length;
      if (options.closeOnWrite?.(index) === true) {
        for (const listener of [...closeListeners]) listener();
      }
      return options.writeResult?.(index) ?? true;
    },
    end() {
      response.ended = true;
    },
    on(event, listener) {
      if (event === 'close') closeListeners.push(listener);
    },
    once(event, listener) {
      if (event === 'drain') drainListeners.push(listener);
      else closeListeners.push(listener);
    },
    emitClose() {
      for (const listener of [...closeListeners]) listener();
    },
    emitDrain() {
      for (const listener of drainListeners.splice(0)) listener();
    },
  };
  return response;
}

test('pipeStorageEventExport streams NDJSON batches with backpressure and close handling', async () => {
  const log = new StorageEventLog({ now: () => BASE_ISO });
  const events = Array.from({ length: 5 }, (_, index) =>
    log.record({
      type: 'snapshot.created',
      tenant: 'alpha',
      summary: `event ${index + 1}`,
    }),
  );
  const emptyResponse = exportFakeResponse();
  await pipeStorageEventExport([], emptyResponse);
  assert.equal(emptyResponse.ended, true);
  assert.deepEqual(emptyResponse.chunks, []);

  const stalled = exportFakeResponse({ writeResult: (index) => index !== 1 });
  const pending = pipeStorageEventExport(events, stalled, 2);
  assert.equal(stalled.chunks.length, 1);
  assert.equal(stalled.chunks[0]!.trimEnd().split('\n').length, 2);
  assert.equal(stalled.ended, false);
  stalled.emitDrain();
  await pending;
  assert.equal(stalled.ended, true);
  assert.equal(stalled.chunks.length, 3);
  const lines = stalled.chunks.join('').trimEnd().split('\n');
  assert.deepEqual(
    lines.map((line) => (JSON.parse(line) as StorageEvent).sequence),
    [1, 2, 3, 4, 5],
  );

  const closedWhileWaiting = exportFakeResponse({ writeResult: (index) => index !== 1 });
  const waiting = pipeStorageEventExport(events, closedWhileWaiting, 2);
  closedWhileWaiting.emitClose();
  await waiting;
  assert.equal(closedWhileWaiting.ended, false);
  assert.equal(closedWhileWaiting.chunks.length, 1);

  const closedOnWrite = exportFakeResponse({
    writeResult: () => true,
    closeOnWrite: (index) => index === 1,
  });
  await pipeStorageEventExport(events, closedOnWrite, 2);
  assert.equal(closedOnWrite.ended, false);
  assert.equal(closedOnWrite.chunks.length, 1);

  const closedBackpressured = exportFakeResponse({
    writeResult: () => false,
    closeOnWrite: (index) => index === 1,
  });
  await pipeStorageEventExport(events, closedBackpressured, 2);
  assert.equal(closedBackpressured.ended, false);
  assert.equal(closedBackpressured.chunks.length, 1);
});

test('storage event subject filters parse and apply to replay, forward pages and exports', () => {
  assert.equal(parseStorageEventSubjectFilter(null), null);
  assert.equal(parseStorageEventSubjectFilter('s1'), 's1');
  assert.equal(
    parseStorageEventSubjectFilter('a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH)),
    'a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH),
  );
  for (const raw of ['', 'a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH + 1), 'a\nb', 'a\u0000b', 'a\u007fb']) {
    assert.throws(
      () => parseStorageEventSubjectFilter(raw),
      { code: 'E_VALIDATION_FAILED' },
      JSON.stringify(raw),
    );
  }
  assert.equal(
    parseStorageEventStreamRequest(
      new URL('http://localhost/snapshots/events?subject=s1'),
      undefined,
    ).subject,
    's1',
  );
  assert.equal(
    parseStorageEventHistoryRequest(
      new URL('http://localhost/snapshots/events/history?subject=s1'),
    ).subject,
    's1',
  );
  assert.equal(
    parseStorageEventExportRequest(
      new URL('http://localhost/snapshots/events/export?subject=s1'),
    ).subject,
    's1',
  );

  let nowMs = BASE_MS;
  const log = new StorageEventLog({ now: () => new Date(nowMs).toISOString() });
  log.record({ type: 'snapshot.created', tenant: 'alpha', subjectId: 's1', summary: 'one' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.verified', tenant: 'alpha', subjectId: 's2', summary: 'two' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.created', tenant: 'alpha', subjectId: 's2', summary: 'three' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.created', tenant: 'alpha', subjectId: 's1', summary: 'four' });
  log.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'five' });

  assert.deepEqual(
    log.recent('alpha', 10, null, null, 's1').map((event) => event.sequence),
    [1, 4],
  );
  assert.deepEqual(log.recent('alpha', 10, null, null, 'missing'), []);
  assert.deepEqual(
    log.after('alpha', 0, null, null, 's2').map((event) => event.sequence),
    [2, 3],
  );
  assert.deepEqual(
    log.after('alpha', 0, ['snapshot.created'], { fromMs: BASE_MS + 1_000, toMs: BASE_MS + 3_000 }, 's2')
      .map((event) => event.sequence),
    [3],
  );
  const historyRequest = (overrides: Partial<StorageEventHistoryRequest> = {}): StorageEventHistoryRequest => ({
    limit: 10,
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    beforeSequence: null,
    afterSequence: null,
    fromMs: null,
    toMs: null,
    format: 'json',
    ...overrides,
  });
  assert.deepEqual(
    log.history('alpha', historyRequest({ subject: 's1' })).events.map((event) => event.sequence),
    [1, 4],
  );
  assert.deepEqual(
    log.history('alpha', historyRequest({ subject: 's2', afterSequence: 0, limit: 1 })).events.map(
      (event) => event.sequence,
    ),
    [2],
  );
  assert.equal(
    log.history('alpha', historyRequest({ subject: 's2', afterSequence: 0, limit: 1 })).nextAfter,
    'storage-2',
  );
  const exportRequest = (overrides: Partial<StorageEventExportRequest> = {}): StorageEventExportRequest => ({
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    fromMs: null,
    toMs: null,
    afterSequence: null,
    beforeSequence: null,
    ...overrides,
  });
  assert.deepEqual(
    log.matching('alpha', exportRequest({ subject: 's2' })).map((event) => event.sequence),
    [2, 3],
  );
  assert.deepEqual(
    log.matching('alpha', exportRequest({ subject: 's2', types: ['snapshot.created'] })).map(
      (event) => event.sequence,
    ),
    [3],
  );
  assert.deepEqual(log.matching('alpha', exportRequest({ subject: 'missing' })), []);

  const response = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ subject: 's1', maxEvents: 10 }),
    log.recent('alpha', 10),
    response,
  );
  assert.equal(response.chunks.length, 2);
  assert.match(response.chunks[0]!, /^id: storage-1\nevent: storage\ndata: /);
  assert.match(response.chunks[1]!, /^id: storage-4\nevent: storage\ndata: /);
  log.record({ type: 'snapshot.verified', tenant: 'alpha', subjectId: 's2', summary: 'ignored' });
  assert.equal(response.chunks.length, 2);
  const live = log.record({
    type: 'snapshot.verified',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'live subject',
  });
  assert.equal(response.chunks.length, 3);
  assert.match(response.chunks[2]!, new RegExp(`^id: ${live.eventId}\\n`));
  response.emitClose();
});

test('pipeStorageEventStream queues frames under backpressure and closes slow consumers', async () => {
  const log = new StorageEventLog({ now: () => BASE_ISO });
  const first = log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
  const second = log.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'two' });
  const third = log.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'three' });
  const fourth = log.record({ type: 'snapshot.restored', tenant: 'alpha', summary: 'four' });

  // A blocked response buffers up to queueLimit frames and flushes them on drain.
  const queued = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(log, 'alpha', streamRequest({ queueLimit: 2, maxEvents: 10 }), [first], queued);
  assert.equal(queued.chunks.length, 1);
  const liveThree = log.record({ type: 'schedule.created', tenant: 'alpha', summary: 'live three' });
  const liveFour = log.record({ type: 'schedule.ticked', tenant: 'alpha', summary: 'live four' });
  assert.equal(queued.chunks.length, 1);
  queued.emitDrain();
  assert.equal(queued.chunks.length, 3);
  assert.match(queued.chunks[1]!, /^id: storage-5\nevent: storage\ndata: /);
  assert.match(queued.chunks[2]!, /^id: storage-6\nevent: storage\ndata: /);
  log.record({ type: 'schedule.ran', tenant: 'alpha', summary: 'live five' });
  assert.equal(queued.chunks.length, 4);
  assert.match(queued.chunks[3]!, /^id: storage-7\nevent: storage\ndata: /);
  queued.emitClose();
  assert.ok(liveThree.sequence === 5 && liveFour.sequence === 6);

  // Exceeding queueLimit closes the stream as a slow consumer and drops queued frames.
  const slow = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(log, 'alpha', streamRequest({ queueLimit: 1, maxEvents: 10 }), [first], slow);
  log.record({ type: 'schedule.ticked', tenant: 'alpha', summary: 'slow one' });
  log.record({ type: 'schedule.ran', tenant: 'alpha', summary: 'slow two' });
  assert.equal(slow.ended, true);
  assert.equal(slow.chunks.length, 2);
  assert.match(slow.chunks[0]!, /^id: storage-1\nevent: storage\ndata: /);
  assert.equal(slow.chunks[1], 'event: closed\ndata: {"reason":"slow_consumer"}\n\n');
  log.record({ type: 'schedule.ticked', tenant: 'alpha', summary: 'after slow close' });
  assert.equal(slow.chunks.length, 2);

  // The frame budget flushes queued frames before emitting the closed frame.
  const budgeted = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(log, 'alpha', streamRequest({ queueLimit: 5, maxEvents: 2 }), [first, second], budgeted);
  assert.equal(budgeted.ended, true);
  assert.equal(budgeted.chunks.length, 3);
  assert.match(budgeted.chunks[0]!, /^id: storage-1\nevent: storage\ndata: /);
  assert.match(budgeted.chunks[1]!, /^id: storage-2\nevent: storage\ndata: /);
  assert.equal(budgeted.chunks[2], 'event: closed\ndata: {"reason":"max_events"}\n\n');

  // A client disconnect while blocked clears the queue and stops draining.
  const disconnected = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(log, 'alpha', streamRequest({ queueLimit: 4, maxEvents: 10 }), [first], disconnected);
  log.record({ type: 'schedule.created', tenant: 'alpha', summary: 'queued before close' });
  disconnected.emitClose();
  disconnected.emitDrain();
  assert.equal(disconnected.chunks.length, 1);

  // Draining a partially blocked queue re-arms the drain wait for remaining frames.
  const reLog = new StorageEventLog({ now: () => BASE_ISO });
  const reFirst = reLog.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
  const reblocked = fakeResponse({ writeResult: (index) => index !== 1 && index !== 3 });
  pipeStorageEventStream(
    reLog,
    'alpha',
    streamRequest({ queueLimit: 5, maxEvents: 10 }),
    [reFirst],
    reblocked,
  );
  reLog.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'two' });
  reLog.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'three' });
  reblocked.emitDrain();
  assert.equal(reblocked.chunks.length, 3);
  assert.match(reblocked.chunks[1]!, /^id: storage-2\n/);
  assert.match(reblocked.chunks[2]!, /^id: storage-3\n/);
  reLog.record({ type: 'snapshot.restored', tenant: 'alpha', summary: 'four' });
  assert.equal(reblocked.chunks.length, 3);
  reblocked.emitDrain();
  assert.equal(reblocked.chunks.length, 4);
  assert.match(reblocked.chunks[3]!, /^id: storage-4\n/);
  reblocked.emitClose();

  // Heartbeats pause while the response is blocked and resume after drain.
  const heart = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ heartbeatMs: 5, queueLimit: 4, maxEvents: 100 }),
    [first],
    heart,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(heart.chunks.length, 1);
  heart.emitDrain();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(heart.chunks.includes(': heartbeat\n\n'));
  heart.emitClose();

  // A heartbeat write that reports backpressure arms the drain wait.
  const heartBlocked = fakeResponse({
    writeResult: (_index, chunk) => !chunk.startsWith(': heartbeat'),
  });
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ heartbeatMs: 5, queueLimit: 4, maxEvents: 100 }),
    [],
    heartBlocked,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(heartBlocked.chunks.includes(': heartbeat\n\n'));
  heartBlocked.emitDrain();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(heartBlocked.chunks.length >= 2);
  heartBlocked.emitClose();
});

test('storage event byte budget evicts oldest records across tenants and keeps the newest', () => {
  for (const bad of [0, MIN_STORAGE_EVENT_MAX_BYTES - 1, 1.5, MAX_STORAGE_EVENT_MAX_BYTES + 1]) {
    assert.throws(
      () => new StorageEventLog({ maxBytes: bad }),
      { code: 'E_VALIDATION_FAILED' },
      String(bad),
    );
  }
  assert.throws(
    () => new StorageEventLog({ maxBytes: '512' as unknown as number }),
    { code: 'E_VALIDATION_FAILED' },
  );
  for (const bad of [
    0,
    MIN_STORAGE_EVENT_PRUNE_INTERVAL_MS - 1,
    1.5,
    MAX_STORAGE_EVENT_PRUNE_INTERVAL_MS + 1,
  ]) {
    assert.throws(
      () => new StorageEventLog({ maxAgeMs: 1_000, pruneIntervalMs: bad }),
      { code: 'E_VALIDATION_FAILED' },
      String(bad),
    );
  }
  assert.throws(
    () => new StorageEventLog({ maxAgeMs: 1_000, pruneIntervalMs: '1000' as unknown as number }),
    { code: 'E_VALIDATION_FAILED' },
  );
  assert.throws(
    () => new StorageEventLog({ pruneIntervalMs: 1_000 }),
    { code: 'E_VALIDATION_FAILED' },
  );
  const defaults = new StorageEventLog();
  assert.equal(defaults.maxBytes, null);
  assert.equal(defaults.pruneIntervalMs, null);
  defaults.close();

  const dir = mkdtempSync(join(tmpdir(), 'novadb-storage-events-bytes-'));
  try {
    let nowMs = BASE_MS;
    const file = join(dir, 'events.json');
    const log = new StorageEventLog({
      file,
      capacity: 50,
      maxBytes: 450,
      now: () => new Date(nowMs).toISOString(),
    });
    assert.equal(log.maxBytes, 450);
    // A subscribed tenant with no events exercises the empty-tenant scan path.
    const ghost = log.subscribe('ghost', () => {});
    const bytesOf = (event: StorageEvent): number =>
      Buffer.byteLength(JSON.stringify(event), 'utf8');
    const totalBytes = (): number =>
      [...log.recent('alpha', 50), ...log.recent('beta', 50)].reduce(
        (sum, event) => sum + bytesOf(event),
        0,
      );

    const e1 = log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
    nowMs += 100;
    const e2 = log.record({ type: 'snapshot.created', tenant: 'beta', summary: 'two' });
    nowMs += 100;
    const e3 = log.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'three' });
    nowMs += 100;
    const e4 = log.record({ type: 'snapshot.locked', tenant: 'beta', summary: 'four' });
    assert.ok(totalBytes() <= 450);
    assert.deepEqual(log.recent('alpha', 10).map((event) => event.sequence), [2]);
    assert.deepEqual(log.recent('beta', 10).map((event) => event.sequence), [1, 2]);
    assert.ok(e1.sequence === 1 && e2.sequence === 1 && e3.sequence === 2 && e4.sequence === 2);

    nowMs += 100;
    const e5 = log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'five' });
    assert.ok(totalBytes() <= 450);
    assert.deepEqual(log.recent('alpha', 10).map((event) => event.sequence), [2, 3]);
    assert.deepEqual(log.recent('beta', 10).map((event) => event.sequence), [2]);

    nowMs += 100;
    log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'six' });
    assert.ok(totalBytes() <= 450);
    assert.deepEqual(log.recent('alpha', 10).map((event) => event.sequence), [3, 4]);
    assert.deepEqual(log.recent('beta', 10).map((event) => event.sequence), [2]);
    assert.equal(e5.sequence, 3);
    ghost();

    // prune() persists records dropped by the byte budget and reports their count.
    const single = new StorageEventLog({
      file: join(dir, 'single.json'),
      capacity: 10,
      maxBytes: MIN_STORAGE_EVENT_MAX_BYTES,
      now: () => new Date(nowMs).toISOString(),
    });
    const huge = single.record({
      type: 'snapshot.created',
      tenant: 'alpha',
      summary: 'x'.repeat(400),
    });
    assert.ok(bytesOf(huge) > MIN_STORAGE_EVENT_MAX_BYTES);
    assert.deepEqual(single.recent('alpha', 10).map((event) => event.sequence), [1]);
    const small = single.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'tiny' });
    assert.ok(bytesOf(small) <= MIN_STORAGE_EVENT_MAX_BYTES);
    assert.deepEqual(single.recent('alpha', 10).map((event) => event.sequence), [2]);
    assert.equal(single.prune(), 0);

    // A failed persist restores byte-evicted records and the appended sequence.
    const rollbackFile = join(dir, 'rollback.json');
    const rollback = new StorageEventLog({
      file: rollbackFile,
      capacity: 10,
      maxBytes: 300,
      now: () => BASE_ISO,
    });
    const seen: StorageEvent[] = [];
    rollback.subscribe('alpha', (event) => seen.push(event));
    rollback.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
    rollback.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'two' });
    const temporary = `${rollbackFile}.${process.pid}.tmp`;
    mkdirSync(temporary);
    assert.throws(
      () => rollback.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'three' }),
      { code: 'E_STORAGE_EVENT_LOG_FAILED' },
    );
    assert.deepEqual(
      rollback.recent('alpha', 10).map((event) => event.sequence),
      [1, 2],
    );
    assert.equal(seen.length, 2);
    assert.equal(rollback.prune(), 0);
    rmSync(temporary, { recursive: true, force: true });
    assert.equal(
      rollback.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'three' }).sequence,
      3,
    );
    assert.equal(seen.length, 3);
    assert.ok(
      [...rollback.recent('alpha', 10)].reduce((sum, event) => sum + bytesOf(event), 0) <= 300,
    );

    // Loading a persisted journal enforces the byte budget in memory without rewriting the file.
    const reloadFile = join(dir, 'reload.json');
    let writeClock = BASE_MS;
    const writer = new StorageEventLog({
      file: reloadFile,
      now: () => new Date(writeClock).toISOString(),
    });
    writer.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
    writeClock += 100;
    writer.record({ type: 'snapshot.created', tenant: 'beta', summary: 'two' });
    writeClock += 100;
    writer.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'three' });
    writeClock += 100;
    writer.record({ type: 'snapshot.locked', tenant: 'beta', summary: 'four' });
    const beforeLoad = JSON.parse(readFileSync(reloadFile, 'utf8')) as {
      tenants: Record<string, { events: StorageEvent[] }>;
    };
    assert.equal(beforeLoad.tenants['alpha']!.events.length, 2);
    const reloaded = new StorageEventLog({
      file: reloadFile,
      maxBytes: 300,
      now: () => BASE_ISO,
    });
    assert.deepEqual(reloaded.recent('alpha', 10).map((event) => event.sequence), [2]);
    assert.deepEqual(reloaded.recent('beta', 10).map((event) => event.sequence), [2]);
    const afterLoad = JSON.parse(readFileSync(reloadFile, 'utf8')) as {
      tenants: Record<string, { events: StorageEvent[] }>;
    };
    assert.equal(afterLoad.tenants['alpha']!.events.length, 2);
    reloaded.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'five' });
    const afterWrite = JSON.parse(readFileSync(reloadFile, 'utf8')) as {
      tenants: Record<string, { events: StorageEvent[] }>;
    };
    assert.deepEqual(
      afterWrite.tenants['alpha']!.events.map((event) => event.sequence),
      [3],
    );
    assert.deepEqual(
      afterWrite.tenants['beta']!.events.map((event) => event.sequence),
      [2],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage event background sweep prunes expired records on its interval and stops on close', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-storage-events-sweep-'));
  try {
    let nowMs = BASE_MS;
    const file = join(dir, 'sweep.json');
    const log = new StorageEventLog({
      file,
      capacity: 10,
      maxAgeMs: 1_000,
      pruneIntervalMs: 2_000,
      now: () => new Date(nowMs).toISOString(),
    });
    assert.equal(log.pruneIntervalMs, 2_000);
    log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
    log.record({ type: 'snapshot.created', tenant: 'beta', summary: 'two' });
    nowMs += 3_000;
    t.mock.timers.tick(2_000);
    assert.deepEqual(log.recent('alpha', 10), []);
    assert.deepEqual(log.recent('beta', 10), []);
    const cleared = JSON.parse(readFileSync(file, 'utf8')) as {
      tenants: Record<string, { latest: number; events: StorageEvent[] }>;
    };
    assert.equal(cleared.tenants['alpha']!.latest, 1);
    assert.deepEqual(cleared.tenants['alpha']!.events, []);

    // A failing sweep restores the window and keeps the timer alive for the next tick.
    log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'three' });
    const temporary = `${file}.${process.pid}.tmp`;
    mkdirSync(temporary);
    nowMs += 3_000;
    t.mock.timers.tick(2_000);
    assert.deepEqual(log.recent('alpha', 10).map((event) => event.summary), ['three']);
    rmSync(temporary, { recursive: true, force: true });
    t.mock.timers.tick(2_000);
    assert.deepEqual(log.recent('alpha', 10), []);

    // close() stops the sweep and is idempotent.
    log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'four' });
    log.close();
    log.close();
    nowMs += 3_000;
    t.mock.timers.tick(10_000);
    assert.deepEqual(log.recent('alpha', 10).map((event) => event.summary), ['four']);
    assert.equal(log.prune(), 1);
  } finally {
    t.mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stream metrics account for opened, closed and slow-consumer streams', async () => {
  const log = new StorageEventLog({ now: () => BASE_ISO });
  assert.deepEqual(log.metrics(), {
    activeStreams: 0,
    openedStreams: 0,
    maxEventsCloses: 0,
    timeoutCloses: 0,
    slowConsumerCloses: 0,
    disconnectCloses: 0,
    droppedFrames: 0,
    droppedBytes: 0,
  });
  const firstHandle = log.beginStream();
  assert.equal(log.metrics().activeStreams, 1);
  assert.equal(log.metrics().openedStreams, 1);
  firstHandle.finish('max_events');
  firstHandle.finish('timeout');
  assert.deepEqual(log.metrics(), {
    activeStreams: 0,
    openedStreams: 1,
    maxEventsCloses: 1,
    timeoutCloses: 0,
    slowConsumerCloses: 0,
    disconnectCloses: 0,
    droppedFrames: 0,
    droppedBytes: 0,
  });
  log.beginStream().finish('timeout');
  log.beginStream().finish('slow_consumer', 3);
  log.beginStream().finish('disconnect', 1);
  assert.deepEqual(log.metrics(), {
    activeStreams: 0,
    openedStreams: 4,
    maxEventsCloses: 1,
    timeoutCloses: 1,
    slowConsumerCloses: 1,
    disconnectCloses: 1,
    droppedFrames: 4,
    droppedBytes: 0,
  });
  assert.ok(Object.isFrozen(log.metrics()));

  const first = log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
  const second = log.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'two' });

  // Frame budget closes count once and ignore a later close event.
  const budgeted = fakeResponse();
  pipeStorageEventStream(log, 'alpha', streamRequest({ maxEvents: 1 }), [first, second], budgeted);
  assert.equal(log.metrics().maxEventsCloses, 2);
  assert.equal(log.metrics().activeStreams, 0);
  budgeted.emitClose();
  assert.equal(log.metrics().disconnectCloses, 1);
  assert.equal(log.metrics().openedStreams, 5);

  // Timeout closes count and ignore a later close event.
  const timed = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ heartbeatMs: 5, timeoutMs: 15, maxEvents: 100 }),
    [first],
    timed,
  );
  assert.equal(log.metrics().activeStreams, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(timed.ended, true);
  assert.equal(log.metrics().timeoutCloses, 2);
  assert.equal(log.metrics().activeStreams, 0);
  timed.emitClose();
  assert.equal(log.metrics().disconnectCloses, 1);

  // Slow consumers count the overflowing frame plus every queued frame they lose.
  const slow = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(log, 'alpha', streamRequest({ queueLimit: 1, maxEvents: 10 }), [first], slow);
  log.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'three' });
  log.record({ type: 'snapshot.restored', tenant: 'alpha', summary: 'four' });
  assert.equal(slow.ended, true);
  assert.equal(log.metrics().slowConsumerCloses, 2);
  assert.equal(log.metrics().droppedFrames, 6);
  assert.equal(log.metrics().activeStreams, 0);
  slow.emitClose();
  assert.equal(log.metrics().disconnectCloses, 1);

  // A client disconnect drops queued frames and counts once.
  const disconnected = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ queueLimit: 4, maxEvents: 10 }),
    [first],
    disconnected,
  );
  log.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'queued before close' });
  assert.equal(log.metrics().activeStreams, 1);
  disconnected.emitClose();
  assert.equal(log.metrics().disconnectCloses, 2);
  assert.equal(log.metrics().droppedFrames, 7);
  assert.equal(log.metrics().activeStreams, 0);
  disconnected.emitDrain();

  // An overflowing frame that also reaches the budget closes once as slow_consumer.
  const overflowLog = new StorageEventLog({ now: () => BASE_ISO });
  const seed = overflowLog.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'one' });
  const overflow = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(
    overflowLog,
    'alpha',
    streamRequest({ queueLimit: 1, maxEvents: 3 }),
    [seed],
    overflow,
  );
  overflowLog.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'two' });
  overflowLog.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'three' });
  assert.equal(overflow.ended, true);
  assert.equal(overflowLog.metrics().slowConsumerCloses, 1);
  assert.equal(overflowLog.metrics().maxEventsCloses, 0);
  assert.equal(overflowLog.metrics().droppedFrames, 2);
  assert.equal(overflowLog.metrics().activeStreams, 0);
});

test('storage activity stream queue enforces byte bounds and tracks dropped bytes', () => {
  const frameOf = (event: StorageEvent): string =>
    `id: ${event.eventId}\nevent: storage\ndata: ${JSON.stringify(event)}\n\n`;
  const bytesOf = (event: StorageEvent): number => Buffer.byteLength(frameOf(event), 'utf8');

  // Queued frames within the byte bound overflow when the next frame would exceed it.
  const log = new StorageEventLog({ now: () => BASE_ISO });
  const seed = log.record({
    type: 'snapshot.created',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'seed',
  });
  const multi = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ queueLimit: 10, queueMaxBytes: 1024, maxEvents: 10 }),
    [seed],
    multi,
  );
  const first = log.record({
    type: 'snapshot.verified',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'a'.repeat(100),
  });
  const second = log.record({
    type: 'snapshot.locked',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'b'.repeat(100),
  });
  assert.equal(multi.ended, false);
  assert.equal(log.metrics().slowConsumerCloses, 0);
  const third = log.record({
    type: 'snapshot.restored',
    tenant: 'alpha',
    subjectId: 's1',
    summary: 'c'.repeat(1000),
  });
  assert.equal(multi.ended, true);
  assert.equal(multi.chunks.at(-1), 'event: closed\ndata: {"reason":"slow_consumer"}\n\n');
  assert.equal(log.metrics().slowConsumerCloses, 1);
  assert.equal(log.metrics().droppedFrames, 3);
  assert.equal(log.metrics().droppedBytes, bytesOf(first) + bytesOf(second) + bytesOf(third));
  assert.equal(log.metrics().activeStreams, 0);

  // A single frame larger than the byte bound closes the stream as soon as it is queued.
  const soloLog = new StorageEventLog({ now: () => BASE_ISO });
  const soloSeed = soloLog.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'seed' });
  const solo = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(
    soloLog,
    'alpha',
    streamRequest({
      queueLimit: 10,
      queueMaxBytes: MIN_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
      maxEvents: 10,
    }),
    [soloSeed],
    solo,
  );
  const huge = soloLog.record({
    type: 'snapshot.verified',
    tenant: 'alpha',
    summary: 'z'.repeat(400),
  });
  assert.equal(solo.ended, true);
  assert.equal(soloLog.metrics().droppedFrames, 1);
  assert.equal(soloLog.metrics().droppedBytes, bytesOf(huge));

  // Draining releases queued bytes so later frames flow again.
  const drainLog = new StorageEventLog({ now: () => BASE_ISO });
  const drainSeed = drainLog.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'seed' });
  const drained = fakeResponse({ writeResult: (index) => index !== 1 });
  pipeStorageEventStream(
    drainLog,
    'alpha',
    streamRequest({ queueLimit: 10, queueMaxBytes: 1024, maxEvents: 10 }),
    [drainSeed],
    drained,
  );
  drainLog.record({ type: 'snapshot.verified', tenant: 'alpha', summary: 'd'.repeat(100) });
  drainLog.record({ type: 'snapshot.locked', tenant: 'alpha', summary: 'e'.repeat(100) });
  drained.emitDrain();
  const after = drainLog.record({
    type: 'snapshot.restored',
    tenant: 'alpha',
    summary: 'f'.repeat(100),
  });
  assert.equal(drained.ended, false);
  assert.equal(drained.chunks.length, 4);
  assert.ok(drained.chunks[3]!.includes(`id: ${after.eventId}`));
  assert.equal(drainLog.metrics().droppedFrames, 0);
  assert.equal(drainLog.metrics().droppedBytes, 0);
  assert.equal(drainLog.metrics().activeStreams, 1);
  drained.emitClose();
  assert.equal(drainLog.metrics().activeStreams, 0);
  assert.equal(drainLog.metrics().disconnectCloses, 1);
});

test('storage activity stream metrics persist, validate and survive failed writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-storage-events-metrics-'));
  try {
    const file = join(dir, 'storage-events.json');

    // Legacy journals without streamMetrics start with zero counters.
    writeFileSync(file, JSON.stringify({ schema: 1, tenants: {} }));
    const legacy = new StorageEventLog({ file, now: () => BASE_ISO });
    assert.equal(legacy.metrics().openedStreams, 0);
    assert.equal(legacy.metrics().droppedBytes, 0);
    legacy.beginStream().finish('slow_consumer', 2, 321);
    legacy.beginStream().finish('max_events');
    legacy.beginStream().finish('timeout');
    legacy.beginStream().finish('disconnect', 1, 9);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      streamMetrics: Record<string, number>;
    };
    assert.equal(stored.streamMetrics['openedStreams'], 4);
    assert.equal(stored.streamMetrics['droppedFrames'], 3);
    assert.equal(stored.streamMetrics['droppedBytes'], 330);
    assert.equal('activeStreams' in stored.streamMetrics, false);

    const reopened = new StorageEventLog({ file, now: () => BASE_ISO });
    assert.deepEqual(reopened.metrics(), {
      activeStreams: 0,
      openedStreams: 4,
      maxEventsCloses: 1,
      timeoutCloses: 1,
      slowConsumerCloses: 1,
      disconnectCloses: 1,
      droppedFrames: 3,
      droppedBytes: 330,
    });
    const handle = reopened.beginStream();
    assert.equal(reopened.metrics().activeStreams, 1);
    handle.finish('max_events');
    const reopenedAgain = new StorageEventLog({ file });
    assert.equal(reopenedAgain.metrics().openedStreams, 5);
    assert.equal(reopenedAgain.metrics().activeStreams, 0);
    assert.equal(reopenedAgain.metrics().maxEventsCloses, 2);

    // A failed counter write never fails the stream and retries on the next journal write.
    const blocking = `${file}.${process.pid}.tmp`;
    mkdirSync(blocking);
    const failing = new StorageEventLog({ file, now: () => BASE_ISO });
    const failingHandle = failing.beginStream();
    failingHandle.finish('slow_consumer', 1, 7);
    assert.equal(failing.metrics().openedStreams, 6);
    assert.equal(failing.metrics().droppedBytes, 337);
    rmSync(blocking, { recursive: true, force: true });
    failing.record({ type: 'snapshot.created', tenant: 'alpha', summary: 'retry' });
    const retried = new StorageEventLog({ file });
    assert.equal(retried.metrics().openedStreams, 6);
    assert.equal(retried.metrics().slowConsumerCloses, 2);
    assert.equal(retried.metrics().droppedBytes, 337);
    assert.deepEqual(retried.recent('alpha', 10).map((event) => event.summary), ['retry']);

    const zeroMetrics = {
      openedStreams: 0,
      maxEventsCloses: 0,
      timeoutCloses: 0,
      slowConsumerCloses: 0,
      disconnectCloses: 0,
      droppedFrames: 0,
      droppedBytes: 0,
    };
    const corruptCases: unknown[] = [
      [],
      { ...zeroMetrics, extra: 1 },
      { ...zeroMetrics, droppedBytes: undefined },
      { ...zeroMetrics, droppedBytes: -1 },
      { ...zeroMetrics, openedStreams: 1.5 },
      { ...zeroMetrics, droppedFrames: '2' },
    ];
    for (const streamMetrics of corruptCases) {
      writeFileSync(file, JSON.stringify({ schema: 1, tenants: {}, streamMetrics }));
      assert.throws(
        () => new StorageEventLog({ file }),
        { code: 'E_STORAGE_EVENT_LOG_CORRUPT' },
        JSON.stringify(streamMetrics),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('storage event subject patterns parse and filter replays, pages, exports and streams', () => {
  assert.equal(parseStorageEventSubjectPatternFilter(null), null);
  assert.equal(parseStorageEventSubjectPatternFilter('orders-*'), 'orders-*');
  assert.equal(
    parseStorageEventSubjectPatternFilter('a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH)),
    'a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH),
  );
  for (const raw of [
    '',
    'a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH + 1),
    'a\nb',
    'a\u0000b',
    'a\u007fb',
  ]) {
    assert.throws(
      () => parseStorageEventSubjectPatternFilter(raw),
      { code: 'E_VALIDATION_FAILED' },
      JSON.stringify(raw),
    );
  }
  assert.equal(
    parseStorageEventStreamRequest(
      new URL('http://localhost/snapshots/events?subjectPattern=orders-*'),
      undefined,
    ).subjectPattern,
    'orders-*',
  );
  assert.equal(
    parseStorageEventHistoryRequest(
      new URL('http://localhost/snapshots/events/history?subjectPattern=orders-?'),
    ).subjectPattern,
    'orders-?',
  );
  assert.equal(
    parseStorageEventExportRequest(
      new URL('http://localhost/snapshots/events/export?subjectPattern=*2026*'),
    ).subjectPattern,
    '*2026*',
  );

  let nowMs = BASE_MS;
  const log = new StorageEventLog({ now: () => new Date(nowMs).toISOString() });
  log.record({ type: 'snapshot.created', tenant: 'alpha', subjectId: 'orders.2026.01', summary: 'one' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.verified', tenant: 'alpha', subjectId: 'orders.2026.02', summary: 'two' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.locked', tenant: 'alpha', subjectId: 'orders-2026', summary: 'three' });
  nowMs += 1_000;
  log.record({ type: 'snapshot.created', tenant: 'alpha', subjectId: 'invoices.2026', summary: 'four' });
  nowMs += 1_000;
  log.record({ type: 'schedule.created', tenant: 'alpha', subjectId: 's12', summary: 'five' });
  nowMs += 1_000;
  log.record({ type: 'retention.applied', tenant: 'alpha', summary: 'six' });

  const ids = (events: readonly StorageEvent[]): number[] => events.map((event) => event.sequence);
  // `*` spans separators; `?` matches one character; null subjects never match a pattern.
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, 'orders.*')), [1, 2]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, 'orders-?0?6')), [3]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, '*')), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, '*.2026.0?')), [1, 2]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, '*orders*20?6*')), [1, 2, 3]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, 'orders**')), [1, 2, 3]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, '*2026*')), [1, 2, 3, 4]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, 's1')), []);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, 'orders')), []);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, 'no-match*')), []);
  // Exact `subject` and `subjectPattern` are conjunctive.
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, 'orders-2026', 'orders*')), [3]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, 'orders.2026.01', 'orders-*')), []);
  assert.deepEqual(ids(log.after('alpha', 0, null, null, null, 'orders.2026.*')), [1, 2]);
  assert.deepEqual(
    ids(log.after('alpha', 1, ['snapshot.verified', 'snapshot.locked'], null, null, 'orders*')),
    [2, 3],
  );

  const historyRequest = (overrides: Partial<StorageEventHistoryRequest> = {}): StorageEventHistoryRequest => ({
    limit: 10,
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    beforeSequence: null,
    afterSequence: null,
    fromMs: null,
    toMs: null,
    format: 'json',
    ...overrides,
  });
  assert.deepEqual(
    ids(log.history('alpha', historyRequest({ subjectPattern: 'orders*', limit: 2 })).events),
    [2, 3],
  );
  assert.deepEqual(
    ids(
      log.history(
        'alpha',
        historyRequest({ subjectPattern: 'orders*', afterSequence: 0, limit: 2 }),
      ).events,
    ),
    [1, 2],
  );

  const exportRequest = (overrides: Partial<StorageEventExportRequest> = {}): StorageEventExportRequest => ({
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    fromMs: null,
    toMs: null,
    afterSequence: null,
    beforeSequence: null,
    ...overrides,
  });
  assert.deepEqual(
    ids(log.matching('alpha', exportRequest({ subjectPattern: '*2026', types: ['snapshot.created'] }))),
    [4],
  );
  assert.deepEqual(
    ids(log.matching('alpha', exportRequest({ subjectPattern: 'orders*', beforeSequence: 3 }))),
    [1, 2],
  );

  const response = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ subjectPattern: 'orders-*', maxEvents: 10 }),
    log.recent('alpha', 10),
    response,
  );
  assert.equal(response.chunks.length, 1);
  assert.match(response.chunks[0]!, /^id: storage-3\n/);
  log.record({ type: 'snapshot.verified', tenant: 'alpha', subjectId: 'orders-2027', summary: 'live' });
  assert.equal(response.chunks.length, 2);
  log.record({ type: 'snapshot.verified', tenant: 'alpha', subjectId: 'invoices-2027', summary: 'ignored' });
  assert.equal(response.chunks.length, 2);
  response.emitClose();
});

test('storage event subject topics parse NATS-style tokens and filter replays, pages, exports and streams', () => {
  assert.equal(parseStorageEventSubjectTopicFilter(null), null);
  for (const valid of ['orders.created', '*', '>', 'orders.*', 'orders.>', 'a.*.b', 'a.b.c.>']) {
    assert.equal(parseStorageEventSubjectTopicFilter(valid), valid);
  }
  assert.equal(
    parseStorageEventSubjectTopicFilter('a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH)),
    'a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH),
  );
  for (const raw of [
    '',
    'a'.repeat(MAX_STORAGE_EVENT_SUBJECT_LENGTH + 1),
    'a\nb',
    'a\u0000b',
    'a\u007fb',
    'orders..created',
    '.orders',
    'orders.',
    'orders.>.created',
    'a.>.>',
    'a.*x',
    'a.>x',
    'a.x>',
    '>.*',
    'a.b.*>',
  ]) {
    assert.throws(
      () => parseStorageEventSubjectTopicFilter(raw),
      { code: 'E_VALIDATION_FAILED' },
      JSON.stringify(raw),
    );
  }
  assert.equal(
    parseStorageEventStreamRequest(
      new URL('http://localhost/snapshots/events?subjectTopic=orders.*'),
      undefined,
    ).subjectTopic,
    'orders.*',
  );
  assert.equal(
    parseStorageEventHistoryRequest(
      new URL('http://localhost/snapshots/events/history?subjectTopic=orders.>'),
    ).subjectTopic,
    'orders.>',
  );
  assert.equal(
    parseStorageEventExportRequest(
      new URL('http://localhost/snapshots/events/export?subjectTopic=*.created'),
    ).subjectTopic,
    '*.created',
  );

  let nowMs = BASE_MS;
  const log = new StorageEventLog({ now: () => new Date(nowMs).toISOString() });
  const subjects: Array<string | null> = [
    'orders.created',
    'orders.created.v1',
    'orders',
    'invoices.created',
    null,
    'standalone',
  ];
  for (const [index, subjectId] of subjects.entries()) {
    log.record({
      type: 'snapshot.created',
      tenant: 'alpha',
      ...(subjectId === null ? {} : { subjectId }),
      summary: `event-${index + 1}`,
    });
    nowMs += 1_000;
  }

  const ids = (events: readonly StorageEvent[]): number[] => events.map((event) => event.sequence);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, 'orders.*')), [1]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, 'orders.>')), [1, 2]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, '>')), [1, 2, 3, 4, 6]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, '*')), [3, 6]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, '*.created')), [1, 4]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, 'orders.*.v1')), [2]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, 'orders.created')), [1]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, 'invoices.>')), [4]);
  assert.deepEqual(ids(log.recent('alpha', 10, null, null, null, null, 'orders.*')), [1]);
  // Exact subject, wildcard pattern and topic are conjunctive.
  assert.deepEqual(
    ids(log.recent('alpha', 10, null, null, 'orders.created', 'orders*', 'orders.*')),
    [1],
  );
  assert.deepEqual(
    ids(log.recent('alpha', 10, null, null, 'orders.created.v1', null, 'orders.>')),
    [2],
  );
  assert.deepEqual(
    ids(log.recent('alpha', 10, null, null, null, 'orders*', 'invoices.>')),
    [],
  );
  assert.deepEqual(ids(log.after('alpha', 1, null, null, null, null, 'orders.>')), [2]);

  const historyRequest = (overrides: Partial<StorageEventHistoryRequest> = {}): StorageEventHistoryRequest => ({
    limit: 10,
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    beforeSequence: null,
    afterSequence: null,
    fromMs: null,
    toMs: null,
    format: 'json',
    ...overrides,
  });
  assert.deepEqual(
    ids(log.history('alpha', historyRequest({ subjectTopic: 'orders.>' })).events),
    [1, 2],
  );
  assert.deepEqual(
    ids(
      log.history(
        'alpha',
        historyRequest({ subjectTopic: 'orders.*', afterSequence: 1, limit: 5 }),
      ).events,
    ),
    [],
  );

  const exportRequest = (overrides: Partial<StorageEventExportRequest> = {}): StorageEventExportRequest => ({
    types: null,
    subject: null,
    subjectPattern: null,
    subjectTopic: null,
    fromMs: null,
    toMs: null,
    afterSequence: null,
    beforeSequence: null,
    ...overrides,
  });
  assert.deepEqual(ids(log.matching('alpha', exportRequest({ subjectTopic: '*.created' }))), [1, 4]);

  const response = fakeResponse();
  pipeStorageEventStream(
    log,
    'alpha',
    streamRequest({ subjectTopic: 'orders.>', maxEvents: 10 }),
    log.recent('alpha', 10),
    response,
  );
  assert.equal(response.chunks.length, 2);
  assert.match(response.chunks[0]!, /^id: storage-1\n/);
  log.record({
    type: 'snapshot.verified',
    tenant: 'alpha',
    subjectId: 'orders.shipped',
    summary: 'live',
  });
  assert.equal(response.chunks.length, 3);
  log.record({
    type: 'snapshot.verified',
    tenant: 'alpha',
    subjectId: 'standalone.other',
    summary: 'ignored',
  });
  assert.equal(response.chunks.length, 3);
  response.emitClose();
});
