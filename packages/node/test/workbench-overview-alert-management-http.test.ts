import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE,
  WORKBENCH_OVERVIEW_ALERT_SILENCES_SCHEMA,
} from '../src/http/workbench-overview-alert-silences.ts';
import { parseWorkbenchOverviewAlertSilenceRoles } from '../src/http/workbench-overview-alert-silence-roles.ts';

async function startServer(
  dir: string,
  options: Parameters<typeof createNovaServer>[1] = {},
): Promise<{ base: string; close: () => Promise<void> }> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close() {
      await server.close();
    },
  };
}

async function request(
  base: string,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; text: string; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

test('overview alert receivers report a sanitized inventory without secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receivers-'));
  const plain = await startServer(dir);
  try {
    const empty = await request(plain.base, 'GET', '/workbench/overview/alerts/receivers');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.results, null);
  } finally {
    await plain.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const second = mkdtempSync(join(tmpdir(), 'novadb-alert-receivers-'));
  const server = await startServer(second, {
    overviewAlertNotify: {
      receivers: [
        {
          name: 'default',
          url: 'https://hooks.example.test/notify?token=query-secret',
          token: 'bearer-secret',
          secret: 'hmac-secret',
          maxAttempts: 2,
          baseDelayMs: 50,
          retryJitterMs: 10,
          repeatIntervalMs: 60000,
        },
        {
          name: 'ops',
          url: 'http://127.0.0.1:9/alerts',
          format: 'slack',
          timeoutMs: 900,
        },
      ],
      routes: [
        {
          receiver: 'default',
          ruleId: null,
          severity: 'critical',
          children: [{ receiver: 'ops', ruleId: 'errors' }],
        },
      ],
      inhibitions: [{ sourceRuleId: 'source-down', targetRuleId: 'target-errors' }],
      groupBy: ['alertname'],
      groupWaitMs: 100,
      groupIntervalMs: 200,
      repeatIntervalMs: 300,
    },
  });
  try {
    const listed = await request(server.base, 'GET', '/workbench/overview/alerts/receivers');
    assert.equal(listed.status, 200);
    for (const secret of ['bearer-secret', 'hmac-secret', 'query-secret']) {
      assert.equal(listed.text.includes(secret), false, secret);
    }
    const results = listed.body.results as {
      receivers: {
        name: string;
        endpoint: string;
        format: string;
        timeoutMs: number;
        maxAttempts: number;
        baseDelayMs: number;
        retryJitterMs: number;
        repeatIntervalMs: number;
        authenticated: boolean;
        signed: boolean;
      }[];
      receiverCount: number;
      routeCount: number;
      inhibitionCount: number;
      grouping: { groupBy: string[]; groupWaitMs: number; groupIntervalMs: number; repeatIntervalMs: number };
    };
    assert.equal(results.receiverCount, 2);
    assert.equal(results.routeCount, 2);
    assert.equal(results.inhibitionCount, 1);
    assert.deepEqual(results.grouping, {
      groupBy: ['alertname'],
      groupWaitMs: 100,
      groupIntervalMs: 200,
      repeatIntervalMs: 300,
    });
    assert.deepEqual(results.receivers[0], {
      name: 'default',
      endpoint: 'https://hooks.example.test/notify',
      format: 'json',
      timeoutMs: 5000,
      maxAttempts: 2,
      baseDelayMs: 50,
      retryJitterMs: 10,
      repeatIntervalMs: 60000,
      authenticated: true,
      signed: true,
    });
    assert.deepEqual(results.receivers[1], {
      name: 'ops',
      endpoint: 'http://127.0.0.1:9/alerts',
      format: 'slack',
      timeoutMs: 900,
      maxAttempts: 5,
      baseDelayMs: 1000,
      retryJitterMs: 0,
      repeatIntervalMs: 0,
      authenticated: false,
      signed: false,
    });
  } finally {
    await server.close();
    rmSync(second, { recursive: true, force: true });
  }
});

test('overview alert silence mutations require configured roles and record the creator', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silence-rbac-'));
  const server = await startServer(dir, {
    overviewAlertSilenceRoles: ['alert-admin'],
  });
  try {
    const now = Date.now();
    const body = {
      id: 'maintenance',
      ruleId: 'errors',
      startsAt: now - 1000,
      endsAt: now + 60_000,
      reason: 'role scoped window',
    };
    const forbidden = (result: { status: number; body: Record<string, unknown> }): void => {
      assert.equal(result.status, 403);
      assert.equal(result.body.code, 'E_VIEW_FORBIDDEN');
    };

    forbidden(await request(server.base, 'POST', '/workbench/overview/alerts/silences', { body }));
    forbidden(
      await request(server.base, 'POST', '/workbench/overview/alerts/silences', {
        body,
        headers: { 'x-novadb-roles': 'viewer', 'x-novadb-principal': 'alice@ops' },
      }),
    );

    const created = await request(server.base, 'POST', '/workbench/overview/alerts/silences', {
      body,
      headers: { 'x-novadb-roles': 'viewer, alert-admin', 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(created.status, 201);
    const results = created.body.results as {
      silence: { id: string; createdBy: string };
      silences: { id: string; createdBy: string }[];
      count: number;
    };
    assert.equal(results.count, 1);
    assert.equal(results.silence.createdBy, 'alice@ops');
    assert.equal(results.silences[0]?.createdBy, 'alice@ops');

    const stored = JSON.parse(
      readFileSync(join(dir, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE), 'utf8'),
    ) as { schema: number; silences: { createdBy: string }[] };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_SILENCES_SCHEMA);
    assert.equal(stored.silences[0]?.createdBy, 'alice@ops');

    const listed = await request(server.base, 'GET', '/workbench/overview/alerts/silences');
    assert.equal(listed.status, 200);
    assert.equal(
      (listed.body.results as { silences: { createdBy: string }[] }).silences[0]?.createdBy,
      'alice@ops',
    );

    forbidden(
      await request(server.base, 'DELETE', '/workbench/overview/alerts/silences/maintenance', {
        headers: { 'x-novadb-roles': 'viewer', 'x-novadb-principal': 'bob@ops' },
      }),
    );
    const stillListed = await request(server.base, 'GET', '/workbench/overview/alerts/silences');
    assert.equal((stillListed.body.results as { count: number }).count, 1);

    const removed = await request(
      server.base,
      'DELETE',
      '/workbench/overview/alerts/silences/maintenance',
      { headers: { 'x-novadb-roles': 'alert-admin', 'x-novadb-principal': 'bob@ops' } },
    );
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.results, { removed: true, silenceId: 'maintenance' });
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseWorkbenchOverviewAlertSilenceRoles validates role lists at startup', () => {
  assert.equal(parseWorkbenchOverviewAlertSilenceRoles(undefined), null);
  const parsed = parseWorkbenchOverviewAlertSilenceRoles(['alert-admin', 'sre.oncall:1']);
  assert.deepEqual(parsed, ['alert-admin', 'sre.oncall:1']);
  assert.equal(Object.isFrozen(parsed), true);

  const rejected: unknown[] = [
    'alert-admin',
    [],
    Array.from({ length: 9 }, (_, index) => `role-${index}`),
    [5],
    [''],
    [' leading'],
    ['a'.repeat(65)],
    ['bad role'],
    ['dup', 'dup'],
  ];
  for (const value of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertSilenceRoles(value),
      (error: unknown) => error instanceof ConfigError && error.path.startsWith('overviewAlertSilenceRoles'),
      JSON.stringify(value),
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silence-roles-config-'));
  try {
    const config = parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () => createNovaServer(config, { overviewAlertSilenceRoles: [] }),
      (error: unknown) => error instanceof ConfigError && error.path === 'overviewAlertSilenceRoles',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
