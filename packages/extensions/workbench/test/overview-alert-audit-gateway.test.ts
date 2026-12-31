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
  type WorkbenchOverviewAlertAuditEvent,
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
    actor: 'root@platform',
    changedFields: Object.freeze([]),
    expiresAt: null,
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

test('audit route exposes bounded listings and rejects malformed queries', async () => {
  const base = 'http://localhost/workbench/overview/alerts/audit';
  const empty = await callRoute({}, 'GET', base);
  assert.deepEqual(empty, { status: 200, results: null, applied: 7 });

  const seen: number[] = [];
  const events = [auditEvent(3), auditEvent(2), auditEvent(1)];
  const options = {
    overviewAlertAudit: (limit: number) => {
      seen.push(limit);
      return events.slice(0, limit);
    },
  };
  const listed = await callRoute(options, 'GET', base);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.results, { events });
  assert.deepEqual(seen, [DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT]);
  const limited = await callRoute(options, 'GET', `${base}?limit=2`);
  assert.equal(limited.status, 200);
  assert.deepEqual(limited.results, { events: events.slice(0, 2) });
  assert.deepEqual(seen, [DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT, 2]);

  await assert.rejects(callRoute(options, 'GET', `${base}?limit=0`), (error: unknown) =>
    isBadInput(error),
  );
  await assert.rejects(callRoute(options, 'GET', `${base}?limit=201`), (error: unknown) =>
    isBadInput(error),
  );
  await assert.rejects(callRoute(options, 'GET', `${base}?limit=two`), (error: unknown) =>
    isBadInput(error),
  );
  await assert.rejects(callRoute(options, 'GET', `${base}?state=all`), (error: unknown) =>
    isValidationFailed(error),
  );

  const guarded = {
    overviewAlertReadRoles: ['alert-viewer'],
    overviewAlertAudit: () => events,
  };
  await assert.rejects(callRoute(guarded, 'GET', base), (error: unknown) => isForbidden(error));
  const allowed = await callRoute(guarded, 'GET', base, undefined, {
    headers: { 'x-novadb-roles': 'alert-viewer' },
  });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.results, { events });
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
