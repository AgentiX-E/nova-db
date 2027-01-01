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
    results: { removed: 3, range: { since: 0, until: null }, dryRun: false },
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
  assert.deepEqual(allowed.results, {
    removed: 1,
    range: { since: null, until: 50 },
    dryRun: false,
  });
  assert.deepEqual(calls, [{ since: 0, until: null }, { since: null, until: 50 }]);

  await assert.rejects(
    () => callRoute(gated, 'DELETE', '/workbench/overview/history?until=50&extra=1'),
    (error: unknown) => hasCode(error, 'E_VALIDATION_FAILED', 400),
  );
});

test('history deletion dry runs answer the preview count without removing samples', async () => {
  const previews: WorkbenchOverviewHistoryRange[] = [];
  const removals: WorkbenchOverviewHistoryRange[] = [];
  const audits: Record<string, unknown>[] = [];
  const options = {
    overviewHistoryRetain: (range: WorkbenchOverviewHistoryRange) => {
      removals.push(range);
      return 2;
    },
    overviewHistoryPreview: (range: WorkbenchOverviewHistoryRange) => {
      previews.push(range);
      return 5;
    },
    recordOverviewHistoryAudit: (input: Record<string, unknown>) => {
      audits.push(input);
      return { sequence: 1, at: '2027-01-01T00:00:00.000Z', ...input };
    },
  };

  const preview = await callRoute(
    options,
    'DELETE',
    '/workbench/overview/history?since=10&until=20&dryRun=true',
    undefined,
    { principal: 'operator@example.com' },
  );
  assert.equal(preview.status, 200);
  assert.deepEqual(previews, [{ since: 10, until: 20 }]);
  assert.deepEqual(removals, []);
  assert.deepEqual(audits.length, 1);
  assert.deepEqual(audits[0], {
    action: 'history.previewed',
    actor: 'operator@example.com',
    range: { since: 10, until: 20 },
    removed: 5,
  });
  assert.deepEqual((preview.results as Record<string, unknown>)['audit'], {
    sequence: 1,
    at: '2027-01-01T00:00:00.000Z',
    action: 'history.previewed',
    actor: 'operator@example.com',
    range: { since: 10, until: 20 },
    removed: 5,
  });
  assert.equal((preview.results as Record<string, unknown>)['dryRun'], true);

  const deleted = await callRoute(
    options,
    'DELETE',
    '/workbench/overview/history?until=20&dryRun=false',
    undefined,
    { principal: 'operator@example.com' },
  );
  assert.deepEqual(removals, [{ since: null, until: 20 }]);
  assert.deepEqual(previews, [{ since: 10, until: 20 }]);
  assert.equal(audits.length, 2);
  assert.equal(audits[1]?.['action'], 'history.deleted');
  assert.equal(audits[1]?.['removed'], 2);
  assert.equal((deleted.results as Record<string, unknown>)['removed'], 2);
  assert.equal((deleted.results as Record<string, unknown>)['dryRun'], false);

  const anonymous = await callRoute(options, 'DELETE', '/workbench/overview/history?since=1&dryRun=true');
  assert.equal(audits[2]?.['actor'], '');
  assert.equal((anonymous.results as Record<string, unknown>)['removed'], 5);

  await assert.rejects(
    () => callRoute(options, 'DELETE', '/workbench/overview/history?since=1&dryRun=yes'),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );

  await assert.rejects(
    () =>
      callRoute(
        { overviewHistoryRetain: () => 0 },
        'DELETE',
        '/workbench/overview/history?since=1&dryRun=true',
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () =>
      callRoute(
        { overviewHistoryPreview: () => 0 },
        'DELETE',
        '/workbench/overview/history?since=1',
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
});

test('history deletion route stays silent without an audit recorder and keeps the role gate for dry runs', async () => {
  const reply = await callRoute(
    { overviewHistoryPreview: () => 4, overviewHistoryRetain: () => 4 },
    'DELETE',
    '/workbench/overview/history?until=9&dryRun=true',
  );
  assert.deepEqual(reply.results, {
    removed: 4,
    range: { since: null, until: 9 },
    dryRun: true,
  });
  const gated = {
    overviewHistoryPreview: () => 4,
    overviewHistoryRetainRoles: ['history-admin'],
  };
  await assert.rejects(
    () => callRoute(gated, 'DELETE', '/workbench/overview/history?until=9&dryRun=true'),
    (error: unknown) => hasCode(error, 'E_VIEW_FORBIDDEN', 403),
  );
  const allowed = await callRoute(
    gated,
    'DELETE',
    '/workbench/overview/history?until=9&dryRun=true',
    undefined,
    { headers: { 'x-novadb-roles': 'history-admin' } },
  );
  assert.equal((allowed.results as Record<string, unknown>)['removed'], 4);
});

test('history audit route answers null without a hook and forwards validated paging queries', async () => {
  const absent = await callRoute({}, 'GET', '/workbench/overview/history/audit');
  assert.deepEqual(absent, { status: 200, results: null, applied: 7 });

  const queries: Record<string, unknown>[] = [];
  const reply = await callRoute(
    {
      overviewHistoryAudit: (query: { limit: number; before: number | null }) => {
        queries.push({ ...query });
        return { events: [], total: 0, nextBefore: null };
      },
    },
    'GET',
    '/workbench/overview/history/audit?limit=10&before=30',
  );
  assert.deepEqual(reply, {
    status: 200,
    results: { events: [], total: 0, nextBefore: null },
    applied: 7,
  });
  assert.deepEqual([...queries], [{ limit: 10, before: 30 }]);

  const defaults = await callRoute(
    {
      overviewHistoryAudit: (query: { limit: number; before: number | null }) => {
        queries.push({ ...query });
        return null;
      },
    },
    'GET',
    '/workbench/overview/history/audit',
  );
  assert.deepEqual(defaults, { status: 200, results: null, applied: 7 });
  assert.deepEqual([...queries][1], { limit: 50, before: null });

  await assert.rejects(
    () => callRoute({}, 'GET', '/workbench/overview/history/audit?limit=0'),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () => callRoute({}, 'GET', '/workbench/overview/history/audit?extra=1'),
    (error: unknown) => hasCode(error, 'E_VALIDATION_FAILED', 400),
  );
});
