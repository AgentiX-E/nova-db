import { test } from 'node:test';
import assert from 'node:assert/strict';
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
    base: `http://127.0.0.1:${address.port}`,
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

async function readTotal(base: string): Promise<number> {
  const overview = await jsonRequest(base, 'GET', '/workbench/overview');
  assert.equal(overview.status, 200);
  return (overview.body.results as { requests: { total: number } }).requests.total;
}

test('on-call receiver formats require a token and accept pagerduty and opsgenie', () => {
  const pager = parseWorkbenchOverviewAlertNotifyOptions({
    url: 'http://127.0.0.1:9/hook',
    format: 'pagerduty',
    token: 'routing-key',
  });
  assert.equal(pager.receivers[0]?.format, 'pagerduty');
  assert.equal(pager.receivers[0]?.token, 'routing-key');
  const opsgenie = parseWorkbenchOverviewAlertNotifyOptions({
    url: 'http://127.0.0.1:9/hook',
    format: 'opsgenie',
    token: 'genie-key',
  });
  assert.equal(opsgenie.receivers[0]?.format, 'opsgenie');
  assert.equal(opsgenie.receivers[0]?.token, 'genie-key');

  const rejected: [unknown, string][] = [
    [{ url: 'http://127.0.0.1:9/hook', format: 'pagerduty' }, 'overviewAlertNotify.token'],
    [{ url: 'http://127.0.0.1:9/hook', format: 'opsgenie' }, 'overviewAlertNotify.token'],
    [
      { receivers: [{ name: 'oncall', url: 'http://127.0.0.1:9/hook', format: 'pagerduty' }] },
      'overviewAlertNotify.receivers[0].token',
    ],
    [
      { receivers: [{ name: 'oncall', url: 'http://127.0.0.1:9/hook', format: 'opsgenie' }] },
      'overviewAlertNotify.receivers[0].token',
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

test('PagerDuty receivers deliver trigger and resolve events without a bearer header', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-pagerduty-'));
  const webhook = await startWebhook();
  let running: { base: string; server: NovaServer } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'pager',
            url: `${webhook.base}/pager`,
            format: 'pagerduty',
            token: 'rk-live',
            timeoutMs: 800,
          },
        ],
      },
    });
    const base = running.base;
    const total = await readTotal(base);
    const threshold = total + 20;
    const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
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
    const evaluate = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
    assert.equal(evaluate.status, 200);

    const trigger = await waitFor('pagerduty trigger', () =>
      Promise.resolve(webhook.requests[0] ?? null),
    );
    assert.equal(trigger.method, 'POST');
    assert.equal(trigger.url, '/pager');
    assert.equal(trigger.headers['content-type'], 'application/json');
    assert.equal(trigger.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
    assert.equal(trigger.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
    assert.equal(trigger.headers['authorization'], undefined);
    const triggerBody = JSON.parse(trigger.body) as Record<string, unknown>;
    assert.equal(triggerBody['routing_key'], 'rk-live');
    assert.equal(triggerBody['event_action'], 'trigger');
    assert.equal(triggerBody['dedup_key'], 'novadb:requests-low');
    const payload = triggerBody['payload'] as Record<string, unknown>;
    assert.equal(payload['source'], 'nova-db');
    assert.equal(payload['severity'], 'critical');
    assert.equal(payload['component'], 'nova-db-workbench');
    assert.equal(payload['group'], 'requests-low');
    assert.equal(payload['class'], 'requests.total');
    assert.equal(
      (payload['summary'] as string).startsWith(
        `requests-low | critical | requests.total lt ${threshold} (value `,
      ),
      true,
    );
    assert.equal(Number.isNaN(Date.parse(payload['timestamp'] as string)), false);
    const details = payload['custom_details'] as Record<string, unknown>;
    assert.equal(details['ruleId'], 'requests-low');
    assert.equal(details['metric'], 'requests.total');
    assert.equal(details['comparator'], 'lt');
    assert.equal(details['threshold'], threshold);
    assert.equal(details['severity'], 'critical');
    assert.equal(details['event'], 'firing');
    assert.equal(details['firing'], undefined);

    const deliveredOne = await waitFor('first delivered entry', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxPayload;
      return body.counts.delivered === 1 ? body : null;
    });
    assert.equal(deliveredOne.entries[0]?.body, trigger.body);
    assert.equal(deliveredOne.entries[0]?.receiver, 'pager');

    await waitFor('requests to cross the threshold', async () => {
      const current = await readTotal(base);
      return current >= threshold ? true : null;
    });
    const resolvedEvaluation = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
    assert.equal(resolvedEvaluation.status, 200);

    const resolve = await waitFor('pagerduty resolve', () =>
      Promise.resolve(webhook.requests[1] ?? null),
    );
    assert.equal(resolve.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd2');
    assert.equal(resolve.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'resolved');
    assert.equal(resolve.headers['authorization'], undefined);
    assert.deepEqual(JSON.parse(resolve.body), {
      routing_key: 'rk-live',
      event_action: 'resolve',
      dedup_key: 'novadb:requests-low',
    });

    const deliveredBoth = await waitFor('two delivered entries', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxPayload;
      return body.counts.delivered === 2 ? body : null;
    });
    assert.deepEqual(deliveredBoth.entries.map((entry) => entry.event), ['firing', 'resolved']);
  } finally {
    if (running !== null) await running.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Opsgenie receivers create alerts and close them through the alias endpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-opsgenie-'));
  const webhook = await startWebhook();
  let running: { base: string; server: NovaServer } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'genie',
            url: `${webhook.base}/v2/alerts`,
            format: 'opsgenie',
            token: 'genie-key',
            timeoutMs: 800,
          },
        ],
      },
    });
    const base = running.base;
    const total = await readTotal(base);
    const threshold = total + 20;
    const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'requests-low',
          metric: 'requests.total',
          comparator: 'lt',
          threshold,
          severity: 'warning',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluate = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
    assert.equal(evaluate.status, 200);

    const create = await waitFor('opsgenie create', () =>
      Promise.resolve(webhook.requests[0] ?? null),
    );
    assert.equal(create.method, 'POST');
    assert.equal(create.url, '/v2/alerts');
    assert.equal(create.headers['authorization'], 'GenieKey genie-key');
    assert.equal(create.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
    const createBody = JSON.parse(create.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(createBody), [
      'message',
      'alias',
      'description',
      'priority',
      'source',
      'tags',
      'details',
    ]);
    assert.equal(
      (createBody['message'] as string).startsWith(
        `requests-low | warning | requests.total lt ${threshold} (value `,
      ),
      true,
    );
    assert.equal(createBody['alias'], 'novadb:requests-low');
    assert.equal(createBody['priority'], 'P3');
    assert.equal(createBody['source'], 'nova-db');
    assert.deepEqual(createBody['tags'], [
      'novadb',
      'workbench',
      'event:firing',
      'severity:warning',
    ]);
    const details = createBody['details'] as Record<string, string>;
    assert.equal(details['threshold'], String(threshold));
    assert.equal(details['event'], 'firing');
    assert.equal(details['severity'], 'warning');
    assert.equal(Number.isNaN(Date.parse(details['at']!)), false);
    assert.equal((createBody['description'] as string).includes(' at '), true);

    await waitFor('requests to cross the threshold', async () => {
      const current = await readTotal(base);
      return current >= threshold ? true : null;
    });
    const resolvedEvaluation = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
    assert.equal(resolvedEvaluation.status, 200);

    const close = await waitFor('opsgenie close', () =>
      Promise.resolve(webhook.requests[1] ?? null),
    );
    assert.equal(close.method, 'POST');
    assert.equal(close.url, '/v2/alerts/novadb%3Arequests-low/close?identifierType=alias');
    assert.equal(close.headers['authorization'], 'GenieKey genie-key');
    assert.equal(close.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd2');
    assert.equal(close.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'resolved');
    assert.deepEqual(JSON.parse(close.body), { source: 'nova-db' });

    const delivered = await waitFor('two delivered entries', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxPayload;
      return body.counts.delivered === 2 ? body : null;
    });
    assert.deepEqual(delivered.entries.map((entry) => entry.event), ['firing', 'resolved']);
    assert.deepEqual(delivered.entries.map((entry) => entry.receiver), ['genie', 'genie']);
    assert.equal(delivered.entries[1]?.body, close.body);
  } finally {
    if (running !== null) await running.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('grouped on-call batches use group keys and resolved batches close by group alias', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-oncall-group-'));
  const pagerHook = await startWebhook();
  const genieHook = await startWebhook();
  let running: { base: string; server: NovaServer } | null = null;
  try {
    running = await startServer(dir, {
      overviewAlertNotify: {
        receivers: [
          {
            name: 'pager',
            url: `${pagerHook.base}/pager`,
            format: 'pagerduty',
            token: 'rk-group',
            timeoutMs: 800,
          },
          {
            name: 'genie',
            url: `${genieHook.base}/v2/alerts`,
            format: 'opsgenie',
            token: 'genie-group',
            timeoutMs: 800,
          },
        ],
        groupBy: ['severity'],
        groupWaitMs: 0,
      },
    });
    const base = running.base;
    const total = await readTotal(base);
    const thresholdLow = total + 20;
    const thresholdHigh = total + 30;
    const put = await jsonRequest(base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'requests-low-a',
          metric: 'requests.total',
          comparator: 'lt',
          threshold: thresholdLow,
          severity: 'critical',
        },
        {
          id: 'requests-low-b',
          metric: 'requests.total',
          comparator: 'lt',
          threshold: thresholdHigh,
          severity: 'critical',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluate = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
    assert.equal(evaluate.status, 200);

    const pagerBatch = await waitFor('pagerduty batch', () =>
      Promise.resolve(pagerHook.requests[0] ?? null),
    );
    const pagerBody = JSON.parse(pagerBatch.body) as Record<string, unknown>;
    assert.equal(pagerBody['event_action'], 'trigger');
    assert.equal(pagerBody['dedup_key'], 'novadb:group:pager|severity=critical');
    const pagerPayload = pagerBody['payload'] as Record<string, unknown>;
    assert.equal(pagerPayload['summary'], '2 alerts in group pager|severity=critical');
    assert.equal(pagerPayload['severity'], 'critical');
    assert.equal(pagerPayload['group'], 'pager|severity=critical');
    const pagerDetails = pagerPayload['custom_details'] as Record<string, unknown>;
    assert.equal(pagerDetails['groupKey'], 'pager|severity=critical');
    assert.equal(pagerDetails['event'], 'firing');
    assert.equal(pagerDetails['alertCount'], 2);
    assert.equal((pagerDetails['alerts'] as unknown[]).length, 2);

    const genieBatch = await waitFor('opsgenie batch', () =>
      Promise.resolve(genieHook.requests[0] ?? null),
    );
    const genieBody = JSON.parse(genieBatch.body) as Record<string, unknown>;
    assert.equal(genieBody['alias'], 'novadb:group:genie|severity=critical');
    assert.equal(genieBody['message'], '2 alerts in group genie|severity=critical');
    assert.equal(genieBody['priority'], 'P1');
    assert.equal(genieBody['source'], 'nova-db');
    assert.deepEqual(genieBody['tags'], [
      'novadb',
      'workbench',
      'event:firing',
      'severity:critical',
    ]);
    const genieDetails = genieBody['details'] as Record<string, string>;
    assert.equal(genieDetails['groupKey'], 'genie|severity=critical');
    assert.equal(genieDetails['alertCount'], '2');
    assert.equal(genieDetails['event'], 'firing');
    assert.equal(genieDetails['severity'], 'critical');

    const delivered = await waitFor('two delivered entries', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxPayload;
      return body.counts.delivered === 2 ? body : null;
    });
    assert.deepEqual(
      delivered.entries.map((entry) => [entry.receiver, entry.groupKey, entry.event]),
      [
        ['pager', 'pager|severity=critical', 'firing'],
        ['genie', 'genie|severity=critical', 'firing'],
      ],
    );

    await waitFor('requests to cross both thresholds', async () => {
      const current = await readTotal(base);
      return current >= thresholdHigh ? true : null;
    });
    const resolvedEvaluation = await jsonRequest(base, 'GET', '/workbench/overview/alerts');
    assert.equal(resolvedEvaluation.status, 200);

    const pagerResolve = await waitFor('pagerduty batch resolve', () =>
      Promise.resolve(pagerHook.requests[1] ?? null),
    );
    assert.deepEqual(JSON.parse(pagerResolve.body), {
      routing_key: 'rk-group',
      event_action: 'resolve',
      dedup_key: 'novadb:group:pager|severity=critical',
    });

    const genieClose = await waitFor('opsgenie batch close', () =>
      Promise.resolve(genieHook.requests[1] ?? null),
    );
    assert.equal(
      genieClose.url,
      '/v2/alerts/novadb%3Agroup%3Agenie%7Cseverity%3Dcritical/close?identifierType=alias',
    );
    assert.equal(genieClose.headers['authorization'], 'GenieKey genie-group');
    assert.deepEqual(JSON.parse(genieClose.body), { source: 'nova-db' });

    const allDelivered = await waitFor('all four delivered', async () => {
      const outbox = await jsonRequest(base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxPayload;
      return body.counts.delivered === 4 ? body : null;
    });
    assert.deepEqual(
      allDelivered.entries.map((entry) => [entry.receiver, entry.groupKey, entry.event]),
      [
        ['pager', 'pager|severity=critical', 'firing'],
        ['genie', 'genie|severity=critical', 'firing'],
        ['pager', 'pager|severity=critical', 'resolved'],
        ['genie', 'genie|severity=critical', 'resolved'],
      ],
    );
  } finally {
    if (running !== null) await running.server.close();
    await pagerHook.close();
    await genieHook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
