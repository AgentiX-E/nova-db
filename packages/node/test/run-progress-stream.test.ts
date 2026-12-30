import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  RUN_PROGRESS_STREAM_QUEUE_LIMIT,
  formatRunProgressEventFrame,
  formatRunProgressStreamId,
  parseRunProgressStreamId,
  parseRunProgressStreamRequest,
  pipeRunProgressStream,
  type RunProgressStreamRequest,
  type RunProgressStreamResponse,
} from '../src/http/run-progress-stream.ts';
import {
  RunProgressJournal,
  type RunProgressEvent,
  type RunProgressEventListener,
} from '../src/http/run-progress.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function streamRequest(
  overrides: Partial<RunProgressStreamRequest> = {},
): RunProgressStreamRequest {
  return Object.freeze({
    afterSeq: 0,
    runId: null,
    follow: true,
    maxEvents: 100,
    heartbeatMs: 15_000,
    timeoutMs: 0,
    lastEventId: null,
    ...overrides,
  });
}

interface FakeStreamResponse extends RunProgressStreamResponse {
  readonly status: number | null;
  readonly headers: Readonly<Record<string, string>> | null;
  readonly chunks: string[];
  readonly flushed: boolean;
  readonly ended: boolean;
  readonly closeListeners: number;
  emitClose(): void;
  emitDrain(): boolean;
}

function fakeResponse(writeResults: boolean[] = []): FakeStreamResponse {
  let status: number | null = null;
  let headers: Readonly<Record<string, string>> | null = null;
  let flushed = false;
  let ended = false;
  const chunks: string[] = [];
  const closeListeners: Array<() => void> = [];
  const drainListeners: Array<() => void> = [];
  const pending = writeResults.slice();
  return {
    get status() {
      return status;
    },
    get headers() {
      return headers;
    },
    get chunks() {
      return chunks;
    },
    get flushed() {
      return flushed;
    },
    get ended() {
      return ended;
    },
    get closeListeners() {
      return closeListeners.length;
    },
    writeHead(nextStatus: number, nextHeaders: Readonly<Record<string, string>>) {
      status = nextStatus;
      headers = nextHeaders;
    },
    flushHeaders() {
      flushed = true;
    },
    write(chunk: string): boolean {
      chunks.push(chunk);
      return pending.length === 0 ? true : pending.shift()!;
    },
    end() {
      ended = true;
    },
    on(event: 'close', listener: () => void) {
      assert.equal(event, 'close');
      closeListeners.push(listener);
    },
    once(event: 'drain', listener: () => void) {
      assert.equal(event, 'drain');
      drainListeners.push(listener);
    },
    emitClose() {
      for (const listener of closeListeners.splice(0)) listener();
    },
    emitDrain(): boolean {
      const listener = drainListeners.shift();
      if (listener === undefined) return false;
      listener();
      return true;
    },
  };
}

function makeEvent(
  seq: number,
  runId: string,
  type: 'run.started' | 'step.updated' | 'run.completed' = 'run.started',
): RunProgressEvent {
  return Object.freeze({
    seq,
    runId,
    type,
    step: type === 'step.updated' ? 'a' : null,
    stepStatus: type === 'step.updated' ? 'running' : null,
    runStatus: type === 'run.started' ? 'running' : type === 'run.completed' ? 'succeeded' : null,
    reason: null,
    detail: null,
    at: '2026-12-30T00:00:00.000Z',
  });
}

function stubSource(events: readonly RunProgressEvent[]): {
  readonly source: {
    events(afterSeq?: number, runId?: string | null): readonly RunProgressEvent[];
    subscribe(listener: RunProgressEventListener): () => void;
  };
  readonly delivered: () => number;
  readonly active: () => boolean;
  emit(events: readonly RunProgressEvent[]): void;
} {
  let listener: RunProgressEventListener | null = null;
  let subscriptions = 0;
  let unsubscribed = 0;
  return {
    source: {
      events(afterSeq = 0, runId = null) {
        return events.filter(
          (event) => event.seq > afterSeq && (runId === null || event.runId === runId),
        );
      },
      subscribe(next: RunProgressEventListener) {
        subscriptions += 1;
        listener = next;
        return () => {
          unsubscribed += 1;
          listener = null;
        };
      },
    },
    delivered: () => subscriptions,
    active: () => listener !== null && unsubscribed < subscriptions,
    emit(next: readonly RunProgressEvent[]) {
      const current = listener;
      if (current !== null) current(next);
    },
  };
}

test('run progress stream parsers validate cursors, filters and bounds', () => {
  assert.equal(formatRunProgressStreamId(42), 'run-42');
  assert.equal(parseRunProgressStreamId('run-42'), 42);
  assert.equal(parseRunProgressStreamId('run-0'), 0);
  assert.equal(parseRunProgressStreamId('storage-4'), null);
  assert.equal(parseRunProgressStreamId('run-x'), null);
  assert.equal(parseRunProgressStreamId('run-99999999999999999999'), null);

  const defaults = parseRunProgressStreamRequest(
    new URL('http://localhost/snapshots/runs/progress/stream'),
  );
  assert.deepEqual(defaults, {
    afterSeq: 0,
    runId: null,
    follow: true,
    maxEvents: 1_000,
    heartbeatMs: 15_000,
    timeoutMs: 0,
    lastEventId: null,
  });
  assert.equal(Object.isFrozen(defaults), true);

  const explicit = parseRunProgressStreamRequest(
    new URL(
      'http://localhost/snapshots/runs/progress/stream?afterSeq=3&runId=build-1&follow=true&maxEvents=5&heartbeatMs=250&timeoutMs=1000',
    ),
  );
  assert.deepEqual(explicit, {
    afterSeq: 3,
    runId: 'build-1',
    follow: true,
    maxEvents: 5,
    heartbeatMs: 250,
    timeoutMs: 1_000,
    lastEventId: null,
  });

  const stopped = parseRunProgressStreamRequest(
    new URL('http://localhost/snapshots/runs/progress/stream?follow=false'),
  );
  assert.equal(stopped.follow, false);

  const resumed = parseRunProgressStreamRequest(
    new URL('http://localhost/snapshots/runs/progress/stream?afterSeq=1'),
    'run-9',
  );
  assert.equal(resumed.afterSeq, 9);
  assert.equal(resumed.lastEventId, 'run-9');

  for (const [query, pattern, lastEventId] of [
    ['?afterSeq=-1', /afterSeq must be an integer/, undefined],
    ['?afterSeq=1.5', /afterSeq must be an integer/, undefined],
    ['?afterSeq=9007199254740993', /afterSeq must be an integer/, undefined],
    ['?runId=bad%20id', /runId must be a run identifier/, undefined],
    ['?follow=yes', /follow must be "true" or "false"/, undefined],
    ['?maxEvents=0', /maxEvents must be an integer/, undefined],
    ['?maxEvents=10001', /maxEvents must be an integer/, undefined],
    ['?heartbeatMs=99', /heartbeatMs must be an integer/, undefined],
    ['?heartbeatMs=600001', /heartbeatMs must be an integer/, undefined],
    ['?timeoutMs=86400001', /timeoutMs must be an integer/, undefined],
    ['?timeoutMs=abc', /timeoutMs must be an integer/, undefined],
    ['', /Last-Event-ID .* is not a run progress event id/, 'storage-4'],
    ['', /Last-Event-ID .* is not a run progress event id/, 'run-'],
  ] as const) {
    assert.throws(
      () =>
        parseRunProgressStreamRequest(
          new URL(`http://localhost/snapshots/runs/progress/stream${query}`),
          lastEventId,
        ),
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VALIDATION_FAILED');
        assert.match(error.message, pattern);
        return true;
      },
    );
  }
});

test('pipeRunProgressStream replays durable events and follows live mutations', async () => {
  const journal = new RunProgressJournal({ now: () => BASE_MS });
  journal.begin({ runId: 'r1', steps: ['a', 'b'] });
  const response = fakeResponse();
  pipeRunProgressStream(
    journal,
    streamRequest({ heartbeatMs: 100, timeoutMs: 400 }),
    response,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-nova-run-progress-stream': 'sse',
    'x-accel-buffering': 'no',
  });
  assert.equal(response.flushed, true);
  assert.equal(response.chunks.length, 1);
  assert.equal(
    response.chunks[0],
    `id: run-1\nevent: run.started\ndata: ${JSON.stringify(journal.events(0)[0])}\n\n`,
  );

  journal.updateStep('r1', { step: 'a', status: 'succeeded', reason: null, detail: 'ok' }, BASE_MS + 1);
  assert.equal(response.chunks.length, 2);
  assert.match(response.chunks[1]!, /^id: run-2\nevent: step\.updated\ndata: /);
  const replayUpdate = journal.updateStep(
    'r1',
    { step: 'a', status: 'succeeded', reason: null, detail: 'ok' },
    BASE_MS + 2,
  );
  assert.equal(replayUpdate.events.length, 2);
  assert.equal(response.chunks.length, 2);

  journal.complete('r1', { status: 'succeeded', reason: null, detail: null }, BASE_MS + 3);
  assert.equal(response.chunks.length, 4);
  assert.match(response.chunks[2]!, /^id: run-3\nevent: step\.updated\ndata: /);
  assert.match(response.chunks[3]!, /^id: run-4\nevent: run\.completed\ndata: /);

  await delay(150);
  assert.ok(response.chunks.includes(': keep-alive\n\n'));
  assert.equal(response.ended, false);
  await delay(320);
  assert.equal(response.ended, true);
  const closedCount = response.chunks.length;
  journal.begin({ runId: 'r2', steps: ['a'] });
  assert.equal(response.chunks.length, closedCount);
});

test('pipeRunProgressStream honours follow, filters, budgets and disconnects', () => {
  const events = [
    makeEvent(1, 'r1'),
    makeEvent(1, 'r1'),
    makeEvent(2, 'other', 'step.updated'),
    makeEvent(3, 'r1', 'step.updated'),
  ];
  const replayOnly = stubSource(events);
  const response = fakeResponse();
  pipeRunProgressStream(replayOnly.source, streamRequest({ follow: false }), response);
  assert.equal(response.chunks.length, 3);
  assert.match(response.chunks[0]!, /^id: run-1\n/);
  assert.match(response.chunks[1]!, /^id: run-2\n/);
  assert.match(response.chunks[2]!, /^id: run-3\n/);
  assert.equal(response.ended, true);
  assert.equal(replayOnly.delivered(), 0);

  const filtered = stubSource(events);
  const filteredResponse = fakeResponse();
  pipeRunProgressStream(
    filtered.source,
    streamRequest({ follow: false, runId: 'r1', afterSeq: 1 }),
    filteredResponse,
  );
  assert.equal(filteredResponse.chunks.length, 1);
  assert.match(filteredResponse.chunks[0]!, /^id: run-3\n/);

  const budget = stubSource(events);
  const budgetResponse = fakeResponse();
  pipeRunProgressStream(budget.source, streamRequest({ follow: false, maxEvents: 1 }), budgetResponse);
  assert.equal(budgetResponse.chunks.length, 1);
  assert.equal(budgetResponse.ended, true);

  const live = stubSource([makeEvent(1, 'r1')]);
  const liveResponse = fakeResponse();
  pipeRunProgressStream(live.source, streamRequest({ maxEvents: 2 }), liveResponse);
  assert.equal(liveResponse.chunks.length, 1);
  live.emit([makeEvent(3, 'r1', 'step.updated'), makeEvent(4, 'r1', 'run.completed')]);
  assert.equal(liveResponse.chunks.length, 2);
  assert.equal(liveResponse.ended, true);
  assert.equal(live.active(), false);
  live.emit([makeEvent(5, 'r1')]);
  assert.equal(liveResponse.chunks.length, 2);

  const liveFiltered = stubSource([makeEvent(1, 'r1')]);
  const liveFilteredResponse = fakeResponse();
  pipeRunProgressStream(
    liveFiltered.source,
    streamRequest({ runId: 'r1' }),
    liveFilteredResponse,
  );
  liveFiltered.emit([makeEvent(2, 'other', 'step.updated'), makeEvent(3, 'r1', 'step.updated')]);
  assert.equal(liveFilteredResponse.chunks.length, 2);
  assert.match(liveFilteredResponse.chunks[1]!, /^id: run-3\n/);
  liveFilteredResponse.emitClose();

  const disconnecting = stubSource([makeEvent(1, 'r1')]);
  const disconnectResponse = fakeResponse();
  pipeRunProgressStream(
    disconnecting.source,
    streamRequest({ heartbeatMs: 100, timeoutMs: 0 }),
    disconnectResponse,
  );
  assert.equal(disconnectResponse.closeListeners, 1);
  disconnectResponse.emitClose();
  assert.equal(disconnectResponse.ended, false);
  assert.equal(disconnecting.active(), false);
  disconnecting.emit([makeEvent(2, 'r1', 'step.updated')]);
  assert.equal(disconnectResponse.chunks.length, 1);
});

test('pipeRunProgressStream queues backpressured frames and closes on overflow', () => {
  const first = makeEvent(1, 'r1');
  const queued = stubSource([first]);
  const backpressured = fakeResponse([false, false, true]);
  pipeRunProgressStream(queued.source, streamRequest(), backpressured);
  assert.equal(backpressured.chunks.length, 1);
  queued.emit([makeEvent(2, 'r1', 'step.updated'), makeEvent(3, 'r1', 'run.completed')]);
  assert.equal(backpressured.chunks.length, 1);
  assert.equal(backpressured.emitDrain(), true);
  assert.equal(backpressured.chunks.length, 2);
  assert.equal(backpressured.emitDrain(), true);
  assert.equal(backpressured.chunks.length, 3);
  assert.equal(backpressured.emitDrain(), false);
  assert.equal(backpressured.ended, false);
  backpressured.emitClose();
  assert.equal(backpressured.ended, false);
  queued.emit([makeEvent(4, 'r1')]);
  assert.equal(backpressured.chunks.length, 3);

  const overflow = stubSource([first]);
  const overflowing = fakeResponse([false]);
  pipeRunProgressStream(overflow.source, streamRequest({ maxEvents: 1_000 }), overflowing);
  const burst: RunProgressEvent[] = [];
  for (let seq = 2; seq <= RUN_PROGRESS_STREAM_QUEUE_LIMIT + 3; seq += 1) {
    burst.push(makeEvent(seq, 'r1', 'step.updated'));
  }
  overflow.emit(burst);
  assert.equal(overflowing.ended, true);
  assert.equal(overflowing.chunks.length, 1);
  assert.equal(overflow.active(), false);
  overflowing.emitClose();
  assert.equal(overflowing.ended, true);
  overflow.emit([makeEvent(500, 'r1')]);
  assert.equal(overflowing.chunks.length, 1);
});

test('run progress stream formats frames with stable identifiers', () => {
  const event = makeEvent(7, 'r1', 'step.updated');
  assert.equal(
    formatRunProgressEventFrame(event),
    `id: run-7\nevent: step.updated\ndata: ${JSON.stringify(event)}\n\n`,
  );
});

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

async function startNode(dataDir: string, configured: boolean): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    snapshotSchedules: { now: () => BASE_MS, autoTickMs: null },
    ...(configured ? { runProgress: {} } : {}),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

async function postJson(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('run progress stream HTTP route replays, follows live events and resumes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-run-progress-stream-'));
  const unconfigured = await startNode(root, false);
  try {
    const missing = await fetch(`${unconfigured.base}/snapshots/runs/progress/stream`);
    assert.equal(missing.status, 404);
    const problem = (await missing.json()) as Record<string, unknown>;
    assert.equal(problem['code'], 'E_NOT_FOUND');
    assert.ok(JSON.stringify(problem).includes('run progress is not configured'));
  } finally {
    await unconfigured.close();
  }

  const node = await startNode(root, true);
  try {
    const badCursor = await fetch(`${node.base}/snapshots/runs/progress/stream?afterSeq=bad`);
    assert.equal(badCursor.status, 400);
    assert.equal(((await badCursor.json()) as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');
    const badResume = await fetch(`${node.base}/snapshots/runs/progress/stream`, {
      headers: { 'last-event-id': 'storage-1' },
    });
    assert.equal(badResume.status, 400);

    const begun = await postJson(node.base, '/snapshots/runs/progress', {
      runId: 'r1',
      steps: ['a', 'b'],
    });
    assert.equal(begun.status, 201);

    const controller = new AbortController();
    const stream = await fetch(
      `${node.base}/snapshots/runs/progress/stream?heartbeatMs=100&timeoutMs=2000`,
      { signal: controller.signal },
    );
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(stream.headers.get('x-nova-run-progress-stream'), 'sse');
    assert.equal(stream.headers.get('cache-control'), 'no-store');
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (needle: string): Promise<void> => {
      while (!text.includes(needle)) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        text += decoder.decode(chunk.value, { stream: true });
      }
    };
    await readUntil('event: run.started');
    assert.match(text, /id: run-1\nevent: run\.started\ndata: /);

    const step = await postJson(node.base, '/snapshots/runs/progress/r1/steps', {
      step: 'a',
      status: 'succeeded',
    });
    assert.equal(step.status, 200);
    await readUntil('event: step.updated');
    assert.match(text, /id: run-2\nevent: step\.updated\ndata: /);
    assert.ok(text.includes('"runId":"r1"'));
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const completed = await postJson(node.base, '/snapshots/runs/progress/r1/complete', {
      status: 'succeeded',
    });
    assert.equal(completed.status, 200);
    const resumed = await fetch(
      `${node.base}/snapshots/runs/progress/stream?follow=false&afterSeq=0`,
      { headers: { 'last-event-id': 'run-2' } },
    );
    assert.equal(resumed.status, 200);
    const replayText = await resumed.text();
    assert.match(replayText, /id: run-3\nevent: step\.updated\ndata: /);
    assert.match(replayText, /id: run-4\nevent: run\.completed\ndata: /);
    assert.equal(replayText.includes('id: run-2\n'), false);
    assert.equal(replayText.includes('id: run-1\n'), false);

    const filtered = await fetch(
      `${node.base}/snapshots/runs/progress/stream?follow=false&runId=other`,
    );
    assert.equal(filtered.status, 200);
    assert.equal(await filtered.text(), '');
  } finally {
    await node.close();
    rmSync(root, { recursive: true, force: true });
  }
});
