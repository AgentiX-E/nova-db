import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import { NovaError } from '../src/errors.ts';
import {
  createWorkbenchGateway,
  type WorkbenchGatewayHost,
  type WorkbenchHttpContext,
  type WorkbenchHttpReply,
} from '../src/gateway.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT,
  filterWorkbenchOverviewAlertAuditEvents,
  type WorkbenchOverviewAlertAuditEvent,
  type WorkbenchOverviewAlertAuditQuery,
} from '../src/overview-alert-audit.ts';
import type { WorkbenchOverviewAlertReceiverView } from '../src/overview-alert-management.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 0, maxSamples: 120, persistence: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

async function callRoute(
  options: Record<string, unknown>,
  method: string,
  url: string,
  body?: unknown,
  extra: Record<string, unknown> = {},
): Promise<WorkbenchHttpReply> {
  const routes = new Map<
    string,
    (
      params: Record<string, string>,
      ctx: WorkbenchHttpContext,
    ) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>
  >();
  const host: WorkbenchGatewayHost = {
    add(methodPattern, pattern, handler) {
      routes.set(`${methodPattern} ${pattern}`, handler);
    },
    addStaticAsset() {
      // The audit and rotation routes do not serve static assets.
    },
    engine: {
      execute: () => {
        throw new Error('engine is not used by alert routes');
      },
    } as unknown as WorkbenchGatewayHost['engine'],
    lsn: () => 7,
  };
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir: '/tmp/novadb-alert-audit-gateway-test',
    ...options,
  } as Parameters<typeof createWorkbenchGateway>[0]);
  gateway.register(host);
  const parsed = new URL(url);
  const pathname = parsed.pathname;
  for (const [key, handler] of routes) {
    const [routeMethod, pattern = ''] = key.split(' ');
    if (routeMethod !== method) continue;
    const patternParts = pattern.split('/');
    const pathParts = pathname.split('/');
    if (patternParts.length !== pathParts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let index = 0; index < patternParts.length; index += 1) {
      const segment = patternParts[index]!;
      const actual = pathParts[index]!;
      if (segment.startsWith(':')) params[segment.slice(1)] = actual;
      else if (segment !== actual) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    return await handler(params, { url: parsed, body, ...extra } as never);
  }
  throw new Error(`route ${method} ${pathname} not found`);
}

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function isForbidden(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_FORBIDDEN' && error.status === 403;
}

function isNotFound(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_NOT_FOUND' && error.status === 404;
}

function isValidationFailed(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VALIDATION_FAILED' && error.status === 400;
}

function auditEvent(sequence: number): WorkbenchOverviewAlertAuditEvent {
  return Object.freeze({
    sequence,
    at: '2026-12-31T00:00:00.000Z',
    action: 'receiver.created',
    receiver: 'oncall',
    format: 'json',
    silenceId: null,
    actor: 'root@platform',
    changedFields: Object.freeze([]),
    expiresAt: null,
    receiptStatus: null,
  });
}

function receiverView(name: string): WorkbenchOverviewAlertReceiverView {
  return {
    name,
    endpoint: 'https://hooks.example.test/hook',
    format: 'json',
    timeoutMs: 5_000,
    maxAttempts: 5,
    baseDelayMs: 1_000,
    retryJitterMs: 0,
    repeatIntervalMs: 0,
    authenticated: false,
    signed: true,
  };
}

const MANAGEMENT = {
  receivers: [],
  receiverCount: 0,
  routeCount: 0,
  inhibitionCount: 0,
  grouping: { groupBy: [], groupWaitMs: 0, groupIntervalMs: 0, repeatIntervalMs: 0 },
};

test('audit route validates filters, cursor pages and rejects malformed queries', async () => {
  const base = 'http://localhost/workbench/overview/alerts/audit';
  const empty = await callRoute({}, 'GET', base);
  assert.deepEqual(empty, { status: 200, results: null, applied: 7 });

  const seen: WorkbenchOverviewAlertAuditQuery[] = [];
  const events = [auditEvent(3), auditEvent(2), auditEvent(1)];
  const options = {
    overviewAlertAudit: (query: WorkbenchOverviewAlertAuditQuery) => {
      seen.push(query);
      return filterWorkbenchOverviewAlertAuditEvents(events, query);
    },
  };
  const listed = await callRoute(options, 'GET', base);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.results, {
    events,
    matched: 3,
    total: 3,
    nextBefore: null,
  });
  assert.deepEqual(seen, [
    {
      limit: DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT,
      before: null,
      action: null,
      receiver: null,
      silenceId: null,
      actor: null,
      since: null,
      until: null,
    },
  ]);
  const bySilence = await callRoute(options, 'GET', `${base}?silenceId=maintenance&limit=1`);
  assert.equal(bySilence.status, 200);
  assert.deepEqual(seen[seen.length - 1], {
    limit: 1,
    before: null,
    action: null,
    receiver: null,
    silenceId: 'maintenance',
    actor: null,
    since: null,
    until: null,
  });

  const limited = await callRoute(options, 'GET', `${base}?limit=2`);
  assert.equal(limited.status, 200);
  assert.deepEqual(limited.results, {
    events: events.slice(0, 2),
    matched: 3,
    total: 3,
    nextBefore: 2,
  });

  const filtered = await callRoute(
    options,
    'GET',
    `${base}?limit=1&before=3&action=receiver.created&receiver=oncall&actor=root%40platform&since=2026-12-31T00:00:00.000Z&until=2026-12-31T01:00:00.000Z`,
  );
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.results, {
    events: [events[1]],
    matched: 3,
    total: 3,
    nextBefore: 2,
  });
  assert.deepEqual(seen[seen.length - 1], {
    limit: 1,
    before: 3,
    action: 'receiver.created',
    receiver: 'oncall',
    silenceId: null,
    actor: 'root@platform',
    since: '2026-12-31T00:00:00.000Z',
    until: '2026-12-31T01:00:00.000Z',
  });

  for (const query of [
    'limit=0',
    'limit=201',
    'limit=two',
    'before=0',
    'action=receiver.rotated',
    'receiver=OnCall',
    'silenceId=BAD',
    'silenceId=',
    'actor=',
    'since=bad',
    'until=bad',
    'since=2026-12-31T02:00:00.000Z&until=2026-12-31T01:00:00.000Z',
  ]) {
    await assert.rejects(callRoute(options, 'GET', `${base}?${query}`), (error: unknown) =>
      isBadInput(error),
    );
  }
  await assert.rejects(callRoute(options, 'GET', `${base}?state=all`), (error: unknown) =>
    isValidationFailed(error),
  );

  const guarded = {
    overviewAlertReadRoles: ['alert-viewer'],
    overviewAlertAudit: options.overviewAlertAudit,
  };
  await assert.rejects(callRoute(guarded, 'GET', base), (error: unknown) => isForbidden(error));
  const allowed = await callRoute(guarded, 'GET', base, undefined, {
    headers: { 'x-novadb-roles': 'alert-viewer' },
  });
  assert.equal(allowed.status, 200);
  assert.equal((allowed.results as { events: unknown[] }).events.length, 3);
});

test('replay route forwards the acting principal to the host replay hook', async () => {
  const base = 'http://localhost/workbench/overview/alerts/outbox/d1/replay';
  const calls: Array<{ deliveryId: string; actor: string }> = [];
  const options = {
    replayOverviewAlertDelivery: (deliveryId: string, actor: string) => {
      calls.push({ deliveryId, actor });
      return null;
    },
  };
  await assert.rejects(
    callRoute(options, 'POST', base, undefined, { principal: 'alice@ops' }),
    (error: unknown) => isNotFound(error),
  );
  assert.deepEqual(calls, [{ deliveryId: 'd1', actor: 'alice@ops' }]);
});

test('rotate route validates names, passes the actor and reports unavailable writers', async () => {
  const base = 'http://localhost/workbench/overview/alerts/receivers/oncall/rotate-secret';
  await assert.rejects(callRoute({}, 'POST', base), (error: unknown) => isBadInput(error));

  const captured: { name: string; body: unknown; actor: string }[] = [];
  const rotated = {
    secret: 'whsec_abc',
    expiresAt: '2027-01-01T00:00:00.000Z',
    receiver: receiverView('oncall'),
    management: MANAGEMENT,
  };
  const writer = {
    overviewAlertReceiverRoles: ['alert-admin'],
    rotateOverviewAlertReceiverSecret: (name: string, body: unknown, actor: string) => {
      captured.push({ name, body, actor });
      return name === 'oncall' ? rotated : null;
    },
  };
  await assert.rejects(callRoute(writer, 'POST', base), (error: unknown) => isForbidden(error));

  const admin = {
    principal: 'zoe@example.test',
    headers: { 'x-novadb-roles': 'alert-admin' },
  };
  const ok = await callRoute(
    writer,
    'POST',
    base,
    { windowMs: 60_000 },
    admin,
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.results, rotated);
  assert.deepEqual(captured, [
    { name: 'oncall', body: { windowMs: 60_000 }, actor: 'zoe@example.test' },
  ]);

  await assert.rejects(
    callRoute(writer, 'POST', `${base.replace('oncall', 'BAD')}`, undefined, admin),
    (error: unknown) => isBadInput(error),
  );
  await assert.rejects(
    callRoute(writer, 'POST', `${base.replace('oncall', 'missing')}`, undefined, admin),
    (error: unknown) => isNotFound(error),
  );
  await assert.rejects(
    callRoute(writer, 'POST', `${base}?force=1`, undefined, admin),
    (error: unknown) => isValidationFailed(error),
  );
});

test('receiver mutation routes forward the acting principal to the host writer', async () => {
  const base = 'http://localhost/workbench/overview/alerts/receivers';
  const actors: string[] = [];
  const view = { receiver: receiverView('oncall'), management: MANAGEMENT };
  const writer = {
    createOverviewAlertReceiver: (_body: unknown, actor: string) => {
      actors.push(`create:${actor}`);
      return view;
    },
    replaceOverviewAlertReceiver: (name: string, _body: unknown, actor: string) => {
      actors.push(`replace:${name}:${actor}`);
      return view;
    },
    removeOverviewAlertReceiver: (name: string, actor: string) => {
      actors.push(`remove:${name}:${actor}`);
      return MANAGEMENT;
    },
  };
  const context = { principal: 'zoe@example.test' };
  assert.equal((await callRoute(writer, 'POST', base, { name: 'oncall' }, context)).status, 201);
  assert.equal(
    (await callRoute(writer, 'PUT', `${base}/oncall`, { url: 'https://x.test' }, context)).status,
    200,
  );
  const removed = await callRoute(writer, 'DELETE', `${base}/oncall`, undefined, context);
  assert.equal(removed.status, 200);
  assert.deepEqual(actors, [
    'create:zoe@example.test',
    'replace:oncall:zoe@example.test',
    'remove:oncall:zoe@example.test',
  ]);
});

test('receipt routes forward signed headers and expose recorded receipts', async () => {
  const base = 'http://localhost/workbench/overview/alerts/receipts';
  const stored = Object.freeze({
    sequence: 1,
    deliveryId: 'd12',
    receiver: 'oncall',
    status: 'acknowledged' as const,
    actor: 'pager@ext',
    note: '',
    receivedAt: '2026-12-31T00:00:00.000Z',
  });
  const calls: Array<{
    headers: { timestamp: string | undefined; signature: string | undefined };
    body: unknown;
    now: number;
  }> = [];
  const options = {
    recordOverviewAlertReceipt: (
      headers: { timestamp: string | undefined; signature: string | undefined },
      body: unknown,
      now: number,
    ) => {
      calls.push({ headers, body, now });
      return { receipt: stored, duplicate: calls.length === 2 };
    },
    overviewAlertReceipts: () => [stored] as const,
  };
  const created = await callRoute(options, 'POST', base, { deliveryId: 'd12' }, {
    headers: {
      'x-nova-alert-receipt-timestamp': '1700000000000',
      'x-nova-alert-receipt-signature': 'sha256=abc',
    },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.results, { receipt: stored, duplicate: false });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.headers, {
    timestamp: '1700000000000',
    signature: 'sha256=abc',
  });
  assert.deepEqual(calls[0]!.body, { deliveryId: 'd12' });
  assert.ok(Math.abs(calls[0]!.now - Date.now()) < 5_000);

  const duplicate = await callRoute(options, 'POST', base, { deliveryId: 'd12' });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.results, { receipt: stored, duplicate: true });
  assert.deepEqual(calls[1]!.headers, { timestamp: undefined, signature: undefined });

  await assert.rejects(callRoute({}, 'POST', base, {}), (error: unknown) => isBadInput(error));
  await assert.rejects(callRoute(options, 'POST', `${base}?force=1`, {}), (error: unknown) =>
    isValidationFailed(error),
  );

  const listed = await callRoute(options, 'GET', base);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.results, [stored]);
  const absent = await callRoute({}, 'GET', base);
  assert.equal(absent.results, null);

  const guarded = {
    overviewAlertReadRoles: ['alert-viewer'],
    overviewAlertReceipts: options.overviewAlertReceipts,
  };
  await assert.rejects(callRoute(guarded, 'GET', base), (error: unknown) => isForbidden(error));
  const allowed = await callRoute(guarded, 'GET', base, undefined, {
    headers: { 'x-novadb-roles': 'alert-viewer' },
  });
  assert.equal(allowed.status, 200);
  await assert.rejects(
    callRoute(guarded, 'GET', `${base}?limit=1`, undefined, {
      headers: { 'x-novadb-roles': 'alert-viewer' },
    }),
    (error: unknown) => isValidationFailed(error),
  );
});

test('silence mutation routes forward the acting principal to the host writer', async () => {
  const now = Date.now();
  const body = {
    id: 'maintenance',
    ruleId: 'errors',
    startsAt: now - 1_000,
    endsAt: now + 60_000,
    reason: 'window',
  };
  const actors: string[] = [];
  const silences: Array<Record<string, unknown>> = [];
  const options = {
    overviewAlertSilences: () => silences,
    addOverviewAlertSilence: (
      silence: Record<string, unknown>,
      _now: number,
      actor: string,
    ) => {
      actors.push(`create:${actor}`);
      silences.push(silence);
      return silences;
    },
    updateOverviewAlertSilence: (
      silence: Record<string, unknown>,
      _now: number,
      actor: string,
    ) => {
      actors.push(`update:${actor}`);
      return silence;
    },
    removeOverviewAlertSilence: (silenceId: string, _now: number, actor: string) => {
      actors.push(`remove:${silenceId}:${actor}`);
      return silenceId === 'maintenance';
    },
  };
  const context = { principal: 'zoe@example.test' };
  const created = await callRoute(
    options,
    'POST',
    'http://localhost/workbench/overview/alerts/silences',
    body,
    context,
  );
  assert.equal(created.status, 201);
  assert.equal(
    (await callRoute(
      options,
      'PATCH',
      'http://localhost/workbench/overview/alerts/silences/maintenance',
      { endsAt: now + 120_000 },
      context,
    )).status,
    200,
  );
  assert.equal(
    (await callRoute(
      options,
      'DELETE',
      'http://localhost/workbench/overview/alerts/silences/maintenance',
      undefined,
      context,
    )).status,
    200,
  );
  assert.deepEqual(actors, [
    'create:zoe@example.test',
    'update:zoe@example.test',
    'remove:maintenance:zoe@example.test',
  ]);
});

test('audit sink route exposes host sink state under alert read roles', async () => {
  const base = 'http://localhost/workbench/overview/alerts/audit/sink';
  const absent = await callRoute({}, 'GET', base);
  assert.equal(absent.status, 200);
  assert.equal(absent.results, null);

  const view = {
    url: 'https://audit.example.test/ingest',
    authenticated: true,
    signed: true,
    pending: 2,
    deliveredEvents: 5,
    droppedEvents: 0,
    failedAttempts: 1,
    lastDeliveredAt: '2026-12-31T00:00:00.000Z',
    lastAttemptAt: '2026-12-31T00:00:01.000Z',
    lastStatus: 204,
    lastError: null,
  };
  const options = {
    overviewAlertAuditSink: () => view,
    overviewAlertReadRoles: ['alert-viewer'],
  };
  await assert.rejects(
    callRoute(options, 'GET', base),
    (error: unknown) => isForbidden(error),
  );
  const allowed = await callRoute(options, 'GET', base, undefined, {
    headers: { 'x-novadb-roles': 'alert-viewer' },
  });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.results, view);
  await assert.rejects(
    callRoute(options, 'GET', `${base}?extra=1`, undefined, {
      headers: { 'x-novadb-roles': 'alert-viewer' },
    }),
    (error: unknown) => isValidationFailed(error),
  );
});
