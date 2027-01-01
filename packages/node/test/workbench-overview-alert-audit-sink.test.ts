import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER,
  parseWorkbenchOverviewAlertAuditSinkInput,
  workbenchOverviewAlertAuditSinkSignature,
  type WorkbenchOverviewAlertAuditEvent,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_FILE,
  WorkbenchOverviewAlertAuditSink,
  parseWorkbenchOverviewAlertAuditSinkOptions,
} from '../src/http/workbench-overview-alert-audit-sink.ts';

function event(sequence: number): WorkbenchOverviewAlertAuditEvent {
  return {
    sequence,
    at: '2027-01-01T00:00:00.000Z',
    action: 'silence.created',
    receiver: null,
    format: null,
    silenceId: 'window',
    actor: 'ops@example.test',
    changedFields: [],
    expiresAt: null,
    receiptStatus: null,
  };
}

interface CapturedCall {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

function capturingFetch(
  respond: (callNumber: number) => Response | Promise<Response> = () =>
    new Response('ok', { status: 200 }),
): { calls: CapturedCall[]; fetch: typeof fetch } {
  const calls: CapturedCall[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: CapturedCall = {
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : '',
    };
    calls.push(call);
    return respond(calls.length);
  };
  return { calls, fetch: fn as typeof fetch };
}

const CONFIG = parseWorkbenchOverviewAlertAuditSinkInput({
  url: 'https://audit.example.test/ingest',
  token: 'sink-token',
  secret: 'sink-secret',
  timeoutMs: 500,
  batchSize: 2,
  intervalMs: 50,
  baseDelayMs: 100,
  maxDelayMs: 400,
  jitterMs: 0,
});

const BARE_CONFIG = parseWorkbenchOverviewAlertAuditSinkInput({
  url: 'https://audit.example.test/ingest',
  timeoutMs: 500,
  batchSize: 2,
  intervalMs: 50,
  baseDelayMs: 10,
  maxDelayMs: 20,
});

test('audit sink persists backlog, blocks retry backoff and resumes after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-sink-store-'));
  const filePath = join(dir, 'sink.json');
  try {
    const failing = capturingFetch(() => new Response('', { status: 500 }));
    const sink = new WorkbenchOverviewAlertAuditSink({
      config: CONFIG,
      filePath,
      now: () => 1000,
      fetch: failing.fetch,
    });
    sink.enqueue(event(1));
    sink.enqueue(event(2));
    await sink.flush();

    assert.equal(failing.calls.length, 1);
    const call = failing.calls[0]!;
    const body = JSON.parse(call.body) as { batchId: string; schema: number; events: unknown[] };
    assert.equal(body.schema, 1);
    assert.equal(body.events.length, 2);
    assert.equal(call.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER], body.batchId);
    assert.equal(call.headers['authorization'], 'Bearer sink-token');
    assert.equal(
      call.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER],
      workbenchOverviewAlertAuditSinkSignature('sink-secret', call.body),
    );
    assert.deepEqual(sink.view(), {
      url: 'https://audit.example.test/ingest',
      authenticated: true,
      signed: true,
      pending: 2,
      deliveredEvents: 0,
      droppedEvents: 0,
      failedAttempts: 1,
      lastDeliveredAt: null,
      lastAttemptAt: new Date(1000).toISOString(),
      lastStatus: 500,
      lastError: 'audit sink responded 500',
    });
    assert.equal(statSync(filePath).mode & 0o777, 0o600);

    let now = 1000;
    const succeeding = capturingFetch((callNumber) =>
      callNumber === 1
        ? new Response(null, { status: 204 })
        : new Response('ok', { status: 200 }),
    );
    const restored = new WorkbenchOverviewAlertAuditSink({
      config: CONFIG,
      filePath,
      now: () => now,
      fetch: succeeding.fetch,
    });
    assert.equal(restored.view().pending, 2);
    assert.equal(restored.view().failedAttempts, 1);
    assert.equal(restored.view().lastStatus, 500);
    assert.equal(restored.view().lastError, 'audit sink responded 500');

    await restored.flush();
    assert.equal(succeeding.calls.length, 0);
    now = 1100;
    await restored.flush();
    assert.equal(succeeding.calls.length, 1);
    const retried = succeeding.calls[0]!;
    assert.equal(retried.body, call.body);
    assert.equal(
      retried.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER],
      call.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER],
    );
    const delivered = restored.view();
    assert.equal(delivered.pending, 0);
    assert.equal(delivered.deliveredEvents, 2);
    assert.equal(delivered.failedAttempts, 1);
    assert.equal(delivered.lastDeliveredAt, new Date(1100).toISOString());
    assert.equal(delivered.lastAttemptAt, new Date(1100).toISOString());
    assert.equal(delivered.lastStatus, 204);
    assert.equal(delivered.lastError, null);

    restored.enqueue(event(3));
    await restored.flush();
    assert.equal(succeeding.calls.length, 2);
    const secondBatch = JSON.parse(succeeding.calls[1]!.body) as { events: Array<{ sequence: number }> };
    assert.deepEqual(secondBatch.events.map((entry) => entry.sequence), [3]);
    assert.equal(restored.view().deliveredEvents, 3);
    assert.equal(restored.view().lastStatus, 200);
    assert.equal(restored.view().pending, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit sink ignores malformed, inconsistent and unreadable documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-sink-corrupt-'));
  const filePath = join(dir, 'sink.json');
  const valid = {
    schema: 1,
    pending: [event(1)],
    deliveredEvents: 2,
    deliveredBatches: 1,
    failedAttempts: 3,
    consecutiveFailures: 1,
    droppedEvents: 4,
    lastDeliveredAt: '2027-01-02T00:00:00.000Z',
    lastAttemptAt: '2027-01-03T00:00:00.000Z',
    lastStatus: 503,
    lastError: 'busy',
    nextAttemptAt: 5000,
  };
  const emptyView = {
    url: 'https://audit.example.test/ingest',
    authenticated: false,
    signed: false,
    pending: 0,
    deliveredEvents: 0,
    droppedEvents: 0,
    failedAttempts: 0,
    lastDeliveredAt: null,
    lastAttemptAt: null,
    lastStatus: null,
    lastError: null,
  };
  const viewOf = (text: string) => {
    writeFileSync(filePath, text);
    return new WorkbenchOverviewAlertAuditSink({ config: BARE_CONFIG, filePath }).view();
  };
  try {
    const restored = viewOf(JSON.stringify(valid));
    assert.deepEqual(restored, {
      ...emptyView,
      pending: 1,
      deliveredEvents: 2,
      droppedEvents: 4,
      failedAttempts: 3,
      lastDeliveredAt: '2027-01-02T00:00:00.000Z',
      lastAttemptAt: '2027-01-03T00:00:00.000Z',
      lastStatus: 503,
      lastError: 'busy',
    });

    assert.equal(
      viewOf(JSON.stringify({ ...valid, pending: [event(1), event(2)], nextAttemptAt: null })).pending,
      2,
    );
    const deepBacklog = Array.from({ length: 250 }, (_, index) => event(index + 1));
    assert.equal(
      viewOf(JSON.stringify({ ...valid, pending: deepBacklog })).pending,
      250,
    );
    const oversizedPending = Array.from(
      { length: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING + 1 },
      (_, index) => event(index + 1),
    );
    const corrupted: unknown[] = [
      null,
      [],
      'text',
      { ...valid, extra: true },
      { ...valid, schema: 2 },
      { ...valid, deliveredEvents: '2' },
      { ...valid, deliveredBatches: -1 },
      { ...valid, failedAttempts: 1.5 },
      { ...valid, consecutiveFailures: '0' },
      { ...valid, droppedEvents: -1 },
      { ...valid, pending: 'not-an-array' },
      { ...valid, pending: [{ ...event(1), action: 'receiver.exploded' }] },
      { ...valid, pending: [event(1), event(1)] },
      { ...valid, pending: oversizedPending },
      { ...valid, lastDeliveredAt: 5 },
      { ...valid, lastAttemptAt: false },
      { ...valid, lastStatus: 99 },
      { ...valid, lastStatus: '200' },
      { ...valid, lastError: 'x'.repeat(201) },
      { ...valid, nextAttemptAt: -1 },
      { ...valid, nextAttemptAt: 1.5 },
      { ...valid, nextAttemptAt: 'later' },
    ];
    for (const document of corrupted) {
      assert.deepEqual(viewOf(JSON.stringify(document)), emptyView);
    }
    assert.deepEqual(viewOf('not-json'), emptyView);
    assert.deepEqual(
      new WorkbenchOverviewAlertAuditSink({ config: BARE_CONFIG, filePath: join(dir, 'missing.json') }).view(),
      emptyView,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit sink bounds the backlog, survives write failures and reports delivery errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-sink-bounds-'));
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'not a directory');
  try {
    const unpersisted = new WorkbenchOverviewAlertAuditSink({
      config: BARE_CONFIG,
      filePath: join(blocker, 'sink.json'),
      now: () => 100,
      fetch: capturingFetch(() => new Response('', { status: 500 })).fetch,
    });
    unpersisted.enqueue(event(1));
    assert.equal(unpersisted.view().pending, 1);

    const failingWithBody = capturingFetch(() => new Response('sink busy', { status: 500 }));
    const withBody = new WorkbenchOverviewAlertAuditSink({
      config: BARE_CONFIG,
      now: () => 100,
      fetch: failingWithBody.fetch,
    });
    withBody.enqueue(event(1));
    await withBody.flush();
    const bodyCall = failingWithBody.calls[0]!;
    assert.equal(bodyCall.headers['authorization'], undefined);
    assert.equal(
      bodyCall.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER],
      undefined,
    );
    assert.equal(withBody.view().lastError, 'audit sink responded 500: sink busy');
    assert.equal(withBody.view().authenticated, false);
    assert.equal(withBody.view().signed, false);

    const rejecting = capturingFetch(() => {
      throw new Error('offline');
    });
    const offline = new WorkbenchOverviewAlertAuditSink({
      config: BARE_CONFIG,
      now: () => 100,
      fetch: rejecting.fetch,
    });
    offline.enqueue(event(1));
    await offline.flush();
    assert.equal(offline.view().lastError, 'offline');
    assert.equal(offline.view().lastStatus, null);

    const emptyError = new WorkbenchOverviewAlertAuditSink({
      config: BARE_CONFIG,
      now: () => 100,
      fetch: capturingFetch(() => {
        throw new Error('');
      }).fetch,
    });
    emptyError.enqueue(event(1));
    await emptyError.flush();
    assert.equal(emptyError.view().lastError, 'audit sink delivery failed');

    const nonError = new WorkbenchOverviewAlertAuditSink({
      config: BARE_CONFIG,
      now: () => 100,
      fetch: capturingFetch(() => {
        throw 'not an error';
      }).fetch,
    });
    nonError.enqueue(event(1));
    await nonError.flush();
    assert.equal(nonError.view().lastError, 'audit sink delivery failed');

    const succeeding = capturingFetch();
    const overflow = new WorkbenchOverviewAlertAuditSink({
      config: BARE_CONFIG,
      now: () => 100,
      fetch: succeeding.fetch,
    });
    for (let sequence = 1; sequence <= MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING + 1; sequence += 1) {
      overflow.enqueue(event(sequence));
    }
    assert.equal(overflow.view().pending, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING);
    assert.equal(overflow.view().droppedEvents, 1);
    await overflow.flush();
    assert.equal(overflow.view().pending, 0);
    assert.equal(overflow.view().deliveredEvents, MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING);
    const firstSent = JSON.parse(succeeding.calls[0]!.body) as { events: Array<{ sequence: number }> };
    assert.equal(firstSent.events[0]!.sequence, 2);
    const lastSent = JSON.parse(
      succeeding.calls[succeeding.calls.length - 1]!.body,
    ) as { events: Array<{ sequence: number }> };
    assert.equal(
      lastSent.events[lastSent.events.length - 1]!.sequence,
      MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_PENDING + 1,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit sink coalesces concurrent flushes and picks up events enqueued mid-delivery', async () => {
  const originalFetch = globalThis.fetch;
  try {
    let releaseFirst: ((response: Response) => void) | null = null;
    let calls = 0;
    const deferredFetch = (async (): Promise<Response> => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const sink = new WorkbenchOverviewAlertAuditSink({
      config: BARE_CONFIG,
      now: () => 5000,
      fetch: deferredFetch,
    });
    sink.enqueue(event(1));
    const first = sink.flush();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = sink.flush();
    releaseFirst!(new Response('ok', { status: 200 }));
    await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.equal(sink.view().deliveredEvents, 1);
    assert.equal(sink.view().pending, 0);

    let releaseSecond: ((response: Response) => void) | null = null;
    let midCalls = 0;
    const midFetch = (async (): Promise<Response> => {
      midCalls += 1;
      if (midCalls === 1) {
        return new Promise<Response>((resolve) => {
          releaseSecond = resolve;
        });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const midSink = new WorkbenchOverviewAlertAuditSink({
      config: BARE_CONFIG,
      now: () => 6000,
      fetch: midFetch,
    });
    midSink.enqueue(event(1));
    const draining = midSink.flush();
    await new Promise((resolve) => setTimeout(resolve, 5));
    midSink.enqueue(event(2));
    releaseSecond!(new Response('ok', { status: 200 }));
    await draining;
    assert.equal(midCalls, 2);
    assert.equal(midSink.view().deliveredEvents, 2);
    assert.equal(midSink.view().pending, 0);

    const inputs: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      inputs.push(String(input));
      return new Response('ok', { status: 200 });
    }) as typeof fetch;
    const defaulted = new WorkbenchOverviewAlertAuditSink({ config: BARE_CONFIG });
    await defaulted.flush();
    defaulted.enqueue(event(5));
    await defaulted.flush();
    assert.deepEqual(inputs, ['https://audit.example.test/ingest']);
    assert.equal(defaulted.view().deliveredEvents, 1);
    assert.match(defaulted.view().lastDeliveredAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

interface SinkPost {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

async function startCollector(failFirst: number): Promise<{
  url: string;
  posts: SinkPost[];
  close: () => Promise<void>;
}> {
  let remaining = failFirst;
  const posts: SinkPost[] = [];
  const collector = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      posts.push({ url: req.url ?? '', headers: req.headers, body });
      if (remaining > 0) {
        remaining -= 1;
        res.statusCode = 500;
        res.end('sink busy');
        return;
      }
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  const address = collector.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return {
    url: `http://127.0.0.1:${address.port}/ingest`,
    posts,
    close: async () => {
      collector.closeAllConnections();
      await new Promise<void>((resolve) => collector.close(() => resolve()));
    },
  };
}

function configFor(dir: string) {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
}

async function waitFor<T>(
  probe: () => Promise<T | null>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for audit sink state');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test('server ships audit events to the sink, retries with a stable batch id and exposes the view', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-sink-http-'));
  const collector = await startCollector(1);
  const server = createNovaServer(configFor(dir), {
    overviewAlertAuditSink: {
      url: collector.url,
      token: 'sink-token',
      secret: 'sink-secret',
      batchSize: 2,
      intervalMs: 20,
      baseDelayMs: 20,
      maxDelayMs: 50,
      timeoutMs: 500,
    },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  try {
    const now = Date.now();
    const created = await fetch(`${base}/workbench/overview/alerts/silences`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-novadb-principal': 'alice@ops',
      },
      body: JSON.stringify({
        id: 'audit-window',
        ruleId: null,
        startsAt: now - 1000,
        endsAt: now + 60_000,
        reason: 'sink test',
      }),
    });
    assert.equal(created.status, 201);
    await created.text();

    const view = await waitFor(async () => {
      const response = await fetch(`${base}/workbench/overview/alerts/audit/sink`);
      assert.equal(response.status, 200);
      const payload = (await response.json()) as {
        results: {
          pending: number;
          deliveredEvents: number;
          failedAttempts: number;
          lastStatus: number | null;
          lastError: string | null;
        } | null;
      };
      if (payload.results === null || payload.results.deliveredEvents !== 1) return null;
      return payload;
    });
    assert.equal(view.results!.pending, 0);
    assert.equal(view.results!.failedAttempts, 1);
    assert.equal(view.results!.lastStatus, 204);
    assert.equal(view.results!.lastError, null);
    const text = JSON.stringify(view);
    assert.equal(text.includes('sink-token'), false);
    assert.equal(text.includes('sink-secret'), false);

    assert.equal(collector.posts.length >= 2, true);
    const first = collector.posts[0]!;
    const retried = collector.posts.find((post) => post !== first)!;
    assert.equal(first.url, '/ingest');
    assert.equal(first.headers['authorization'], 'Bearer sink-token');
    assert.equal(first.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER], retried.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER]);
    assert.equal(first.body, retried.body);
    assert.equal(
      first.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER],
      workbenchOverviewAlertAuditSinkSignature('sink-secret', first.body),
    );
    const batch = JSON.parse(first.body) as {
      schema: number;
      batchId: string;
      events: Array<{ sequence: number; action: string; actor: string }>;
    };
    assert.equal(batch.schema, 1);
    assert.equal(batch.batchId, first.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_BATCH_HEADER]);
    assert.equal(batch.events.length, 1);
    assert.equal(batch.events[0]!.action, 'silence.created');
    assert.equal(batch.events[0]!.actor, 'alice@ops');

    const stored = JSON.parse(
      readFileSync(join(dir, WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_FILE), 'utf8'),
    ) as { deliveredEvents: number; pending: unknown[] };
    assert.equal(stored.deliveredEvents, 1);
    assert.deepEqual(stored.pending, []);
  } finally {
    await server.close();
    await collector.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server resumes a persisted sink backlog, rejects invalid sink options and answers null when unconfigured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-sink-resume-'));
  const collector = await startCollector(0);
  try {
    const seeded = {
      schema: 1,
      pending: [
        {
          sequence: 7,
          at: '2027-01-01T00:00:00.000Z',
          action: 'silence.created',
          receiver: null,
          format: null,
          silenceId: 'seeded',
          actor: 'seed@ops',
          changedFields: [],
          expiresAt: null,
          receiptStatus: null,
        },
      ],
      deliveredEvents: 0,
      deliveredBatches: 0,
      failedAttempts: 0,
      consecutiveFailures: 0,
      droppedEvents: 0,
      lastDeliveredAt: null,
      lastAttemptAt: null,
      lastStatus: null,
      lastError: null,
      nextAttemptAt: null,
    };
    writeFileSync(join(dir, WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_FILE), JSON.stringify(seeded));
    const server = createNovaServer(configFor(dir), {
      overviewAlertAuditSink: {
        url: collector.url,
        intervalMs: 20,
        baseDelayMs: 20,
        maxDelayMs: 50,
        timeoutMs: 500,
      },
    });
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;
    try {
      const view = await waitFor(async () => {
        const response = await fetch(`${base}/workbench/overview/alerts/audit/sink`);
        const payload = (await response.json()) as {
          results: { deliveredEvents: number; pending: number } | null;
        };
        return payload.results !== null && payload.results.deliveredEvents === 1
          ? payload.results
          : null;
      });
      assert.equal(view.pending, 0);
      const batch = JSON.parse(collector.posts[0]!.body) as {
        events: Array<{ sequence: number; silenceId: string }>;
      };
      assert.equal(batch.events[0]!.sequence, 7);
      assert.equal(batch.events[0]!.silenceId, 'seeded');
      assert.equal(collector.posts[0]!.headers['authorization'], undefined);
      assert.equal(
        collector.posts[0]!.headers[WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_SIGNATURE_HEADER],
        undefined,
      );
    } finally {
      await server.close();
    }

    assert.throws(
      () =>
        createNovaServer(configFor(dir), {
          overviewAlertAuditSink: { url: 'ftp://audit.example.test/ingest' },
        }),
      ConfigError,
    );
    assert.throws(
      () => parseWorkbenchOverviewAlertAuditSinkOptions({ url: 'ftp://audit.example.test' }),
      (error: unknown) => error instanceof ConfigError && error.path === 'overviewAlertAuditSink',
    );

    const plain = createNovaServer(configFor(dir));
    const plainAddress = await plain.listen();
    const plainBase = `http://${plainAddress.host}:${plainAddress.port}`;
    try {
      const response = await fetch(`${plainBase}/workbench/overview/alerts/audit/sink`);
      assert.equal(response.status, 200);
      const payload = (await response.json()) as { results: unknown };
      assert.equal(payload.results, null);
    } finally {
      await plain.close();
    }
  } finally {
    await collector.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
