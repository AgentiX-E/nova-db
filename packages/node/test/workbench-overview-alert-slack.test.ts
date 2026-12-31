import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER,
  WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER,
  WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER,
  parseWorkbenchOverviewAlertNotifyOptions,
} from '../src/http/workbench-overview-alert-outbox.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface CapturedHook {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startWebhook() {
  const requests: CapturedHook[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });
      res.statusCode = 202;
      res.end('accepted');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return {
    url: `http://127.0.0.1:${address.port}/chat`,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startServer(
  dir: string,
  options: Parameters<typeof createNovaServer>[1] = {},
): Promise<{ base: string; server: NovaServer }> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return { base: `http://${host}:${port}`, server };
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
    await delay(15);
  }
  throw new Error(
    `timed out waiting for ${label}${lastError === null ? '' : `: ${String(lastError)}`}`,
  );
}

async function jsonRequest(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: { results?: unknown; code?: string; message?: string } }> {
  const init: RequestInit = { method, headers: { accept: 'application/json' } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  return {
    status: response.status,
    body: (await response.json()) as {
      results?: unknown;
      code?: string;
      message?: string;
    },
  };
}

interface OutboxPayload {
  entries: {
    deliveryId: string;
    ruleId: string | null;
    event: string;
    state: string;
    receiver: string;
    groupKey: string | null;
    alertCount: number;
    body: string;
  }[];
  counts: { pending: number; delivered: number; dead: number; suppressed: number };
}

test('receiver format and retry jitter options are validated', () => {
  const legacy = parseWorkbenchOverviewAlertNotifyOptions({
    url: 'http://127.0.0.1:9/hook',
    format: 'slack',
    retryJitterMs: 25,
  });
  assert.equal(legacy.receivers[0]?.format, 'slack');
  assert.equal(legacy.receivers[0]?.retryJitterMs, 25);

  const grouped = parseWorkbenchOverviewAlertNotifyOptions({
    receivers: [
      { name: 'chat', url: 'http://127.0.0.1:9/hook', format: 'slack', retryJitterMs: 60_000 },
      { name: 'default', url: 'http://127.0.0.1:9/hook' },
    ],
    routes: [{ receiver: 'chat', ruleId: 'errors', continue: true }],
  });
  assert.equal(grouped.receivers[0]?.format, 'slack');
  assert.equal(grouped.receivers[0]?.retryJitterMs, 60_000);
  assert.equal(grouped.receivers[0]?.repeatIntervalMs, 0);
  assert.equal(grouped.receivers[1]?.format, 'json');
  assert.equal(grouped.receivers[1]?.retryJitterMs, 0);

  const rejected: [unknown, string][] = [
    [{ url: 'http://127.0.0.1:9/hook', format: 'smtp' }, 'overviewAlertNotify.format'],
    [{ url: 'http://127.0.0.1:9/hook', format: 'JSON' }, 'overviewAlertNotify.format'],
    [{ url: 'http://127.0.0.1:9/hook', format: 5 }, 'overviewAlertNotify.format'],
    [{ url: 'http://127.0.0.1:9/hook', retryJitterMs: -1 }, 'overviewAlertNotify.retryJitterMs'],
    [{ url: 'http://127.0.0.1:9/hook', retryJitterMs: 60_001 }, 'overviewAlertNotify.retryJitterMs'],
    [{ url: 'http://127.0.0.1:9/hook', retryJitterMs: 1.5 }, 'overviewAlertNotify.retryJitterMs'],
    [{ url: 'http://127.0.0.1:9/hook', retryJitterMs: '10' }, 'overviewAlertNotify.retryJitterMs'],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', format: 'teams' }] },
      'overviewAlertNotify.receivers[0].format',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', retryJitterMs: -1 }] },
      'overviewAlertNotify.receivers[0].retryJitterMs',
    ],
    [
      { receivers: [{ name: 'default', url: 'http://127.0.0.1:9/hook', retryJitterMs: 60_001 }] },
      'overviewAlertNotify.receivers[0].retryJitterMs',
    ],
  ];
  for (const [value, path] of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertNotifyOptions(value),
      (error: unknown) => error instanceof ConfigError && error.path === path,
      path,
    );
  }
});

test('slack receivers deliver signed text payloads for single alerts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-slack-single-'));
  const webhook = await startWebhook();
  let running: { base: string; server: NovaServer } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'chat',
            url: webhook.url,
            format: 'slack',
            secret: 'signing-key',
            timeoutMs: 800,
          },
        ],
      },
    });
    const overview = await jsonRequest(running.base, 'GET', '/workbench/overview');
    const total = (overview.body.results as { requests: { total: number } }).requests.total;
    const threshold = total + 20;
    const put = await jsonRequest(running.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'requests-low',
          metric: 'requests.total',
          comparator: 'lt',
          threshold,
          severity: 'critical',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluate = await jsonRequest(running.base, 'GET', '/workbench/overview/alerts');
    assert.equal(evaluate.status, 200);

    const request = await waitFor('slack webhook', async () =>
      Promise.resolve(webhook.requests[0] ?? null),
    );
    assert.equal(request.method, 'POST');
    assert.equal(request.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
    assert.equal(request.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
    assert.equal(request.headers['content-type'], 'application/json');
    const expectedSignature = `sha256=${createHmac('sha256', 'signing-key')
      .update(request.body)
      .digest('hex')}`;
    assert.equal(request.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], expectedSignature);
    const payload = JSON.parse(request.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload), ['text']);
    const text = payload['text'];
    assert.equal(typeof text, 'string');
    assert.equal(
      (text as string).startsWith(
        `*[FIRING]* requests-low | critical | requests.total lt ${threshold} (value `,
      ),
      true,
    );
    assert.equal((text as string).endsWith(')'), true);

    const outbox = await jsonRequest(running.base, 'GET', '/workbench/overview/alerts/outbox');
    const results = outbox.body.results as OutboxPayload;
    assert.deepEqual(results.counts, { pending: 0, delivered: 1, dead: 0, suppressed: 0 });
    assert.equal(results.entries.length, 1);
    assert.equal(results.entries[0]?.receiver, 'chat');
    assert.equal(results.entries[0]?.groupKey, null);
    assert.deepEqual(JSON.parse(results.entries[0]!.body), { text });
  } finally {
    if (running !== null) await running.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('slack receivers render grouped batches as one multi-line message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-slack-batch-'));
  const webhook = await startWebhook();
  let running: { base: string; server: NovaServer } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [{ name: 'chat', url: webhook.url, format: 'slack', timeoutMs: 800 }],
        groupBy: ['severity'],
        groupWaitMs: 0,
      },
    });
    const overview = await jsonRequest(running.base, 'GET', '/workbench/overview');
    const total = (overview.body.results as { requests: { total: number } }).requests.total;
    const put = await jsonRequest(running.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'requests-low-a',
          metric: 'requests.total',
          comparator: 'lt',
          threshold: total + 20,
          severity: 'critical',
        },
        {
          id: 'requests-low-b',
          metric: 'requests.total',
          comparator: 'lt',
          threshold: total + 30,
          severity: 'critical',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluate = await jsonRequest(running.base, 'GET', '/workbench/overview/alerts');
    assert.equal(evaluate.status, 200);

    const request = await waitFor('slack batch webhook', async () =>
      Promise.resolve(webhook.requests[0] ?? null),
    );
    const payload = JSON.parse(request.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload), ['text']);
    const text = payload['text'] as string;
    const lines = text.split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[0], '*[FIRING]* 2 alerts in group chat|severity=critical');
    assert.equal(lines[1]!.startsWith('- FIRING requests-low-'), true);
    assert.equal(lines[2]!.startsWith('- FIRING requests-low-'), true);
    assert.equal(lines[1]!.includes(' | critical | requests.total lt '), true);
    assert.equal(lines[2]!.includes(' | critical | requests.total lt '), true);
    assert.equal(
      text.includes('requests-low-a') && text.includes('requests-low-b'),
      true,
    );

    const outbox = await jsonRequest(running.base, 'GET', '/workbench/overview/alerts/outbox');
    const results = outbox.body.results as OutboxPayload;
    assert.equal(results.counts.delivered, 1);
    assert.equal(results.entries.length, 1);
    assert.equal(results.entries[0]?.groupKey, 'chat|severity=critical');
    assert.equal(results.entries[0]?.alertCount, 2);
    assert.equal(results.entries[0]?.event, 'firing');
    assert.equal(results.entries[0]?.ruleId, null);
    assert.deepEqual(JSON.parse(results.entries[0]!.body), { text });
  } finally {
    if (running !== null) await running.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
