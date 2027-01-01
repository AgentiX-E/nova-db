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
import type { WorkbenchOverviewHistoryRange } from '../src/overview-history-retention.ts';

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

interface CallContext {
  readonly principal?: string;
  readonly headers?: Record<string, string>;
}

async function callRoute(
  options: Record<string, unknown>,
  method: string,
  url: string,
  body?: unknown,
  context: CallContext = {},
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
      // History retention routes do not serve static assets.
    },
    engine: {
      execute: () => {
        throw new Error('engine is not used by history retention routes');
      },
    } as unknown as WorkbenchGatewayHost['engine'],
    lsn: () => 7,
  };
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir: '/tmp/novadb-history-retention-gateway-test',
    ...options,
  } as Parameters<typeof createWorkbenchGateway>[0]);
  gateway.register(host);
  const parsed = new URL(url, 'http://localhost');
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
      if (segment.startsWith(':')) params[segment.slice(1)] = decodeURIComponent(actual);
      else if (segment !== actual) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    return await handler(params, {
      url: parsed,
      body,
      principal: context.principal,
      headers: context.headers,
    } as never);
  }
  throw new Error(`route ${method} ${pathname} not found`);
}

function hasCode(error: unknown, code: string, status: number): boolean {
  return error instanceof NovaError && error.code === code && error.status === status;
}

test('history export route answers null without a host hook and a JSON attachment with one', async () => {
  const absent = await callRoute({}, 'GET', '/workbench/overview/history/export');
  assert.deepEqual(absent, { status: 200, results: null, applied: 7 });

  const calls: Array<{ range: WorkbenchOverviewHistoryRange; exportedAt: number }> = [];
  const reply = await callRoute(
    {
      overviewHistoryExport: (range: WorkbenchOverviewHistoryRange, exportedAt: number) => {
        calls.push({ range, exportedAt });
        return '{"schema":1,"count":0,"samples":[]}';
      },
    },
    'GET',
    '/workbench/overview/history/export?since=10&until=20',
  );
  assert.equal(reply.status, 200);
  assert.equal(reply.results, null);
  assert.equal(reply.applied, 7);
  assert.deepEqual(calls.length, 1);
  assert.deepEqual(calls[0]?.range, { since: 10, until: 20 });
  assert.equal(typeof calls[0]?.exportedAt, 'number');
  assert.ok(reply.raw !== undefined);
  assert.equal(reply.raw.status, 200);
  assert.equal(reply.raw.contentType, 'application/json; charset=utf-8');
  assert.equal(reply.raw.body, '{"schema":1,"count":0,"samples":[]}');
  assert.equal(reply.raw.headers?.['x-workbench-transport'], 'http');
  const disposition = reply.raw.headers?.['content-disposition'] ?? '';
  assert.match(
    disposition,
    /^attachment; filename="overview-history-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json"$/,
  );

  const openReply = await callRoute(
    {
      overviewHistoryExport: (range: WorkbenchOverviewHistoryRange) => {
        assert.deepEqual(range, { since: null, until: null });
        return '{}';
      },
    },
    'GET',
    '/workbench/overview/history/export',
  );
  assert.equal(openReply.raw?.body, '{}');

  await assert.rejects(
    () => callRoute({}, 'GET', '/workbench/overview/history/export?since=200&until=100'),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () => callRoute({}, 'GET', '/workbench/overview/history/export?since=abc'),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () => callRoute({}, 'GET', '/workbench/overview/history/export?step=1000'),
    (error: unknown) => hasCode(error, 'E_VALIDATION_FAILED', 400),
  );
});

test('history delete route requires a host hook, a bounded window and allowed roles', async () => {
  await assert.rejects(
    () => callRoute({}, 'DELETE', '/workbench/overview/history?since=0'),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () =>
      callRoute(
        { overviewHistoryRetain: () => 0 },
        'DELETE',
        '/workbench/overview/history',
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );

  const calls: WorkbenchOverviewHistoryRange[] = [];
  const removed = await callRoute(
    {
      overviewHistoryRetain: (range: WorkbenchOverviewHistoryRange) => {
        calls.push(range);
        return 3;
      },
    },
    'DELETE',
    '/workbench/overview/history?since=0',
  );
  assert.deepEqual(removed, {
    status: 200,
    results: { removed: 3, range: { since: 0, until: null } },
    applied: 7,
  });
  assert.deepEqual(calls, [{ since: 0, until: null }] as WorkbenchOverviewHistoryRange[]);

  const gated = {
    overviewHistoryRetain: (range: WorkbenchOverviewHistoryRange) => {
      calls.push(range);
      return 1;
    },
    overviewHistoryRetainRoles: ['history-admin'],
  };
  await assert.rejects(
    () => callRoute(gated, 'DELETE', '/workbench/overview/history?until=50'),
    (error: unknown) => hasCode(error, 'E_VIEW_FORBIDDEN', 403),
  );
  const allowed = await callRoute(
    gated,
    'DELETE',
    '/workbench/overview/history?until=50',
    undefined,
    { headers: { 'x-novadb-roles': 'history-admin' } },
  );
  assert.deepEqual(allowed.results, { removed: 1, range: { since: null, until: 50 } });
  assert.deepEqual(calls, [{ since: 0, until: null }, { since: null, until: 50 }]);

  await assert.rejects(
    () => callRoute(gated, 'DELETE', '/workbench/overview/history?until=50&extra=1'),
    (error: unknown) => hasCode(error, 'E_VALIDATION_FAILED', 400),
  );
});
