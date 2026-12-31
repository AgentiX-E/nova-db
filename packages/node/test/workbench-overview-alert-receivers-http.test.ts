import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE,
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA,
} from '../src/http/workbench-overview-alert-receivers.ts';
import { parseWorkbenchOverviewAlertRoles } from '../src/http/workbench-overview-alert-silence-roles.ts';
import { WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE } from '../src/http/workbench-overview-alert-silences.ts';

interface CapturedRequest {
  method: string;
  url: string;
  body: string;
}

async function startWebhook() {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', body });
      res.statusCode = 200;
      res.end('ok');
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  label: string,
  check: () => Promise<T | null> | T | null,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(15);
  }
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

async function request(
  base: string,
  method: string,
  path: string,
  input?: unknown,
): Promise<{ status: number; text: string; body: Record<string, unknown> }> {
  const isOptions =
    typeof input === 'object' &&
    input !== null &&
    ('body' in input || 'headers' in input || 'principal' in input);
  const options = isOptions
    ? (input as { body?: unknown; headers?: Record<string, string>; principal?: string })
    : input === undefined
      ? {}
      : { body: input };
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...options.headers,
    ...(options.principal === undefined ? {} : { 'x-novadb-principal': options.principal }),
  };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

interface ManagementBody {
  receivers: { name: string; endpoint: string; format: string; authenticated: boolean; signed: boolean }[];
  receiverCount: number;
  routeCount: number;
  inhibitionCount: number;
  grouping: { groupBy: string[] };
}

test('runtime receivers can be created, replaced and removed over HTTP and persist across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receivers-http-'));
  const firstHook = await startWebhook();
  const secondHook = await startWebhook();
  let server = await startServer(dir, {
    overviewAlertNotify: {
      url: firstHook.url,
      maxAttempts: 1,
      timeoutMs: 2000,
    },
  });
  try {
    const initial = await request(server.base, 'GET', '/workbench/overview/alerts/receivers');
    assert.equal(initial.status, 200);
    const initialManagement = initial.body.results as ManagementBody;
    assert.equal(initialManagement.receiverCount, 1);
    assert.equal(initialManagement.receivers[0]?.name, 'default');
    assert.equal(initialManagement.receivers[0]?.endpoint, firstHook.url);

    const created = await request(server.base, 'POST', '/workbench/overview/alerts/receivers', {
      name: 'pager',
      url: secondHook.url,
      token: 'pager-bearer-secret',
      secret: 'pager-hmac-secret',
      format: 'slack',
      maxAttempts: 1,
      timeoutMs: 2000,
    });
    assert.equal(created.status, 201);
    assert.equal(created.text.includes('pager-bearer-secret'), false);
    assert.equal(created.text.includes('pager-hmac-secret'), false);
    const createdResults = created.body.results as {
      receiver: {
        name: string;
        endpoint: string;
        format: string;
        authenticated: boolean;
        signed: boolean;
      };
      management: ManagementBody;
    };
    assert.equal(createdResults.receiver.name, 'pager');
    assert.equal(createdResults.receiver.endpoint, secondHook.url);
    assert.equal(createdResults.receiver.format, 'slack');
    assert.equal(createdResults.receiver.authenticated, true);
    assert.equal(createdResults.receiver.signed, true);
    assert.equal(createdResults.management.receiverCount, 2);
    assert.deepEqual(
      createdResults.management.receivers.map((receiver) => receiver.name),
      ['default', 'pager'],
    );

    const filePath = join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      receivers: { name: string; token?: string; secret?: string }[];
    };
    assert.equal(stored.schema, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA);
    assert.equal(stored.receivers[1]?.token, 'pager-bearer-secret');
    assert.equal(stored.receivers[1]?.secret, 'pager-hmac-secret');
    const storedFiles = readdirSync(dir);
    assert.equal(storedFiles.includes(WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE), true);
    assert.equal(storedFiles.some((name) => name.endsWith('.tmp')), false);

    const duplicate = await request(server.base, 'POST', '/workbench/overview/alerts/receivers', {
      name: 'pager',
      url: secondHook.url,
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, 'E_VIEW_ALREADY_EXISTS');

    const badBody = await request(server.base, 'POST', '/workbench/overview/alerts/receivers', {
      name: 'bad',
      url: 'ftp://not-http.test/hook',
    });
    assert.equal(badBody.status, 422);
    assert.equal(badBody.body.code, 'E_VIEW_BAD_INPUT');

    const replaced = await request(server.base, 'PUT', '/workbench/overview/alerts/receivers/pager', {
      url: secondHook.url,
    });
    assert.equal(replaced.status, 200);
    const replacedResults = replaced.body.results as {
      receiver: { endpoint: string; format: string; authenticated: boolean; signed: boolean };
      management: ManagementBody;
    };
    assert.equal(replacedResults.receiver.endpoint, secondHook.url);
    assert.equal(replacedResults.receiver.format, 'json');
    assert.equal(replacedResults.receiver.authenticated, false);
    assert.equal(replacedResults.receiver.signed, false);
    const storedAfterReplace = JSON.parse(readFileSync(filePath, 'utf8')) as {
      receivers: Record<string, unknown>[];
    };
    assert.equal('token' in storedAfterReplace.receivers[1]!, false);
    assert.equal('secret' in storedAfterReplace.receivers[1]!, false);

    const missingReplace = await request(server.base, 'PUT', '/workbench/overview/alerts/receivers/missing', {
      url: firstHook.url,
    });
    assert.equal(missingReplace.status, 404);
    assert.equal(missingReplace.body.code, 'E_VIEW_NOT_FOUND');
    const badName = await request(server.base, 'PUT', '/workbench/overview/alerts/receivers/BAD', {
      url: firstHook.url,
    });
    assert.equal(badName.status, 422);
    const mismatchName = await request(server.base, 'PUT', '/workbench/overview/alerts/receivers/pager', {
      name: 'other',
      url: firstHook.url,
    });
    assert.equal(mismatchName.status, 422);
    const invalidReplace = await request(server.base, 'PUT', '/workbench/overview/alerts/receivers/pager', {
      url: firstHook.url,
      timeoutMs: 1,
    });
    assert.equal(invalidReplace.status, 422);

    const putRules = await request(server.base, 'PUT', '/workbench/overview/alerts', {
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
    assert.equal(putRules.status, 200);
    const evaluation = await request(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal((evaluation.body.results as { firing: number }).firing, 1);
    await waitFor('both receivers delivered', () =>
      firstHook.requests.length >= 1 && secondHook.requests.length >= 1 ? true : null,
    );
    // Both the default receiver and the runtime-created pager receiver got the firing event.
    assert.equal(firstHook.requests.length, 1);
    assert.equal(secondHook.requests.length, 1);
    const delivered = JSON.parse(secondHook.requests[0]!.body) as { event: string; ruleId: string };
    assert.equal(delivered.event, 'firing');
    assert.equal(delivered.ruleId, 'always-on');

    await server.server.close();
    server = await startServer(dir, {
      overviewAlertNotify: {
        url: firstHook.url,
        maxAttempts: 1,
        timeoutMs: 2000,
      },
    });
    const restored = await request(server.base, 'GET', '/workbench/overview/alerts/receivers');
    assert.equal(restored.status, 200);
    const restoredManagement = restored.body.results as ManagementBody;
    assert.deepEqual(
      restoredManagement.receivers.map((receiver) => [receiver.name, receiver.endpoint]),
      [
        ['default', firstHook.url],
        ['pager', secondHook.url],
      ],
    );

    const removed = await request(server.base, 'DELETE', '/workbench/overview/alerts/receivers/pager');
    assert.equal(removed.status, 200);
    const removedResults = removed.body.results as {
      removed: boolean;
      name: string;
      management: ManagementBody;
    };
    assert.equal(removedResults.removed, true);
    assert.equal(removedResults.name, 'pager');
    assert.equal(removedResults.management.receiverCount, 1);
    const again = await request(server.base, 'DELETE', '/workbench/overview/alerts/receivers/pager');
    assert.equal(again.status, 404);
    const badDelete = await request(server.base, 'DELETE', '/workbench/overview/alerts/receivers/BAD');
    assert.equal(badDelete.status, 422);
    const queryDelete = await request(server.base, 'DELETE', '/workbench/overview/alerts/receivers/pager?force=1');
    assert.equal(queryDelete.status, 400);
  } finally {
    await server.server.close();
    await firstHook.close();
    await secondHook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('routed receivers reject removal with 409 and receiver/read roles gate HTTP operations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receiver-roles-'));
  const hook = await startWebhook();
  const server = await startServer(dir, {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: hook.url, maxAttempts: 1 },
        { name: 'ops', url: hook.url, maxAttempts: 1 },
      ],
      routes: [
        { receiver: 'ops', ruleId: 'errors' },
        { receiver: 'default', severity: 'critical' },
      ],
    },
    overviewAlertReceiverRoles: ['alert-admin'],
    overviewAlertReadRoles: ['alert-viewer'],
  });
  try {
    const admin = { 'x-novadb-roles': 'alert-admin' };
    const viewer = { 'x-novadb-roles': 'alert-viewer' };

    const unread = await request(server.base, 'GET', '/workbench/overview/alerts/receivers');
    assert.equal(unread.status, 403);
    assert.equal(unread.body.code, 'E_VIEW_FORBIDDEN');
    const unreadAlerts = await request(server.base, 'GET', '/workbench/overview/alerts');
    assert.equal(unreadAlerts.status, 403);
    const unreadOutbox = await request(server.base, 'GET', '/workbench/overview/alerts/outbox');
    assert.equal(unreadOutbox.status, 403);
    const unreadReplay = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/outbox/d1/replay',
    );
    assert.equal(unreadReplay.status, 403);
    const unreadSilences = await request(server.base, 'GET', '/workbench/overview/alerts/silences');
    assert.equal(unreadSilences.status, 403);

    const readable = await request(server.base, 'GET', '/workbench/overview/alerts/receivers', {
      headers: viewer,
    });
    assert.equal(readable.status, 200);
    const readableOutbox = await request(server.base, 'GET', '/workbench/overview/alerts/outbox', {
      headers: viewer,
    });
    assert.equal(readableOutbox.status, 200);
    const readableReplay = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/outbox/d1/replay',
      { headers: viewer },
    );
    assert.equal(readableReplay.status, 404);

    const noRoleCreate = await request(server.base, 'POST', '/workbench/overview/alerts/receivers', {
      name: 'pager',
      url: hook.url,
    });
    assert.equal(noRoleCreate.status, 403);
    const noRoleReplace = await request(
      server.base,
      'PUT',
      '/workbench/overview/alerts/receivers/ops',
      { body: { url: hook.url } },
    );
    assert.equal(noRoleReplace.status, 403);
    const noRoleDelete = await request(
      server.base,
      'DELETE',
      '/workbench/overview/alerts/receivers/ops',
    );
    assert.equal(noRoleDelete.status, 403);

    // A receiver referenced by the static route tree cannot be removed.
    const referenced = await request(server.base, 'DELETE', '/workbench/overview/alerts/receivers/ops', {
      headers: admin,
    });
    assert.equal(referenced.status, 409);
    assert.equal(referenced.body.code, 'E_VIEW_REFERENCED');
    const referencedDefault = await request(
      server.base,
      'DELETE',
      '/workbench/overview/alerts/receivers/default',
      { headers: admin },
    );
    assert.equal(referencedDefault.status, 409);

    const created = await request(server.base, 'POST', '/workbench/overview/alerts/receivers', {
      headers: admin,
      body: { name: 'pager', url: hook.url },
    });
    assert.equal(created.status, 201);
    const removed = await request(server.base, 'DELETE', '/workbench/overview/alerts/receivers/pager', {
      headers: admin,
    });
    assert.equal(removed.status, 200);
  } finally {
    await server.server.close();
    await hook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('silence updates extend windows, honor owner exceptions and persist creators', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-silence-http-'));
  const hook = await startWebhook();
  const options = {
    overviewAlertNotify: { url: hook.url, maxAttempts: 1, timeoutMs: 800 },
    overviewAlertSilenceRoles: ['alert-admin'],
    overviewAlertSilenceOwnerActions: true,
    overviewAlertReadRoles: ['alert-viewer'],
  };
  let server = await startServer(dir, options);
  try {
    const admin = { 'x-novadb-roles': 'alert-admin' };
    const alice = { 'x-novadb-principal': 'alice@ops' };
    const bob = { 'x-novadb-principal': 'bob@ops' };
    const now = Date.now();
    const created = await request(server.base, 'POST', '/workbench/overview/alerts/silences', {
      headers: { ...admin, ...alice },
      body: {
        id: 'maintenance',
        ruleId: 'errors',
        startsAt: now - 1000,
        endsAt: now + 60_000,
        reason: 'planned upgrade',
      },
    } as never);
    assert.equal(created.status, 201);

    const patched = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/maintenance',
      {
        headers: { 'x-novadb-roles': 'alert-admin' },
        body: { endsAt: now + 120_000, reason: 'extended once' },
      },
    );
    assert.equal(patched.status, 200);
    const patchedResults = patched.body.results as {
      silence: { id: string; endsAt: number; reason: string; createdBy: string };
      silences: unknown[];
      count: number;
    };
    assert.equal(patchedResults.silence.endsAt, now + 120_000);
    assert.equal(patchedResults.silence.reason, 'extended once');
    assert.equal(patchedResults.silence.createdBy, 'alice@ops');
    assert.equal(patchedResults.count, 1);

    const stored = JSON.parse(
      readFileSync(join(dir, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE), 'utf8'),
    ) as { schema: number; silences: { endsAt: number; createdBy: string }[] };
    assert.equal(stored.schema, 3);
    assert.equal(stored.silences[0]?.endsAt, now + 120_000);
    assert.equal(stored.silences[0]?.createdBy, 'alice@ops');

    // Owner may edit and remove its own silence without any role.
    const ownerEdit = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/maintenance',
      { headers: alice, body: { endsAt: now + 180_000 } },
    );
    assert.equal(ownerEdit.status, 200);
    const nonOwnerEdit = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/maintenance',
      { headers: bob, body: { endsAt: now + 240_000 } },
    );
    assert.equal(nonOwnerEdit.status, 403);
    const nonRoleNoOwner = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/maintenance',
      { body: { endsAt: now + 240_000 } },
    );
    assert.equal(nonRoleNoOwner.status, 403);

    const badUpdate = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/maintenance',
      { headers: alice, body: { endsAt: now - 5000 } },
    );
    assert.equal(badUpdate.status, 422);
    const noFields = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/maintenance',
      { headers: alice, body: {} },
    );
    assert.equal(noFields.status, 422);
    const badId = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/BAD',
      { headers: alice, body: { endsAt: now + 5000 } },
    );
    assert.equal(badId.status, 422);
    const missingWithRole = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/missing',
      { headers: { 'x-novadb-roles': 'alert-admin' }, body: { endsAt: now + 5000 } },
    );
    assert.equal(missingWithRole.status, 404);
    const missingOwner = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/missing',
      { headers: alice, body: { endsAt: now + 5000 } },
    );
    assert.equal(missingOwner.status, 403);

    const ownerDelete = await request(
      server.base,
      'DELETE',
      '/workbench/overview/alerts/silences/maintenance',
      { headers: alice },
    );
    assert.equal(ownerDelete.status, 200);

    // The read role guards listing, while PATCH does not require it.
    const unread = await request(server.base, 'GET', '/workbench/overview/alerts/silences');
    assert.equal(unread.status, 403);
    const readable = await request(server.base, 'GET', '/workbench/overview/alerts/silences', {
      headers: { 'x-novadb-roles': 'alert-viewer' },
    });
    assert.equal(readable.status, 200);

    // A legacy schema 2 silence (no creator) never qualifies for owner exceptions.
    await server.server.close();
    writeFileSync(
      join(dir, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE),
      `${JSON.stringify({
        schema: 2,
        silences: [
          {
            id: 'legacy',
            ruleId: null,
            matchers: [],
            startsAt: now - 1000,
            endsAt: now + 600_000,
            reason: 'old window',
            createdAt: now - 2000,
          },
        ],
      })}\n`,
    );
    server = await startServer(dir, options);
    const legacyOwner = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/legacy',
      { headers: alice, body: { endsAt: now + 700_000 } },
    );
    assert.equal(legacyOwner.status, 403);
    const legacyAdmin = await request(
      server.base,
      'PATCH',
      '/workbench/overview/alerts/silences/legacy',
      { headers: admin, body: { endsAt: now + 700_000 } },
    );
    assert.equal(legacyAdmin.status, 200);
    const legacyResults = legacyAdmin.body.results as {
      silence: { createdBy: string; endsAt: number };
    };
    assert.equal(legacyResults.silence.createdBy, '');
    assert.equal(legacyResults.silence.endsAt, now + 700_000);
  } finally {
    await server.server.close();
    await hook.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receiver writes are unavailable when notifications are not configured and options validate at startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receiver-unconfigured-'));
  const server = await startServer(dir);
  try {
    for (const [method, path, body] of [
      ['POST', '/workbench/overview/alerts/receivers', { name: 'ops', url: 'https://x.test' }],
      ['PUT', '/workbench/overview/alerts/receivers/ops', { url: 'https://x.test' }],
      ['DELETE', '/workbench/overview/alerts/receivers/ops', undefined],
    ] as [string, string, unknown][]) {
      const reply = await request(server.base, method, path, body === undefined ? {} : { body });
      assert.equal(reply.status, 422, `${method} ${path}`);
      assert.equal(reply.body.code, 'E_VIEW_BAD_INPUT');
    }
    const listing = await request(server.base, 'GET', '/workbench/overview/alerts/receivers');
    assert.equal(listing.status, 200);
    assert.equal(listing.body.results, null);
  } finally {
    await server.server.close();
  }

  assert.equal(parseWorkbenchOverviewAlertRoles(undefined, 'overviewAlertReadRoles'), null);
  const roles = parseWorkbenchOverviewAlertRoles(['reader', 'sre.1'], 'overviewAlertReadRoles');
  assert.deepEqual(roles, ['reader', 'sre.1']);
  for (const value of ['reader', [], ['bad role'], ['dup', 'dup']]) {
    assert.throws(
      () => parseWorkbenchOverviewAlertRoles(value, 'overviewAlertReadRoles'),
      (error: unknown) =>
        error instanceof ConfigError && error.path.startsWith('overviewAlertReadRoles'),
      JSON.stringify(value),
    );
  }

  const config = parseUserConfig({
    dataDir: join(dir, 'config'),
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  assert.throws(
    () => createNovaServer(config, { overviewAlertReceiverRoles: [] }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'overviewAlertReceiverRoles',
  );
  assert.throws(
    () => createNovaServer(config, { overviewAlertReadRoles: 'reader' as unknown as string[] }),
    (error: unknown) => error instanceof ConfigError && error.path === 'overviewAlertReadRoles',
  );
  assert.throws(
    () =>
      createNovaServer(config, {
        overviewAlertSilenceOwnerActions: 'yes' as unknown as boolean,
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'overviewAlertSilenceOwnerActions',
  );
  rmSync(dir, { recursive: true, force: true });
});
