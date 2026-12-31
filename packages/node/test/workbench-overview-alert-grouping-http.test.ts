import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER,
  WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER,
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
    url: `http://127.0.0.1:${address.port}/alerts`,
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

interface BatchPayload {
  deliveryId: string;
  groupKey: string;
  receiver: string;
  groupLabels: Record<string, string>;
  event: string;
  alerts: { ruleId: string; event: string; value: number; at: number; firing: boolean }[];
  sentAt: number;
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
  }[];
  counts: { pending: number; delivered: number; dead: number; suppressed: number };
}

test('grouped notifications batch firing and resolved transitions per group key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-http-batch-'));
  const webhook = await startWebhook();
  try {
    const { base, server } = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          { name: 'default', url: webhook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
        ],
        groupBy: ['severity'],
        groupWaitMs: 0,
        groupIntervalMs: 0,
      },
    });
    try {
      const overview = await jsonRequest(base, 'GET', '/workbench/overview');
      const total = (overview.body.results as { requests: { total: number } }).requests.total;
      const threshold = total + 6;
      const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
        rules: [
          {
            id: 'errors-a',
            metric: 'requests.total',
            comparator: 'lt',
            threshold,
            severity: 'critical',
          },
          {
            id: 'errors-b',
            metric: 'requests.total',
            comparator: 'lt',
            threshold,
            severity: 'critical',
          },
        ],
      });
      assert.equal(put.status, 200);

      const firing = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
      assert.equal(firing.status, 200);
      const firingReport = firing.body.results as {
        firing: number;
        transitions: { to: string }[];
      };
      assert.equal(firingReport.firing, 2);
      assert.deepEqual(
        firingReport.transitions.map((transition) => transition.to),
        ['firing', 'firing'],
      );

      const first = await waitFor('firing batch webhook', () =>
        Promise.resolve(webhook.requests[0] ?? null),
      );
      assert.equal(first.method, 'POST');
      assert.equal(first.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
      assert.equal(first.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
      const firingPayload = JSON.parse(first.body) as BatchPayload;
      assert.equal(firingPayload.deliveryId, 'd1');
      assert.equal(firingPayload.groupKey, 'default|severity=critical');
      assert.equal(firingPayload.receiver, 'default');
      assert.deepEqual(firingPayload.groupLabels, { severity: 'critical' });
      assert.equal(firingPayload.event, 'firing');
      assert.deepEqual(
        firingPayload.alerts.map((alert) => [alert.ruleId, alert.event, alert.firing]),
        [
          ['errors-a', 'firing', true],
          ['errors-b', 'firing', true],
        ],
      );
      assert.equal(typeof firingPayload.sentAt, 'number');

      const delivered = await waitFor('delivered batch entry', async () => {
        const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
        const payload = outbox.body.results as OutboxPayload;
        return payload.counts.delivered === 1 ? payload : null;
      });
      assert.equal(delivered.entries.length, 1);
      assert.deepEqual(
        {
          deliveryId: delivered.entries[0]?.deliveryId,
          ruleId: delivered.entries[0]?.ruleId,
          event: delivered.entries[0]?.event,
          state: delivered.entries[0]?.state,
          groupKey: delivered.entries[0]?.groupKey,
          alertCount: delivered.entries[0]?.alertCount,
        },
        {
          deliveryId: 'd1',
          ruleId: null,
          event: 'firing',
          state: 'delivered',
          groupKey: 'default|severity=critical',
          alertCount: 2,
        },
      );

      await waitFor('requests to cross the threshold', async () => {
        const current = await jsonRequest(base, 'GET', '/workbench/overview');
        const value = (current.body.results as { requests: { total: number } }).requests.total;
        return value >= threshold ? true : null;
      });
      const resolved = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
      const resolvedReport = resolved.body.results as {
        firing: number;
        transitions: { to: string }[];
      };
      assert.equal(resolvedReport.firing, 0);
      assert.deepEqual(
        resolvedReport.transitions.map((transition) => transition.to),
        ['inactive', 'inactive'],
      );

      const second = await waitFor('resolved batch webhook', () =>
        Promise.resolve(webhook.requests[1] ?? null),
      );
      assert.equal(second.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'resolved');
      const resolvedPayload = JSON.parse(second.body) as BatchPayload;
      assert.equal(resolvedPayload.event, 'resolved');
      assert.equal(resolvedPayload.groupKey, 'default|severity=critical');
      assert.deepEqual(
        resolvedPayload.alerts.map((alert) => [alert.ruleId, alert.event, alert.firing]),
        [
          ['errors-a', 'resolved', false],
          ['errors-b', 'resolved', false],
        ],
      );
      const finalOutbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const finalPayload = finalOutbox.body.results as OutboxPayload;
      assert.deepEqual(finalPayload.counts, { pending: 0, delivered: 2, dead: 0, suppressed: 0 });
      assert.deepEqual(
        finalPayload.entries.map((entry) => [entry.deliveryId, entry.event, entry.alertCount]),
        [
          ['d1', 'firing', 2],
          ['d2', 'resolved', 2],
        ],
      );
    } finally {
      await server.close();
    }
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('route-level grouping overrides hold a group for group_wait and target only that receiver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-http-wait-'));
  const opsHook = await startWebhook();
  const defaultHook = await startWebhook();
  try {
    const { base, server } = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          { name: 'default', url: defaultHook.url, maxAttempts: 1, timeoutMs: 800 },
          { name: 'ops', url: opsHook.url, maxAttempts: 1, timeoutMs: 800 },
        ],
        routes: [
          {
            receiver: 'ops',
            severity: 'critical',
            groupBy: ['alertname'],
            groupWaitMs: 300,
          },
        ],
      },
    });
    try {
      const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
        rules: [
          {
            id: 'always',
            metric: 'requests.total',
            comparator: 'gte',
            threshold: 0,
            severity: 'critical',
          },
        ],
      });
      assert.equal(put.status, 200);
      const evaluated = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
      assert.equal(evaluated.status, 200);
      assert.equal(opsHook.requests.length, 0);
      assert.equal(defaultHook.requests.length, 0);

      const first = await waitFor('delayed ops batch webhook', async () => {
        await jsonRequest(base, 'GET', '/workbench/overview/alerts');
        return Promise.resolve(opsHook.requests[0] ?? null);
      });
      assert.equal(first.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
      const payload = JSON.parse(first.body) as BatchPayload;
      assert.equal(payload.receiver, 'ops');
      assert.equal(payload.groupKey, 'ops|alertname=always');
      assert.deepEqual(payload.groupLabels, { alertname: 'always' });
      assert.equal(payload.alerts.length, 1);
      assert.equal(payload.alerts[0]?.ruleId, 'always');
      assert.equal(defaultHook.requests.length, 0);
      assert.equal(opsHook.requests.length, 1);
    } finally {
      await server.close();
    }
  } finally {
    await opsHook.close();
    await defaultHook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('grouped repeats deliver active alerts, pause under a silence and resume after removal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-http-repeat-'));
  const webhook = await startWebhook();
  try {
    const { base, server } = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'default',
            url: webhook.url,
            maxAttempts: 1,
            baseDelayMs: 20,
            timeoutMs: 800,
            repeatIntervalMs: 60,
          },
        ],
        groupBy: ['alertname'],
        groupWaitMs: 0,
        groupIntervalMs: 0,
      },
    });
    try {
      const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
        rules: [
          {
            id: 'always',
            metric: 'requests.total',
            comparator: 'gte',
            threshold: 0,
            severity: 'warning',
          },
        ],
      });
      assert.equal(put.status, 200);
      const evaluated = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
      assert.equal(evaluated.status, 200);

      const first = await waitFor('initial grouped webhook', () =>
        Promise.resolve(webhook.requests[0] ?? null),
      );
      assert.equal(first.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
      const firstPayload = JSON.parse(first.body) as BatchPayload;
      assert.equal(firstPayload.groupKey, 'default|alertname=always');
      assert.deepEqual(
        firstPayload.alerts.map((alert) => alert.ruleId),
        ['always'],
      );

      const now = Date.now();
      const silence = await jsonRequest(base, 'POST', '/workbench/overview/alerts/silences', {
        id: 'quiet',
        ruleId: 'always',
        startsAt: now - 1_000,
        endsAt: now + 60_000,
        reason: 'pause repeats',
      });
      assert.equal(silence.status, 201);

      let quietRequests = 0;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await delay(30);
        const evaluatedDuringSilence = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
        assert.equal(evaluatedDuringSilence.status, 200);
        quietRequests = webhook.requests.length;
      }
      assert.equal(quietRequests, 1);

      const removed = await jsonRequest(
        base,
        'DELETE',
        '/workbench/overview/alerts/silences/quiet',
      );
      assert.equal(removed.status, 200);

      const repeated = await waitFor('resumed grouped repeat webhook', async () => {
        await jsonRequest(base, 'GET', '/workbench/overview/alerts');
        return Promise.resolve(webhook.requests[1] ?? null);
      });
      assert.equal(repeated.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
      const repeatPayload = JSON.parse(repeated.body) as BatchPayload;
      assert.equal(repeatPayload.event, 'firing');
      assert.equal(repeatPayload.groupKey, 'default|alertname=always');
      assert.equal(repeatPayload.alerts.length, 1);
      assert.equal(repeatPayload.alerts[0]?.ruleId, 'always');
      assert.equal(repeatPayload.alerts[0]?.firing, true);

      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const payload = outbox.body.results as OutboxPayload;
      assert.equal(payload.entries.length, 2);
      assert.deepEqual(
        payload.entries.map((entry) => [
          entry.deliveryId,
          entry.event,
          entry.state,
          entry.groupKey,
          entry.alertCount,
        ]),
        [
          ['d1', 'firing', 'delivered', 'default|alertname=always', 1],
          ['d2', 'firing', 'delivered', 'default|alertname=always', 1],
        ],
      );
    } finally {
      await server.close();
    }
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('route-level repeat interval overrides ungrouped receiver repeats', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-http-override-'));
  const webhook = await startWebhook();
  try {
    const { base, server } = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'default',
            url: webhook.url,
            maxAttempts: 1,
            timeoutMs: 800,
            repeatIntervalMs: 0,
          },
        ],
        routes: [
          {
            receiver: 'default',
            ruleId: 'always',
            repeatIntervalMs: 60,
          },
        ],
      },
    });
    try {
      const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
        rules: [
          {
            id: 'always',
            metric: 'requests.total',
            comparator: 'gte',
            threshold: 0,
            severity: 'warning',
          },
        ],
      });
      assert.equal(put.status, 200);
      const evaluated = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
      assert.equal(evaluated.status, 200);

      const first = await waitFor('initial ungrouped webhook', () =>
        Promise.resolve(webhook.requests[0] ?? null),
      );
      const firstPayload = JSON.parse(first.body) as { deliveryId: string; event: string; ruleId: string };
      assert.equal(firstPayload.deliveryId, 'd1');
      assert.equal(firstPayload.event, 'firing');
      assert.equal(firstPayload.ruleId, 'always');

      const second = await waitFor('route override repeat webhook', async () => {
        await jsonRequest(base, 'GET', '/workbench/overview/alerts');
        return Promise.resolve(webhook.requests[1] ?? null);
      });
      const repeatPayload = JSON.parse(second.body) as {
        deliveryId: string;
        event: string;
        ruleId: string;
      };
      assert.equal(repeatPayload.deliveryId, 'd2');
      assert.equal(repeatPayload.event, 'firing');
      assert.equal(repeatPayload.ruleId, 'always');

      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const payload = outbox.body.results as OutboxPayload;
      assert.deepEqual(
        payload.entries.map((entry) => [entry.deliveryId, entry.ruleId, entry.groupKey, entry.alertCount]),
        [
          ['d1', 'always', null, 1],
          ['d2', 'always', null, 1],
        ],
      );
    } finally {
      await server.close();
    }
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('grouped repeats omit alerts inhibited by a firing source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-grouping-http-inhibit-'));
  const webhook = await startWebhook();
  try {
    const { base, server } = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'default',
            url: webhook.url,
            maxAttempts: 1,
            timeoutMs: 800,
            repeatIntervalMs: 60,
          },
        ],
        inhibitions: [{ sourceRuleId: 'source-down', targetRuleId: 'target-errors' }],
        groupBy: ['alertname'],
        groupWaitMs: 0,
        groupIntervalMs: 0,
      },
    });
    try {
      const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
        rules: [
          {
            id: 'source-down',
            metric: 'requests.total',
            comparator: 'gte',
            threshold: 0,
            severity: 'critical',
          },
          {
            id: 'target-errors',
            metric: 'queries.errors',
            comparator: 'gte',
            threshold: 0,
            severity: 'warning',
          },
        ],
      });
      assert.equal(put.status, 200);
      const evaluated = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
      assert.equal(evaluated.status, 200);

      const first = await waitFor('source group webhook', () =>
        Promise.resolve(webhook.requests[0] ?? null),
      );
      const firstPayload = JSON.parse(first.body) as BatchPayload;
      assert.equal(firstPayload.groupKey, 'default|alertname=source-down');
      assert.deepEqual(
        firstPayload.alerts.map((alert) => alert.ruleId),
        ['source-down'],
      );

      const second = await waitFor('source repeat webhook', async () => {
        await jsonRequest(base, 'GET', '/workbench/overview/alerts');
        return Promise.resolve(webhook.requests[1] ?? null);
      });
      const secondPayload = JSON.parse(second.body) as BatchPayload;
      assert.equal(secondPayload.event, 'firing');
      assert.equal(secondPayload.groupKey, 'default|alertname=source-down');
      assert.deepEqual(
        secondPayload.alerts.map((alert) => alert.ruleId),
        ['source-down'],
      );
      for (const request of webhook.requests) {
        const payload = JSON.parse(request.body) as BatchPayload;
        assert.equal(
          payload.alerts.some((alert) => alert.ruleId === 'target-errors'),
          false,
        );
      }

      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const payload = outbox.body.results as OutboxPayload;
      const suppressed = payload.entries.filter((entry) => entry.state === 'suppressed');
      assert.equal(suppressed.length, 1);
      assert.equal(suppressed[0]?.ruleId, 'target-errors');
      assert.equal(suppressed[0]?.groupKey, null);
      assert.equal(suppressed[0]?.alertCount, 1);
      const delivered = payload.entries.filter((entry) => entry.state === 'delivered');
      assert.equal(delivered.length >= 2, true);
      for (const entry of delivered) {
        assert.equal(entry.groupKey, 'default|alertname=source-down');
        assert.equal(entry.alertCount, 1);
      }
    } finally {
      await server.close();
    }
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
