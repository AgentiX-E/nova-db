import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER,
  WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER,
  WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE,
  WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA,
  WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER,
} from '../src/http/workbench-overview-alert-outbox.ts';
import { WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE } from '../src/http/workbench-overview-alert-silences.ts';
import { WORKBENCH_OVERVIEW_ALERT_STATE_FILE } from '../src/http/workbench-overview-alert-state.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface CapturedHook {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startWebhook(
  handler: (request: CapturedHook) => { status: number; body: string },
) {
  const requests: CapturedHook[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      const captured: CapturedHook = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      };
      requests.push(captured);
      const reply = handler(captured);
      res.statusCode = reply.status;
      res.end(reply.body);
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

interface RunningServer {
  base: string;
  server: NovaServer;
}

async function startServer(
  dir: string,
  options: Parameters<typeof createNovaServer>[1] = {},
): Promise<RunningServer> {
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

type DeliveryEntryBody = {
  deliveryId: string;
  ruleId: string;
  event: string;
  state: string;
  attempts: number;
  maxAttempts: number;
  body: string;
  createdAt: number;
  nextAttemptAt: number | null;
  lastAttemptAt: number | null;
  lastStatus: number | null;
  lastError: string | null;
  deliveredAt: number | null;
  receiver: string;
  suppressedBy: string | null;
};

type OutboxBody = {
  entries: DeliveryEntryBody[];
  counts: { pending: number; delivered: number; dead: number; suppressed: number };
};

test('workbench overview alerts deliver firing and resolved webhooks, persist the outbox and survive restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-delivery-http-'));
  const webhook = await startWebhook(() => ({ status: 202, body: 'accepted' }));
  const options = {
    overviewAlertNotify: {
      url: webhook.url,
      token: 'secret-token',
      secret: 'signing-key',
      maxAttempts: 2,
      baseDelayMs: 20,
      timeoutMs: 800,
    },
  };
  try {
    const first = await startServer(dir, options);
    let threshold = 0;
    try {
      const overview = await jsonRequest(first.base, 'GET', '/workbench/overview');
      assert.equal(overview.status, 200);
      const total = (overview.body.results as { requests: { total: number } }).requests.total;
      threshold = total + 20;

      const put = await jsonRequest(first.base, 'PUT', '/workbench/overview/alerts', {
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

      const firing = await jsonRequest(first.base, 'GET', '/workbench/overview/alerts');
      assert.equal(firing.status, 200);
      const firingReport = firing.body.results as {
        firing: number;
        alerts: { id: string; state: string; value: number }[];
        transitions: { from: string; to: string }[];
      };
      assert.equal(firingReport.firing, 1);
      assert.equal(firingReport.alerts[0]?.state, 'firing');
      assert.deepEqual(
        firingReport.transitions.map((transition) => [transition.from, transition.to]),
        [['inactive', 'firing']],
      );

      const firstRequest = await waitFor('firing webhook', () =>
        Promise.resolve(webhook.requests[0] ?? null),
      );
      assert.equal(firstRequest.method, 'POST');
      assert.equal(firstRequest.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
      assert.equal(firstRequest.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
      assert.equal(firstRequest.headers['authorization'], 'Bearer secret-token');
      const expectedSignature = `sha256=${createHmac('sha256', 'signing-key')
        .update(firstRequest.body)
        .digest('hex')}`;
      assert.equal(firstRequest.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], expectedSignature);
      const firingPayload = JSON.parse(firstRequest.body) as {
        deliveryId: string;
        event: string;
        ruleId: string;
        metric: string;
        comparator: string;
        threshold: number;
        severity: string;
        value: number;
        at: number;
        firing: boolean;
      };
      assert.equal(firingPayload.deliveryId, 'd1');
      assert.equal(firingPayload.event, 'firing');
      assert.equal(firingPayload.ruleId, 'requests-low');
      assert.equal(firingPayload.metric, 'requests.total');
      assert.equal(firingPayload.comparator, 'lt');
      assert.equal(firingPayload.threshold, threshold);
      assert.equal(firingPayload.severity, 'critical');
      assert.equal(firingPayload.firing, true);
      assert.equal(firingPayload.value < threshold, true);
      assert.equal(Number.isSafeInteger(firingPayload.at), true);

      const delivered = await waitFor('first delivered entry', async () => {
        const outbox = await jsonRequest(first.base, 'GET', '/workbench/overview/alerts/outbox');
        const body = outbox.body.results as OutboxBody;
        return body.counts.delivered === 1 ? body : null;
      });
      assert.equal(delivered.entries.length, 1);
      assert.equal(delivered.entries[0]?.deliveryId, 'd1');
      assert.equal(delivered.entries[0]?.state, 'delivered');
      assert.equal(delivered.entries[0]?.attempts, 1);
      assert.equal(delivered.entries[0]?.maxAttempts, 2);
      assert.equal(delivered.entries[0]?.lastStatus, 202);
      assert.equal(delivered.entries[0]?.lastError, null);
      assert.equal(delivered.entries[0]?.nextAttemptAt, null);
      assert.equal(typeof delivered.entries[0]?.deliveredAt, 'number');

      await waitFor('requests to cross the threshold', async () => {
        const overview = await jsonRequest(first.base, 'GET', '/workbench/overview');
        const total = (overview.body.results as { requests: { total: number } }).requests.total;
        return total >= threshold ? true : null;
      });

      const resolved = await jsonRequest(first.base, 'GET', '/workbench/overview/alerts');
      const resolvedReport = resolved.body.results as {
        firing: number;
        alerts: { state: string }[];
        transitions: { from: string; to: string }[];
      };
      assert.equal(resolvedReport.firing, 0);
      assert.equal(resolvedReport.alerts[0]?.state, 'inactive');
      assert.deepEqual(
        resolvedReport.transitions.map((transition) => [transition.from, transition.to]),
        [['firing', 'inactive']],
      );

      const resolvedRequest = await waitFor('resolved webhook', () =>
        Promise.resolve(webhook.requests[1] ?? null),
      );
      assert.equal(resolvedRequest.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd2');
      assert.equal(resolvedRequest.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'resolved');
      const resolvedPayload = JSON.parse(resolvedRequest.body) as {
        deliveryId: string;
        event: string;
        ruleId: string;
        firing: boolean;
        value: number;
      };
      assert.equal(resolvedPayload.deliveryId, 'd2');
      assert.equal(resolvedPayload.event, 'resolved');
      assert.equal(resolvedPayload.ruleId, 'requests-low');
      assert.equal(resolvedPayload.firing, false);
      assert.equal(resolvedPayload.value >= threshold, true);

      const bothDelivered = await waitFor('two delivered entries', async () => {
        const outbox = await jsonRequest(first.base, 'GET', '/workbench/overview/alerts/outbox?state=delivered');
        const body = outbox.body.results as OutboxBody;
        return body.entries.length === 2 ? body : null;
      });
      assert.deepEqual(bothDelivered.entries.map((entry) => entry.event), ['firing', 'resolved']);
      assert.deepEqual(bothDelivered.counts, { pending: 0, delivered: 2, dead: 0, suppressed: 0 });

      const outboxPath = join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE);
      assert.equal(existsSync(outboxPath), true);
      assert.equal(statSync(outboxPath).mode & 0o777, 0o600);
      const stored = JSON.parse(readFileSync(outboxPath, 'utf8')) as {
        schema: number;
        sequence: number;
        entries: { deliveryId: string }[];
      };
      assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_OUTBOX_SCHEMA);
      assert.equal(stored.sequence, 2);
      assert.deepEqual(stored.entries.map((entry) => entry.deliveryId), ['d1', 'd2']);

      const invalidFilter = await jsonRequest(first.base, 'GET', '/workbench/overview/alerts/outbox?state=lost');
      assert.equal(invalidFilter.status, 422);
      assert.equal(invalidFilter.body.code, 'E_VIEW_BAD_INPUT');
      const replayDelivered = await jsonRequest(first.base, 'POST', '/workbench/overview/alerts/outbox/d1/replay');
      assert.equal(replayDelivered.status, 422);
      assert.equal(replayDelivered.body.code, 'E_VIEW_BAD_INPUT');
      const replayMissing = await jsonRequest(first.base, 'POST', '/workbench/overview/alerts/outbox/d9/replay');
      assert.equal(replayMissing.status, 404);
      assert.equal(replayMissing.body.code, 'E_VIEW_NOT_FOUND');
      const replayBadId = await jsonRequest(first.base, 'POST', '/workbench/overview/alerts/outbox/bad/replay');
      assert.equal(replayBadId.status, 422);
    } finally {
      await first.server.close();
    }

    const second = await startServer(dir, options);
    try {
      const restored = await jsonRequest(second.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = restored.body.results as OutboxBody;
      assert.deepEqual(body.counts, { pending: 0, delivered: 2, dead: 0, suppressed: 0 });
      assert.deepEqual(body.entries.map((entry) => entry.deliveryId), ['d1', 'd2']);
      assert.equal(body.entries[1]?.lastStatus, 202);

      const put = await jsonRequest(second.base, 'PUT', '/workbench/overview/alerts', {
        rules: [
          {
            id: 'always-on',
            metric: 'requests.total',
            comparator: 'gte',
            threshold: 0,
            severity: 'warning',
          },
        ],
      });
      assert.equal(put.status, 200);
      const evaluation = await jsonRequest(second.base, 'GET', '/workbench/overview/alerts');
      assert.equal((evaluation.body.results as { firing: number }).firing, 1);
      const third = await waitFor('third delivery after restart', async () => {
        const outbox = await jsonRequest(second.base, 'GET', '/workbench/overview/alerts/outbox');
        const current = outbox.body.results as OutboxBody;
        return current.counts.delivered === 3 ? current : null;
      });
      assert.equal(third.entries[2]?.deliveryId, 'd3');
    } finally {
      await second.server.close();
    }
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert silences suppress notifications and persist across requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silence-http-'));
  const webhook = await startWebhook(() => ({ status: 200, body: 'ok' }));
  const server = await startServer(dir, {
    overviewAlertNotify: { url: webhook.url, maxAttempts: 2, baseDelayMs: 20, timeoutMs: 800 },
  });
  try {
    const initial = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/silences');
    assert.deepEqual(initial.body.results, { silences: [], count: 0 });

    const now = Date.now();
    const created = await jsonRequest(server.base, 'POST', '/workbench/overview/alerts/silences', {
      id: 'maintenance',
      ruleId: null,
      startsAt: now - 1000,
      endsAt: now + 60_000,
      reason: 'planned upgrade',
    });
    assert.equal(created.status, 201);
    const createdBody = created.body.results as {
      silence: {
        id: string;
        ruleId: null;
        startsAt: number;
        endsAt: number;
        reason: string;
        createdAt: number;
        createdBy: string;
      };
      count: number;
    };
    assert.equal(createdBody.count, 1);
    assert.equal(createdBody.silence.id, 'maintenance');
    assert.equal(createdBody.silence.ruleId, null);
    assert.equal(createdBody.silence.reason, 'planned upgrade');
    assert.equal(Number.isSafeInteger(createdBody.silence.createdAt), true);
    assert.equal(createdBody.silence.createdBy, 'root@platform');

    const duplicate = await jsonRequest(server.base, 'POST', '/workbench/overview/alerts/silences', {
      id: 'maintenance',
      ruleId: null,
      startsAt: now,
      endsAt: now + 10_000,
      reason: 'duplicate',
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, 'E_VIEW_ALREADY_EXISTS');

    const invalid = await jsonRequest(server.base, 'POST', '/workbench/overview/alerts/silences', {
      id: 'bad-window',
      ruleId: 'errors',
      startsAt: 2000,
      endsAt: 1000,
      reason: 'inverted',
    });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.body.code, 'E_VIEW_BAD_INPUT');

    const listed = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/silences');
    assert.equal((listed.body.results as { count: number }).count, 1);
    assert.deepEqual(
      (listed.body.results as { silences: { id: string }[] }).silences.map((entry) => entry.id),
      ['maintenance'],
    );

    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'always-on',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 1);

    const suppressed = await waitFor('suppressed delivery', async () => {
      const outbox = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxBody;
      return body.counts.suppressed === 1 ? body : null;
    });
    assert.equal(suppressed.entries[0]?.state, 'suppressed');
    assert.equal(suppressed.entries[0]?.attempts, 0);
    assert.equal(suppressed.entries[0]?.nextAttemptAt, null);
    assert.equal(suppressed.entries[0]?.lastAttemptAt, null);
    assert.equal(suppressed.entries[0]?.lastError, null);
    assert.equal(suppressed.entries[0]?.event, 'firing');
    assert.equal(JSON.parse(suppressed.entries[0]!.body).ruleId, 'always-on');
    await delay(60);
    assert.equal(webhook.requests.length, 0);

    const removed = await jsonRequest(
      server.base,
      'DELETE',
      '/workbench/overview/alerts/silences/maintenance',
    );
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.results, { removed: true, silenceId: 'maintenance' });

    const missing = await jsonRequest(
      server.base,
      'DELETE',
      '/workbench/overview/alerts/silences/maintenance',
    );
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'E_VIEW_NOT_FOUND');
    const badId = await jsonRequest(
      server.base,
      'DELETE',
      '/workbench/overview/alerts/silences/BAD',
    );
    assert.equal(badId.status, 422);
    assert.equal(badId.body.code, 'E_VIEW_BAD_INPUT');

    const putSecond = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'always-on',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
        },
        {
          id: 'always-two',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
        },
      ],
    });
    assert.equal(putSecond.status, 200);
    const secondEvaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((secondEvaluation.body.results as { firing: number }).firing, 2);

    const delivered = await waitFor('delivered second alert', async () => {
      const outbox = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxBody;
      return body.counts.delivered === 1 ? body : null;
    });
    assert.deepEqual(delivered.counts, { pending: 0, delivered: 1, dead: 0, suppressed: 1 });
    assert.deepEqual(delivered.entries.map((entry) => entry.deliveryId), ['d1', 'd2']);
    assert.equal(delivered.entries[0]?.state, 'suppressed');
    assert.equal(delivered.entries[1]?.state, 'delivered');
    assert.equal(delivered.entries[1]?.ruleId, 'always-two');
    assert.equal(webhook.requests.length, 1);
    assert.equal(
      JSON.parse(webhook.requests[0]!.body).ruleId,
      'always-two',
    );

    assert.equal(existsSync(join(dir, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE)), true);
    assert.equal(existsSync(join(dir, WORKBENCH_OVERVIEW_ALERT_STATE_FILE)), true);
  } finally {
    await server.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert dead letters can be replayed over HTTP with the same delivery identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-dead-http-'));
  let mode: 'fail' | 'ok' = 'fail';
  const webhook = await startWebhook(() =>
    mode === 'fail' ? { status: 503, body: 'downstream down' } : { status: 200, body: 'ok' },
  );
  const server = await startServer(dir, {
    overviewAlertNotify: {
      url: webhook.url,
      maxAttempts: 1,
      baseDelayMs: 20,
      timeoutMs: 800,
    },
  });
  try {
    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'always-on',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 1);

    const dead = await waitFor('dead delivery', async () => {
      const outbox = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxBody;
      return body.counts.dead === 1 ? body : null;
    });
    assert.equal(dead.entries[0]?.state, 'dead');
    assert.equal(dead.entries[0]?.attempts, 1);
    assert.equal(dead.entries[0]?.lastStatus, 503);
    assert.equal(dead.entries[0]?.lastError, 'webhook responded 503: downstream down');
    assert.equal(dead.entries[0]?.nextAttemptAt, null);
    assert.equal(webhook.requests.length, 1);
    assert.equal(webhook.requests[0]?.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');

    await delay(40);
    const stillDead = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
    assert.equal((stillDead.body.results as OutboxBody).counts.dead, 1);
    assert.equal(webhook.requests.length, 1);

    mode = 'ok';
    const replayResponse = await fetch(
      `${server.base}/workbench/overview/alerts/outbox/d1/replay`,
      {
        method: 'POST',
        headers: { accept: 'application/json', 'x-novadb-principal': 'sre@ops' },
      },
    );
    const replay = {
      status: replayResponse.status,
      body: (await replayResponse.json()) as {
        results?: unknown;
        code?: string;
        message?: string;
      },
    };
    assert.equal(replay.status, 200);
    const replayAudit = await jsonRequest(
      server.base,
      'GET',
      '/workbench/overview/alerts/audit?action=delivery.replayed',
    );
    assert.equal(replayAudit.status, 200);
    const replayAuditResults = replayAudit.body.results as {
      events: Record<string, unknown>[];
      matched: number;
      total: number;
      nextBefore: number | null;
    };
    assert.equal(replayAuditResults.events.length, 1);
    assert.equal(replayAuditResults.events[0]!.receiver, 'default');
    assert.equal(replayAuditResults.events[0]!.format, 'json');
    assert.equal(replayAuditResults.events[0]!.actor, 'sre@ops');
    assert.deepEqual(replayAuditResults.events[0]!.changedFields, []);
    assert.equal(replayAuditResults.events[0]!.expiresAt, null);
    assert.equal(replayAuditResults.matched, 1);
    assert.equal(replayAuditResults.total, 1);
    const replayed = (replay.body.results as { entry: DeliveryEntryBody }).entry;
    assert.equal(replayed.state, 'pending');
    assert.equal(replayed.attempts, 0);
    assert.equal(replayed.lastError, null);
    assert.equal(replayed.deliveredAt, null);

    const delivered = await waitFor('replayed delivery', async () => {
      const outbox = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = outbox.body.results as OutboxBody;
      return body.counts.delivered === 1 ? body : null;
    });
    assert.equal(delivered.entries[0]?.state, 'delivered');
    assert.equal(delivered.entries[0]?.attempts, 1);
    assert.equal(delivered.entries[0]?.lastStatus, 200);
    assert.equal(webhook.requests.length, 2);
    assert.equal(webhook.requests[1]?.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
    assert.equal(webhook.requests[1]?.body, webhook.requests[0]?.body);

    const replayAgain = await jsonRequest(server.base, 'POST', '/workbench/overview/alerts/outbox/d1/replay');
    assert.equal(replayAgain.status, 422);
    assert.equal(replayAgain.body.code, 'E_VIEW_BAD_INPUT');
  } finally {
    await server.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('workbench overview alert routes deliver to matching receivers with per-receiver credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-routed-http-'));
  const opsHook = await startWebhook(() => ({ status: 202, body: 'ops accepted' }));
  const defaultHook = await startWebhook(() => ({ status: 200, body: 'default accepted' }));
  const server = await startServer(dir, {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: defaultHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
        {
          name: 'ops',
          url: opsHook.url,
          token: 'ops-token',
          secret: 'ops-secret',
          maxAttempts: 2,
          baseDelayMs: 20,
          timeoutMs: 800,
        },
      ],
      routes: [
        { receiver: 'ops', severity: 'critical' },
        { receiver: 'default', severity: 'warning' },
      ],
    },
  });
  try {
    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'crit-rule',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'critical',
        },
        {
          id: 'warn-rule',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'warning',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 2);

    const opsRequest = await waitFor('routed ops webhook', () =>
      Promise.resolve(opsHook.requests[0] ?? null),
    );
    assert.equal(JSON.parse(opsRequest.body).ruleId, 'crit-rule');
    assert.equal(JSON.parse(opsRequest.body).event, 'firing');
    assert.equal(opsRequest.headers['authorization'], 'Bearer ops-token');
    assert.equal(
      opsRequest.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER],
      `sha256=${createHmac('sha256', 'ops-secret').update(opsRequest.body).digest('hex')}`,
    );

    const defaultRequest = await waitFor('routed default webhook', () =>
      Promise.resolve(defaultHook.requests[0] ?? null),
    );
    assert.equal(JSON.parse(defaultRequest.body).ruleId, 'warn-rule');
    assert.equal(defaultRequest.headers['authorization'], undefined);
    assert.equal(defaultRequest.headers[WORKBENCH_OVERVIEW_ALERT_SIGNATURE_HEADER], undefined);

    const outbox = await waitFor('routed entries delivered', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = response.body.results as OutboxBody;
      return body.counts.delivered === 2 ? body : null;
    });
    assert.deepEqual(
      outbox.entries.map((entry) => [entry.deliveryId, entry.ruleId, entry.receiver, entry.suppressedBy]),
      [
        ['d1', 'crit-rule', 'ops', null],
        ['d2', 'warn-rule', 'default', null],
      ],
    );
    assert.equal(opsHook.requests.length, 1);
    assert.equal(defaultHook.requests.length, 1);
  } finally {
    await server.server.close();
    await defaultHook.close();
    await opsHook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert routes and silences evaluate label matchers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-matcher-http-'));
  const defaultHook = await startWebhook(() => ({ status: 200, body: 'default accepted' }));
  const opsHook = await startWebhook(() => ({ status: 202, body: 'ops accepted' }));
  const server = await startServer(dir, {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: defaultHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
        { name: 'ops', url: opsHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
      ],
      routes: [
        {
          receiver: 'ops',
          matchers: [{ label: 'metric', operator: '=~', value: 'queries\\..*' }],
        },
      ],
    },
  });
  try {
    const now = Date.now();
    const silence = await jsonRequest(server.base, 'POST', '/workbench/overview/alerts/silences', {
      id: 'critical-only',
      ruleId: null,
      matchers: [{ label: 'severity', operator: '=', value: 'critical' }],
      startsAt: now - 1_000,
      endsAt: now + 60_000,
      reason: 'critical window',
    });
    assert.equal(silence.status, 201);
    assert.deepEqual(
      (silence.body.results as { silence: { matchers: unknown[] } }).silence.matchers,
      [{ label: 'severity', operator: '=', value: 'critical' }],
    );

    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'errors-critical',
          metric: 'queries.errors',
          comparator: 'gte',
          threshold: 0,
          severity: 'critical',
        },
        {
          id: 'errors-warning',
          metric: 'queries.errors',
          comparator: 'gte',
          threshold: 0,
          severity: 'warning',
        },
        {
          id: 'requests-critical',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'critical',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 3);

    const outbox = await waitFor('matched outbox entries', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = response.body.results as OutboxBody;
      return body.counts.delivered === 1 && body.counts.suppressed === 2 ? body : null;
    });
    assert.deepEqual(
      outbox.entries.map((entry) => [
        entry.ruleId,
        entry.receiver,
        entry.state,
        entry.suppressedBy,
      ]),
      [
        ['errors-critical', 'ops', 'suppressed', 'silence'],
        ['errors-warning', 'ops', 'delivered', null],
        ['requests-critical', 'default', 'suppressed', 'silence'],
      ],
    );
    assert.equal(opsHook.requests.length, 1);
    assert.equal(JSON.parse(opsHook.requests[0]!.body).ruleId, 'errors-warning');
    assert.equal(defaultHook.requests.length, 0);
  } finally {
    await server.server.close();
    await defaultHook.close();
    await opsHook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert inhibitions suppress target firing events and keep resolved events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-inhibit-http-'));
  const webhook = await startWebhook(() => ({ status: 200, body: 'ok' }));
  const server = await startServer(dir, {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: webhook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
      ],
      inhibitions: [{ sourceRuleId: 'source-down', targetRuleId: 'target-errors' }],
    },
  });
  try {
    const overview = await jsonRequest(server.base, 'GET', '/workbench/overview');
    const total = (overview.body.results as { requests: { total: number } }).requests.total;
    const threshold = total + 20;
    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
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
          metric: 'requests.total',
          comparator: 'lt',
          threshold,
          severity: 'warning',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 2);

    const suppressedOutbox = await waitFor('inhibited outbox', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = response.body.results as OutboxBody;
      return body.counts.delivered === 1 && body.counts.suppressed === 1 ? body : null;
    });
    assert.deepEqual(
      suppressedOutbox.entries.map((entry) => [
        entry.deliveryId,
        entry.ruleId,
        entry.event,
        entry.state,
        entry.suppressedBy,
      ]),
      [
        ['d1', 'source-down', 'firing', 'delivered', null],
        ['d2', 'target-errors', 'firing', 'suppressed', 'inhibition'],
      ],
    );
    assert.equal(webhook.requests.length, 1);
    assert.equal(JSON.parse(webhook.requests[0]!.body).ruleId, 'source-down');

    await waitFor('requests to cross the threshold', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview');
      const current = (response.body.results as { requests: { total: number } }).requests.total;
      return current >= threshold ? true : null;
    });
    const resolved = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    const resolvedReport = resolved.body.results as {
      firing: number;
      alerts: { id: string; state: string }[];
    };
    assert.equal(resolvedReport.firing, 1);
    assert.deepEqual(
      resolvedReport.alerts.map((alert) => [alert.id, alert.state]),
      [
        ['source-down', 'firing'],
        ['target-errors', 'inactive'],
      ],
    );

    const resolvedRequest = await waitFor('resolved target webhook', () =>
      Promise.resolve(webhook.requests[1] ?? null),
    );
    const resolvedPayload = JSON.parse(resolvedRequest.body) as {
      event: string;
      ruleId: string;
      firing: boolean;
    };
    assert.equal(resolvedPayload.ruleId, 'target-errors');
    assert.equal(resolvedPayload.event, 'resolved');
    assert.equal(resolvedPayload.firing, false);

    const finalOutbox = await waitFor('three settled entries', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = response.body.results as OutboxBody;
      return body.counts.delivered === 2 && body.counts.suppressed === 1 ? body : null;
    });
    assert.deepEqual(
      finalOutbox.entries.map((entry) => [entry.deliveryId, entry.ruleId, entry.event, entry.state, entry.suppressedBy]),
      [
        ['d1', 'source-down', 'firing', 'delivered', null],
        ['d2', 'target-errors', 'firing', 'suppressed', 'inhibition'],
        ['d3', 'target-errors', 'resolved', 'delivered', null],
      ],
    );
  } finally {
    await server.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert receivers repeat sustained firing notifications by interval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-repeat-http-'));
  const webhook = await startWebhook(() => ({ status: 200, body: 'ok' }));
  const server = await startServer(dir, {
    overviewAlertNotify: {
      receivers: [
        {
          name: 'default',
          url: webhook.url,
          maxAttempts: 1,
          baseDelayMs: 20,
          timeoutMs: 800,
          repeatIntervalMs: 80,
        },
      ],
    },
  });
  try {
    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'always-on',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'critical',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 1);

    const first = await waitFor('first firing webhook', () =>
      Promise.resolve(webhook.requests[0] ?? null),
    );
    assert.equal(first.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
    assert.equal(first.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
    const afterFirst = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
    assert.equal((afterFirst.body.results as OutboxBody).entries.length, 1);

    await waitFor('repeat firing webhook', async () => {
      await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
      const firing = webhook.requests.filter(
        (request) => request.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER] === 'firing',
      );
      return firing.length >= 2 ? firing[1]! : null;
    }, 5_000);
    const firingRequests = webhook.requests.filter(
      (request) => request.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER] === 'firing',
    );
    assert.equal(firingRequests[0]?.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
    assert.equal(firingRequests[1]?.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd2');
    assert.notEqual(firingRequests[0]?.body, firingRequests[1]?.body);
    assert.equal(JSON.parse(firingRequests[1]!.body).event, 'firing');
    assert.equal(JSON.parse(firingRequests[1]!.body).ruleId, 'always-on');
    assert.equal(JSON.parse(firingRequests[1]!.body).value >= 0, true);

    const repeatOutbox = await waitFor('repeated entries delivered', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = response.body.results as OutboxBody;
      return body.counts.delivered >= 2 ? body : null;
    }, 5_000);
    assert.equal(repeatOutbox.entries[0]?.deliveryId, 'd1');
    assert.equal(repeatOutbox.entries[1]?.deliveryId, 'd2');
    assert.equal(repeatOutbox.entries[0]?.receiver, 'default');
    assert.equal(repeatOutbox.entries[1]?.receiver, 'default');
  } finally {
    await server.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert repeat re-notifies a sustained firing rule after the outbox ledger is gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-repeat-restart-'));
  const webhook = await startWebhook(() => ({ status: 200, body: 'ok' }));
  const options = {
    overviewAlertNotify: {
      receivers: [
        {
          name: 'default',
          url: webhook.url,
          maxAttempts: 1,
          baseDelayMs: 20,
          timeoutMs: 800,
          repeatIntervalMs: 80,
        },
      ],
    },
  };
  try {
    const first = await startServer(dir, options);
    try {
      const put = await jsonRequest(first.base, 'PUT', '/workbench/overview/alerts', {
        rules: [
          {
            id: 'always-on',
            metric: 'requests.total',
            comparator: 'gte',
            threshold: 0,
            severity: 'warning',
          },
        ],
      });
      assert.equal(put.status, 200);
      const evaluation = await jsonRequest(first.base, 'GET', '/workbench/overview/alerts');
      assert.equal((evaluation.body.results as { firing: number }).firing, 1);
      await waitFor('first firing webhook', () => Promise.resolve(webhook.requests[0] ?? null));
    } finally {
      await first.server.close();
    }
    assert.equal(webhook.requests.length, 1);
    rmSync(join(dir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE));

    const second = await startServer(dir, options);
    try {
      const evaluation = await jsonRequest(second.base, 'GET', '/workbench/overview/alerts');
      const report = evaluation.body.results as {
        firing: number;
        transitions: unknown[];
      };
      assert.equal(report.firing, 1);
      assert.deepEqual(report.transitions, []);
      const repeatRequest = await waitFor('repeat after ledger loss', () =>
        Promise.resolve(webhook.requests[1] ?? null),
      );
      assert.equal(repeatRequest.headers[WORKBENCH_OVERVIEW_ALERT_EVENT_HEADER], 'firing');
      assert.equal(repeatRequest.headers[WORKBENCH_OVERVIEW_ALERT_DELIVERY_HEADER], 'd1');
      assert.equal(JSON.parse(repeatRequest.body).ruleId, 'always-on');
      const outbox = await waitFor('renotified entry delivered', async () => {
        const response = await jsonRequest(second.base, 'GET', '/workbench/overview/alerts/outbox');
        const body = response.body.results as OutboxBody;
        return body.counts.delivered === 1 ? body : null;
      });
      assert.equal(outbox.entries.length, 1);
      assert.equal(outbox.entries[0]?.event, 'firing');
      assert.equal(outbox.entries[0]?.receiver, 'default');
    } finally {
      await second.server.close();
    }
  } finally {
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert routes continue to later routes only when continue is true', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-continue-http-'));
  const opsHook = await startWebhook(() => ({ status: 202, body: 'ops accepted' }));
  const pagerHook = await startWebhook(() => ({ status: 200, body: 'pager accepted' }));
  const defaultHook = await startWebhook(() => ({ status: 200, body: 'default accepted' }));
  const server = await startServer(dir, {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: defaultHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
        { name: 'ops', url: opsHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
        { name: 'pager', url: pagerHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
      ],
      routes: [
        { receiver: 'ops', severity: 'critical', continue: true },
        { receiver: 'pager', severity: 'critical' },
        { receiver: 'ops', severity: 'warning' },
      ],
    },
  });
  try {
    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'crit-rule',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'critical',
        },
        {
          id: 'warn-rule',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'warning',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 2);

    const outbox = await waitFor('continued deliveries settled', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = response.body.results as OutboxBody;
      return body.counts.delivered === 3 ? body : null;
    });
    assert.deepEqual(
      outbox.entries.map((entry) => [entry.ruleId, entry.receiver, entry.suppressedBy]),
      [
        ['crit-rule', 'ops', null],
        ['crit-rule', 'pager', null],
        ['warn-rule', 'ops', null],
      ],
    );
    assert.equal(opsHook.requests.length, 2);
    assert.equal(pagerHook.requests.length, 1);
    assert.equal(JSON.parse(pagerHook.requests[0]!.body).ruleId, 'crit-rule');
    assert.equal(defaultHook.requests.length, 0);
  } finally {
    await server.server.close();
    await defaultHook.close();
    await pagerHook.close();
    await opsHook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert label-matcher inhibitions suppress warnings sharing the same metric', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-matcher-inhibit-http-'));
  const webhook = await startWebhook(() => ({ status: 200, body: 'ok' }));
  const server = await startServer(dir, {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: webhook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
      ],
      inhibitions: [
        {
          sourceMatchers: [{ label: 'severity', operator: '=', value: 'critical' }],
          targetMatchers: [{ label: 'severity', operator: '=', value: 'warning' }],
          equalLabels: ['metric'],
        },
      ],
    },
  });
  try {
    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'crit-errors',
          metric: 'queries.errors',
          comparator: 'gte',
          threshold: 0,
          severity: 'critical',
        },
        {
          id: 'warn-errors',
          metric: 'queries.errors',
          comparator: 'gte',
          threshold: 0,
          severity: 'warning',
        },
        {
          id: 'warn-requests',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'warning',
        },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 3);

    const outbox = await waitFor('matcher inhibition outbox', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = response.body.results as OutboxBody;
      return body.counts.delivered === 2 && body.counts.suppressed === 1 ? body : null;
    });
    assert.deepEqual(
      outbox.entries.map((entry) => [entry.ruleId, entry.state, entry.suppressedBy]),
      [
        ['crit-errors', 'delivered', null],
        ['warn-errors', 'suppressed', 'inhibition'],
        ['warn-requests', 'delivered', null],
      ],
    );
    assert.equal(webhook.requests.length, 2);
    assert.deepEqual(
      webhook.requests.map((request) => JSON.parse(request.body).ruleId).sort(),
      ['crit-errors', 'warn-requests'],
    );
  } finally {
    await server.server.close();
    await webhook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview alert nested routes dispatch children before parent fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-nested-http-'));
  const defaultHook = await startWebhook(() => ({ status: 200, body: 'default' }));
  const opsHook = await startWebhook(() => ({ status: 200, body: 'ops' }));
  const pagerHook = await startWebhook(() => ({ status: 200, body: 'pager' }));
  const server = await startServer(dir, {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: defaultHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
        { name: 'ops', url: opsHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
        { name: 'pager', url: pagerHook.url, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
      ],
      routes: [
        {
          severity: 'critical',
          receiver: 'default',
          children: [
            { receiver: 'ops', ruleId: 'crit-errors' },
            {
              receiver: 'pager',
              matchers: [{ label: 'metric', operator: '=', value: 'requests.total' }],
            },
          ],
        },
        {
          severity: 'warning',
          children: [{ receiver: 'ops', ruleId: 'warn-errors' }],
        },
      ],
    },
  });
  try {
    const put = await jsonRequest(server.base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        { id: 'crit-errors', metric: 'queries.errors', comparator: 'gte', threshold: 0, severity: 'critical' },
        { id: 'crit-requests', metric: 'requests.total', comparator: 'gte', threshold: 0, severity: 'critical' },
        { id: 'warn-errors', metric: 'queries.errors', comparator: 'gte', threshold: 0, severity: 'warning' },
        { id: 'warn-other', metric: 'requests.total', comparator: 'gte', threshold: 0, severity: 'warning' },
      ],
    });
    assert.equal(put.status, 200);
    const evaluation = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 4);

    const outbox = await waitFor('nested route deliveries settled', async () => {
      const response = await jsonRequest(server.base, 'GET', '/workbench/overview/alerts/outbox');
      const body = response.body.results as OutboxBody;
      return body.counts.delivered === 4 ? body : null;
    });
    const deliveredByRule = new Map(
      outbox.entries.map((entry) => [entry.ruleId, entry.receiver]),
    );
    assert.deepEqual(
      [...deliveredByRule.entries()],
      [
        ['crit-errors', 'ops'],
        ['crit-requests', 'pager'],
        ['warn-errors', 'ops'],
        ['warn-other', 'default'],
      ],
    );
    assert.equal(opsHook.requests.length, 2);
    assert.equal(pagerHook.requests.length, 1);
    assert.equal(defaultHook.requests.length, 1);
    assert.deepEqual(
      opsHook.requests.map((request) => JSON.parse(request.body).ruleId).sort(),
      ['crit-errors', 'warn-errors'],
    );
    assert.equal(JSON.parse(pagerHook.requests[0]!.body).ruleId, 'crit-requests');
    assert.equal(JSON.parse(defaultHook.requests[0]!.body).ruleId, 'warn-other');
  } finally {
    await server.server.close();
    await defaultHook.close();
    await pagerHook.close();
    await opsHook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
