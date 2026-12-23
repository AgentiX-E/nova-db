import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgUiEvent } from '@agentix-e/novadb-specs';
import { NovaError } from '../src/errors.ts';
import { Engine, type EngineLimits } from '../src/store/engine.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  WorkbenchService,
  parseSseFrames,
  type StreamSink,
} from '@agentix-e/novadb-extension-workbench';

const LIMITS: EngineLimits = {
  maxItemBytes: 262_144,
  maxBatchItems: 1000,
  defaultPageSize: 100,
  maxPageSize: 1000,
};

function makeDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function openEngine(dir: string): Engine {
  return Engine.open({ dataDir: dir, fsync: false, limits: LIMITS });
}

function captureError(fn: () => unknown): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    return error;
  }
  throw new Error('expected function to throw');
}

function assertCode(fn: () => unknown, code: string, status?: number): NovaError {
  const error = captureError(fn);
  assert.equal(error.code, code);
  if (status !== undefined) assert.equal(error.status, status);
  return error;
}

interface TestSink {
  readonly sink: StreamSink;
  text(): string;
  events(): readonly AgUiEvent[];
  writes(): number;
  ended(): boolean;
  fireClose(): void;
}

function makeSink(): TestSink {
  const chunks: string[] = [];
  let ended = false;
  let closeListener: (() => void) | undefined;
  return {
    sink: {
      write(chunk) {
        chunks.push(chunk);
      },
      end() {
        ended = true;
      },
      onClose(listener) {
        closeListener = listener;
      },
    },
    text: () => chunks.join(''),
    events: () => parseSseFrames(chunks.join('')),
    writes: () => chunks.length,
    ended: () => ended,
    fireClose: () => {
      closeListener?.();
    },
  };
}

function customValue(event: AgUiEvent | undefined): Record<string, unknown> {
  assert.ok(event !== undefined);
  assert.equal(event.type, 'CUSTOM');
  const value = (event as unknown as { readonly value: unknown }).value;
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test('workbench follow streams initial snapshot and tenant link changes with bounded lifecycle', async () => {
  const dir = makeDir('novadb-wb-follow-');
  const engine = openEngine(dir);
  try {
    engine.createTable({ tableName: 'sales', key: { partitionKey: 'region' } });
    engine.putItem('sales', { partitionKey: 'East' }, { region: 'East', revenue: 120 });
    const service = new WorkbenchService(engine, {
      linkChannels: [{ channel: 'selection.class', type: 'id' }],
      auditEnabled: true,
    });
    const query = { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' };
    const compiled = service.compileChart('default', { question: 'Revenue by region', query });
    const viewId = compiled.view.viewId;
    const secondView = service.compileChart('default', {
      question: 'Revenue by region',
      query,
      title: 'Second',
    }).view.viewId;

    assertCode(
      () => service.follow('default', 'missing', [], { maxEvents: 1, timeoutMs: 1000 }, makeSink().sink),
      'E_VIEW_NOT_FOUND',
      404,
    );
    assertCode(
      () =>
        service.follow(
          'default',
          viewId,
          [],
          { requirements: { accept: ['websocket'] }, maxEvents: 1, timeoutMs: 1000 },
          makeSink().sink,
        ),
      'E_TRANSPORT_NOT_ACCEPTABLE',
      409,
    );
    assertCode(
      () =>
        service.follow(
          'default',
          viewId,
          [],
          { lastEventId: 'abc', maxEvents: 1, timeoutMs: 1000 },
          makeSink().sink,
        ),
      'E_RESUME_UNAVAILABLE',
      409,
    );

    const first = makeSink();
    const handle = service.follow(
      'default',
      viewId,
      ['analyst'],
      { maxEvents: 2, timeoutMs: 5000 },
      first.sink,
    );
    let events = first.events();
    assert.equal(events.length, 7);
    assert.equal(events[0]?.type, 'RUN_STARTED');
    assert.equal(events[6]?.type, 'STEP_FINISHED');
    assert.equal(first.ended(), false);
    assert.equal(first.text().includes('RUN_FINISHED'), false);

    const audited = service.audit('default');
    assert.equal(audited.length, 1);
    assert.equal(audited.entries[0]?.op, 'view.subscribe');
    assert.deepEqual(audited.entries[0]?.roles, ['analyst']);
    assert.deepEqual(audited.verification, { ok: true });
    const replayed = service.replay('default');
    assert.equal(replayed.ok, true);
    assert.equal(replayed.applied, 1);

    service.linkPublish('other', { channel: 'selection.class', value: 'ghost', viewId });
    assert.equal(first.events().length, 7);

    service.linkPublish('default', { channel: 'selection.class', value: 'cust-1', viewId });
    events = first.events();
    assert.equal(events.length, 8);
    assert.equal(events[7]?.seq, 8);
    assert.deepEqual(customValue(events[7]), {
      kind: 'publish',
      channel: 'selection.class',
      value: 'cust-1',
      linkSeq: 1,
      delivered: [],
      skipped: [],
      errors: [],
    });
    assert.equal(first.ended(), false);

    service.linkPublish('default', { channel: 'selection.class', value: 'cust-2', viewId });
    events = first.events();
    assert.equal(events.length, 10);
    assert.equal(events[8]?.seq, 9);
    assert.equal(events[8]?.type, 'CUSTOM');
    assert.equal(events[9]?.type, 'RUN_FINISHED');
    assert.equal(events[9]?.seq, 10);
    assert.equal(first.ended(), true);

    const writesAfterClose = first.writes();
    service.linkPublish('default', { channel: 'selection.class', value: 'cust-3', viewId });
    assert.equal(first.writes(), writesAfterClose);
    const closedText = first.text();
    handle.close();
    assert.equal(first.text(), closedText);
    assert.equal(first.ended(), true);

    const rebasing = makeSink();
    service.follow('default', viewId, [], { maxEvents: 1, timeoutMs: 5000 }, rebasing.sink);
    service.linkRebase('default', { epoch: 1 });
    events = rebasing.events();
    assert.equal(events.length, 9);
    assert.equal(events[8]?.type, 'RUN_FINISHED');
    assert.deepEqual(customValue(events[7]), {
      kind: 'rebase',
      from: 0,
      epoch: 1,
      cleared: ['selection.class'],
      linkSeq: 3,
    });
    assert.equal(rebasing.ended(), true);

    const timing = makeSink();
    service.follow('default', viewId, [], { maxEvents: 5, timeoutMs: 20 }, timing.sink);
    assert.equal(timing.ended(), false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    events = timing.events();
    assert.equal(events.length, 8);
    assert.equal(events[7]?.type, 'RUN_FINISHED');
    assert.equal(timing.ended(), true);

    const manual = makeSink();
    const manualHandle = service.follow(
      'default',
      viewId,
      [],
      { maxEvents: 3, timeoutMs: 5000 },
      manual.sink,
    );
    manualHandle.close();
    events = manual.events();
    assert.equal(events.length, 8);
    assert.equal(events[7]?.type, 'RUN_FINISHED');
    assert.equal(manual.ended(), true);
    manualHandle.close();
    assert.equal(manual.events().length, 8);

    const disconnected = makeSink();
    service.follow('default', viewId, [], { maxEvents: 3, timeoutMs: 5000 }, disconnected.sink);
    const disconnectedWrites = disconnected.writes();
    disconnected.fireClose();
    assert.equal(disconnected.ended(), true);
    assert.equal(disconnected.writes(), disconnectedWrites);
    service.linkPublish('default', { channel: 'selection.class', value: 'after-close', viewId });
    assert.equal(disconnected.writes(), disconnectedWrites);

    const resumed = makeSink();
    const resumedHandle = service.follow(
      'default',
      viewId,
      [],
      { lastEventId: '3', maxEvents: 2, timeoutMs: 5000 },
      resumed.sink,
    );
    assert.deepEqual(
      resumed.events().map((event) => event.seq),
      [4, 5, 6, 7],
    );
    resumedHandle.close();
    assert.equal(resumed.events().at(-1)?.type, 'RUN_FINISHED');

    const onDeletedView = makeSink();
    service.follow('default', viewId, [], { maxEvents: 5, timeoutMs: 5000 }, onDeletedView.sink);
    const onOtherView = makeSink();
    service.follow('default', secondView, [], { maxEvents: 5, timeoutMs: 5000 }, onOtherView.sink);
    service.deleteView('default', secondView);
    assert.equal(onOtherView.ended(), true);
    assert.equal(onOtherView.events().at(-1)?.type, 'RUN_FINISHED');
    assert.equal(onDeletedView.ended(), false);
    service.deleteView('default', viewId);
    assert.equal(onDeletedView.ended(), true);
    assert.equal(onDeletedView.events().at(-1)?.type, 'RUN_FINISHED');
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const SESSION_WORKBENCH = {
  link: {
    maxHops: 2,
    channels: [
      { channel: 'selection.class', type: 'id' },
      { channel: 'filter.region', type: 'filter' },
    ],
  },
  transports: { offered: ['sse', 'long-poll', 'websocket'], accept: [], require: [], mode: 'strict' },
  audit: { enabled: true },
};

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
  text: string;
}

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-follow-http-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: SESSION_WORKBENCH,
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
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
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0 && (response.headers.get('content-type') ?? '').includes('json')) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, json, text };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertEnvelope(result: HttpResult): Record<string, unknown> {
  const body = asRecord(result.json);
  assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return body;
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  return body;
}

async function compileBoard(base: string): Promise<{ viewId: string }> {
  const created = await call(base, 'POST', '/tables', {
    tableName: 'sales',
    key: { partitionKey: 'region' },
  });
  assert.equal(created.status, 202);
  for (const [region, revenue] of [
    ['East', 120],
    ['West', 80],
  ] as const) {
    const put = await call(base, 'PUT', `/tables/sales/items/${region}`, { region, revenue });
    assert.equal(put.status, 200);
  }
  const compiled = await call(base, 'POST', '/workbench/charts/compile', {
    question: 'Revenue by region',
    query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
  });
  assert.equal(compiled.status, 200);
  const results = asRecord(assertEnvelope(compiled).results);
  const view = asRecord(results.view);
  return { viewId: String(view.viewId) };
}

test('workbench HTTP follow delivers live link events over SSE and closes on limits or abort', async () => {
  const ts = await start();
  try {
    const { viewId } = await compileBoard(ts.base);

    const response = await fetch(
      `${ts.base}/workbench/stream?viewId=${encodeURIComponent(viewId)}&follow=true&maxEvents=2&timeoutMs=5000`,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-workbench-transport'), 'sse');
    assert.ok(response.body !== null);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const events: AgUiEvent[] = [];
    let remainder = '';
    let streamDone = false;
    let waiter: (() => void) | undefined;
    const notify = (): void => {
      const pending = waiter;
      waiter = undefined;
      pending?.();
    };
    const pump = (async (): Promise<void> => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          streamDone = true;
          notify();
          return;
        }
        remainder += decoder.decode(chunk.value, { stream: true });
        for (;;) {
          const boundary = remainder.indexOf('\n\n');
          if (boundary === -1) break;
          const frame = remainder.slice(0, boundary + 2);
          remainder = remainder.slice(boundary + 2);
          events.push(...parseSseFrames(frame));
        }
        notify();
      }
    })();
    const waitUntil = (predicate: () => boolean): Promise<void> =>
      new Promise((resolve) => {
        if (predicate()) {
          resolve();
          return;
        }
        const check = (): void => {
          if (predicate()) resolve();
          else waiter = check;
        };
        waiter = check;
      });

    await waitUntil(() => events.length === 7);
    assert.equal(events[0]?.type, 'RUN_STARTED');
    assert.equal(events[6]?.type, 'STEP_FINISHED');
    assert.equal(streamDone, false);

    const published = await call(ts.base, 'POST', '/workbench/link', {
      channel: 'selection.class',
      value: 'cust-1',
      viewId,
    });
    assert.equal(published.status, 200);
    await waitUntil(() => events.length === 8);
    assert.deepEqual(customValue(events[7]), {
      kind: 'publish',
      channel: 'selection.class',
      value: 'cust-1',
      linkSeq: 1,
      delivered: [],
      skipped: [],
      errors: [],
    });
    assert.equal(streamDone, false);

    const rebased = await call(ts.base, 'POST', '/workbench/link/rebase', { epoch: 1 });
    assert.equal(rebased.status, 200);
    await waitUntil(() => streamDone);
    await pump;
    assert.equal(events.length, 10);
    assert.deepEqual(customValue(events[8]), {
      kind: 'rebase',
      from: 0,
      epoch: 1,
      cleared: ['selection.class'],
      linkSeq: 1,
    });
    assert.equal(events[9]?.type, 'RUN_FINISHED');
    assert.deepEqual(
      events.map((event) => event.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );

    const audit = await call(ts.base, 'GET', '/workbench/audit');
    const auditResults = asRecord(assertEnvelope(audit).results);
    assert.equal(auditResults.length, 1);
    const entry = asRecord((auditResults.entries as Record<string, unknown>[])[0]);
    assert.equal(entry.op, 'view.subscribe');
    assert.deepEqual(entry.roles, []);
    const replay = await call(ts.base, 'POST', '/workbench/replay');
    assert.equal(replay.status, 200);
    const replayResults = asRecord(assertEnvelope(replay).results);
    assert.equal(replayResults.ok, true);
    assert.equal(replayResults.applied, 1);

    const timed = await call(
      ts.base,
      'GET',
      `/workbench/stream?viewId=${encodeURIComponent(viewId)}&follow=true&accept=sse&require=transport.resume&prefer=render.a11y&mode=strict&timeoutMs=20`,
      undefined,
      { 'last-event-id': '3' },
    );
    assert.equal(timed.status, 200);
    const timedEvents = parseSseFrames(timed.text);
    assert.deepEqual(
      timedEvents.map((event) => event.seq),
      [4, 5, 6, 7, 8],
    );
    assert.equal(timedEvents.at(-1)?.type, 'RUN_FINISHED');

    const abortedResponse = await fetch(
      `${ts.base}/workbench/stream?viewId=${encodeURIComponent(viewId)}&follow=true&maxEvents=4`,
    );
    assert.equal(abortedResponse.status, 200);
    assert.ok(abortedResponse.body !== null);
    const abortReader = abortedResponse.body.getReader();
    let abortText = '';
    while (!abortText.includes('event: STEP_FINISHED')) {
      const chunk = await abortReader.read();
      if (chunk.done) break;
      abortText += new TextDecoder().decode(chunk.value, { stream: true });
    }
    await abortReader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterAbort = await call(ts.base, 'GET', '/workbench/audit');
    assert.equal(afterAbort.status, 200);
    const afterAbortResults = asRecord(assertEnvelope(afterAbort).results);
    assert.equal(afterAbortResults.length, 3);

    for (const query of [
      'follow=maybe',
      'follow=false&maxEvents=2',
      'follow=false&timeoutMs=10',
      'follow=true&maxEvents=0',
      'follow=true&maxEvents=101',
      'follow=true&maxEvents=abc',
      'follow=true&timeoutMs=0',
      'follow=true&timeoutMs=120001',
    ]) {
      assertProblem(
        await call(ts.base, 'GET', `/workbench/stream?viewId=${encodeURIComponent(viewId)}&${query}`),
        422,
        'E_VIEW_BAD_INPUT',
      );
    }
    assertProblem(
      await call(ts.base, 'GET', '/workbench/stream?viewId=missing&follow=true'),
      404,
      'E_VIEW_NOT_FOUND',
    );
    assertProblem(
      await call(
        ts.base,
        'GET',
        `/workbench/stream?viewId=${encodeURIComponent(viewId)}&follow=true&transport=websocket`,
      ),
      409,
      'E_TRANSPORT_NOT_ACCEPTABLE',
    );
    assertProblem(
      await call(
        ts.base,
        'GET',
        `/workbench/stream?viewId=${encodeURIComponent(viewId)}&follow=true&accept=websocket&require=transport.resume`,
      ),
      409,
      'E_TRANSPORT_CAPABILITY_UNSATISFIED',
    );
    assertProblem(
      await call(
        ts.base,
        'GET',
        `/workbench/stream?viewId=${encodeURIComponent(viewId)}&follow=true`,
        undefined,
        { 'last-event-id': 'abc' },
      ),
      409,
      'E_RESUME_UNAVAILABLE',
    );
  } finally {
    await ts.close();
  }
});
