import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  WorkbenchOverviewAlertOutbox,
  parseWorkbenchOverviewAlertNotifyOptions,
} from '../src/http/workbench-overview-alert-outbox.ts';
import {
  WorkbenchOverviewAlertScheduler,
  parseWorkbenchOverviewAlertDeliveryIntervalMs,
} from '../src/http/workbench-overview-alert-scheduler.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  label: string,
  probe: () => Promise<T | null>,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(10);
  }
  throw new Error(
    `timed out waiting for ${label}${lastError === null ? '' : `: ${String(lastError)}`}`,
  );
}

const NOTIFICATION = {
  event: 'firing' as const,
  ruleId: 'errors',
  metric: 'queries.errors' as const,
  comparator: 'gt' as const,
  threshold: 5,
  severity: 'warning' as const,
  value: 6,
  at: 100,
  firing: true,
};

test('parseWorkbenchOverviewAlertDeliveryIntervalMs validates scheduler bounds', () => {
  assert.equal(parseWorkbenchOverviewAlertDeliveryIntervalMs(10), 10);
  assert.equal(parseWorkbenchOverviewAlertDeliveryIntervalMs(5_000), 5_000);
  assert.equal(parseWorkbenchOverviewAlertDeliveryIntervalMs(3_600_000), 3_600_000);
  for (const rejected of [0, 9, -1, 1.5, '50', Number.NaN, 3_600_001, null, undefined]) {
    assert.throws(
      () => parseWorkbenchOverviewAlertDeliveryIntervalMs(rejected),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'overviewAlertDeliveryIntervalMs',
      String(rejected),
    );
  }
});

test('outbox retry delays add deterministic jitter per delivery and attempt', async () => {
  let now = 1_000;
  const endpoint = parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [
      {
        name: 'default',
        url: 'http://127.0.0.1:9/hook',
        baseDelayMs: 100,
        retryJitterMs: 250,
        maxAttempts: 3,
      },
    ],
  });
  const outbox = new WorkbenchOverviewAlertOutbox({
    endpoint,
    now: () => now,
    fetch: async () => new Response('down', { status: 503 }),
  });
  outbox.enqueue(NOTIFICATION);
  await outbox.flush();
  let entry = outbox.list()[0]!;
  assert.equal(entry.state, 'pending');
  assert.equal(entry.attempts, 1);
  assert.equal(entry.nextAttemptAt, 1_345);

  now = 1_345;
  await outbox.flush();
  entry = outbox.list()[0]!;
  assert.equal(entry.state, 'pending');
  assert.equal(entry.attempts, 2);
  assert.equal(entry.nextAttemptAt, 1_565);

  now = 1_565;
  await outbox.flush();
  entry = outbox.list()[0]!;
  assert.equal(entry.state, 'dead');
  assert.equal(entry.attempts, 3);
  assert.equal(entry.nextAttemptAt, null);
});

test('scheduler ticks on an interval, swallows sync errors and is idempotent', async () => {
  assert.throws(
    () => new WorkbenchOverviewAlertScheduler({ tick: () => {}, intervalMs: 9 }),
    RangeError,
  );
  assert.throws(
    () => new WorkbenchOverviewAlertScheduler({ tick: () => {}, intervalMs: 1.5 }),
    RangeError,
  );
  assert.throws(
    () => new WorkbenchOverviewAlertScheduler({ tick: () => {}, intervalMs: 3_600_001 }),
    RangeError,
  );
  assert.throws(
    () => new WorkbenchOverviewAlertScheduler({ tick: () => {}, intervalMs: Number.NaN }),
    RangeError,
  );
  let calls = 0;
  const scheduler = new WorkbenchOverviewAlertScheduler({
    tick: () => {
      calls += 1;
      if (calls === 1) throw new Error('sync failure');
    },
    intervalMs: 10,
  });
  assert.equal(scheduler.intervalMs, 10);
  assert.equal(scheduler.running, false);
  assert.equal(scheduler.ticks, 0);
  assert.equal(scheduler.skippedTicks, 0);
  scheduler.start();
  scheduler.start();
  assert.equal(scheduler.running, true);
  await waitFor('three ticks', async () => (scheduler.ticks >= 3 ? true : null));
  assert.equal(scheduler.ticks, calls);
  assert.equal(scheduler.skippedTicks, 0);
  scheduler.stop();
  scheduler.stop();
  assert.equal(scheduler.running, false);
  const stoppedAt = scheduler.ticks;
  await delay(60);
  assert.equal(scheduler.ticks, stoppedAt);
});

test('scheduler skips ticks while an asynchronous tick is pending and resumes after rejection', async () => {
  let rejectFirst: (error: Error) => void = () => {};
  const pending = new Promise<void>((_, reject) => {
    rejectFirst = reject;
  });
  let calls = 0;
  const scheduler = new WorkbenchOverviewAlertScheduler({
    tick: () => {
      calls += 1;
      if (calls === 1) return pending;
      return Promise.resolve();
    },
    intervalMs: 10,
  });
  scheduler.start();
  try {
    await waitFor('skipped ticks', async () => (scheduler.skippedTicks >= 2 ? true : null));
    assert.equal(scheduler.ticks, 1);
    assert.equal(calls, 1);
    rejectFirst(new Error('async failure'));
    await waitFor('later ticks', async () => (scheduler.ticks >= 3 ? true : null));
    assert.equal(calls >= 3, true);
  } finally {
    scheduler.stop();
  }
});

test('overviewAlertDeliveryIntervalMs requires overviewAlertNotify at startup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-scheduler-config-'));
  try {
    const config = parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
      workbench: { overview: { sampleIntervalMs: 0 } },
    });
    assert.throws(
      () => createNovaServer(config, { overviewAlertDeliveryIntervalMs: 50 }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'overviewAlertDeliveryIntervalMs',
    );
    assert.throws(
      () =>
        createNovaServer(config, {
          overviewAlertNotify: { url: 'http://127.0.0.1:9/hook' },
          overviewAlertDeliveryIntervalMs: 9,
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'overviewAlertDeliveryIntervalMs',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('background delivery scheduler retries failed deliveries without an overview read or outbox query', async () => {
  const requests: string[] = [];
  const webhookServer = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push(body);
      if (requests.length === 1) {
        res.statusCode = 503;
        res.end('retry later');
      } else {
        res.statusCode = 202;
        res.end('accepted');
      }
    });
  });
  await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
  const address = webhookServer.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  const webhookUrl = `http://127.0.0.1:${address.port}/alerts`;

  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-scheduler-http-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    overviewAlertNotify: {
      receivers: [
        {
          name: 'default',
          url: webhookUrl,
          maxAttempts: 3,
          baseDelayMs: 20,
          timeoutMs: 800,
        },
      ],
    },
    overviewAlertDeliveryIntervalMs: 15,
  });
  try {
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;
    const overview = await fetch(`${base}/workbench/overview`, {
      headers: { accept: 'application/json' },
    });
    const overviewBody = (await overview.json()) as { results: { requests: { total: number } } };
    const threshold = overviewBody.results.requests.total + 20;
    const put = await fetch(`${base}/workbench/overview/alerts`, {
      method: 'PUT',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        rules: [
          {
            id: 'requests-low',
            metric: 'requests.total',
            comparator: 'lt',
            threshold,
            severity: 'critical',
          },
        ],
      }),
    });
    assert.equal(put.status, 200);
    const evaluate = await fetch(`${base}/workbench/overview/alerts`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(evaluate.status, 200);

    await waitFor('webhook retry', async () => (requests.length >= 2 ? true : null));
    const delivered = await waitFor('delivered entry', async () => {
      const response = await fetch(`${base}/workbench/overview/alerts/outbox`, {
        headers: { accept: 'application/json' },
      });
      const body = (await response.json()) as {
        results: { counts: { delivered: number; pending: number }; entries: { attempts: number }[] };
      };
      return body.results.counts.delivered === 1 && body.results.counts.pending === 0
        ? body.results
        : null;
    });
    assert.equal(delivered.entries.length, 1);
    assert.equal(delivered.entries[0]?.attempts, 2);
    assert.equal(requests.length >= 2, true);
  } finally {
    await server.close();
    webhookServer.closeAllConnections();
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
