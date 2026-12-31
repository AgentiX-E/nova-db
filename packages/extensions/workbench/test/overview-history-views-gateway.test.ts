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
import type { WorkbenchOverviewHistoryView } from '../src/overview-history-views.ts';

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
      // Saved view routes do not serve static assets.
    },
    engine: {
      execute: () => {
        throw new Error('engine is not used by history view routes');
      },
    } as unknown as WorkbenchGatewayHost['engine'],
    lsn: () => 7,
  };
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir: '/tmp/novadb-history-views-gateway-test',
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

function view(
  name: string,
  overrides: Partial<WorkbenchOverviewHistoryView> = {},
): WorkbenchOverviewHistoryView {
  return Object.freeze({
    name,
    owner: '',
    visibility: 'shared' as const,
    rangeMs: 300_000,
    step: 10_000,
    aggregate: 'p95' as const,
    limit: 60,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  });
}

function hasCode(error: unknown, code: string, status: number): boolean {
  return error instanceof NovaError && error.code === code && error.status === status;
}

test('saved history view routes list, save and delete views through host hooks', async () => {
  const absent = await callRoute({}, 'GET', '/workbench/overview/history/views');
  assert.equal(absent.status, 200);
  assert.deepEqual(absent, { status: 200, results: null, applied: 7 });

  const listed = await callRoute(
    { overviewHistoryViews: () => [view('Peak')] },
    'GET',
    '/workbench/overview/history/views',
  );
  assert.deepEqual(listed.results, { views: [view('Peak')] });

  await assert.rejects(
    () => callRoute({ overviewHistoryViews: () => [] }, 'GET', '/workbench/overview/history/views?x=1'),
    (error: unknown) => hasCode(error, 'E_VALIDATION_FAILED', 400),
  );

  const savedCalls: Array<{ name: string; body: unknown; actor: string }> = [];
  const saved = await callRoute(
    {
      saveOverviewHistoryView: (name: string, body: unknown, actor: string) => {
        savedCalls.push({ name, body, actor });
        return view(name);
      },
    },
    'PUT',
    '/workbench/overview/history/views/Peak%20rate',
    { aggregate: 'p95' },
    { principal: 'sre@ops' },
  );
  assert.deepEqual(saved, { status: 200, results: { view: view('Peak rate') }, applied: 7 });
  assert.deepEqual(savedCalls, [
    { name: 'Peak rate', body: { aggregate: 'p95' }, actor: 'sre@ops' },
  ]);

  const anonymousSaved = await callRoute(
    {
      saveOverviewHistoryView: (name: string, body: unknown, actor: string) => {
        assert.deepEqual(body, {});
        assert.equal(actor, '');
        return view(name);
      },
    },
    'PUT',
    '/workbench/overview/history/views/Anonymous',
    {},
  );
  assert.equal(anonymousSaved.status, 200);

  await assert.rejects(
    () => callRoute({}, 'PUT', '/workbench/overview/history/views/Peak'),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () =>
      callRoute(
        { saveOverviewHistoryView: () => view('x') },
        'PUT',
        '/workbench/overview/history/views/%20bad',
        {},
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () =>
      callRoute(
        { saveOverviewHistoryView: () => view('x') },
        'PUT',
        '/workbench/overview/history/views/Peak?force=1',
        {},
      ),
    (error: unknown) => hasCode(error, 'E_VALIDATION_FAILED', 400),
  );
  await assert.rejects(
    () =>
      callRoute(
        { saveOverviewHistoryView: () => view('x') },
        'PUT',
        '/workbench/overview/history/views/Peak',
        { visibility: 'public' },
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );

  const removed = await callRoute(
    { removeOverviewHistoryView: () => true },
    'DELETE',
    '/workbench/overview/history/views/Peak%20rate',
  );
  assert.deepEqual(removed, {
    status: 200,
    results: { removed: true, name: 'Peak rate' },
    applied: 7,
  });

  await assert.rejects(
    () => callRoute({}, 'DELETE', '/workbench/overview/history/views/Peak'),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () => callRoute({ removeOverviewHistoryView: () => false }, 'DELETE', '/workbench/overview/history/views/Missing'),
    (error: unknown) => hasCode(error, 'E_VIEW_NOT_FOUND', 404),
  );
  await assert.rejects(
    () =>
      callRoute(
        { removeOverviewHistoryView: () => true },
        'DELETE',
        '/workbench/overview/history/views/trailing%20',
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
  await assert.rejects(
    () =>
      callRoute(
        { removeOverviewHistoryView: () => true },
        'DELETE',
        '/workbench/overview/history/views/Peak?force=1',
      ),
    (error: unknown) => hasCode(error, 'E_VALIDATION_FAILED', 400),
  );
});

test('saved history view routes filter by scope and enforce ownership and roles', async () => {
  const sharedView = view('Shared', { owner: 'alice' });
  const anonymousView = view('Anonymous');
  const alicePrivate = view('Alice private', { owner: 'alice', visibility: 'private' });
  const bobPrivate = view('Bob private', { owner: 'bob', visibility: 'private' });
  const all = [sharedView, anonymousView, alicePrivate, bobPrivate];

  const listed = await callRoute(
    { overviewHistoryViews: () => all },
    'GET',
    '/workbench/overview/history/views',
    undefined,
    { principal: 'bob' },
  );
  assert.deepEqual(listed.results, { views: [sharedView, anonymousView, bobPrivate] });

  const sharedOnly = await callRoute(
    { overviewHistoryViews: () => all },
    'GET',
    '/workbench/overview/history/views?scope=shared',
    undefined,
    { principal: 'bob' },
  );
  assert.deepEqual(sharedOnly.results, { views: [sharedView, anonymousView] });

  const mine = await callRoute(
    { overviewHistoryViews: () => all },
    'GET',
    '/workbench/overview/history/views?scope=mine',
    undefined,
    { principal: 'alice' },
  );
  assert.deepEqual(mine.results, { views: [sharedView, alicePrivate] });

  const anonymousMine = await callRoute(
    { overviewHistoryViews: () => all },
    'GET',
    '/workbench/overview/history/views?scope=mine',
  );
  assert.deepEqual(anonymousMine.results, { views: [] });

  await assert.rejects(
    () =>
      callRoute(
        { overviewHistoryViews: () => all },
        'GET',
        '/workbench/overview/history/views?scope=private',
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );

  const savedCalls: Array<{ name: string; body: unknown; actor: string }> = [];
  const saved = await callRoute(
    {
      overviewHistoryViews: () => all,
      saveOverviewHistoryView: (name: string, body: unknown, actor: string) => {
        savedCalls.push({ name, body, actor });
        return view(name);
      },
    },
    'PUT',
    '/workbench/overview/history/views/New',
    { visibility: 'private' },
    { principal: 'alice' },
  );
  assert.equal(saved.status, 200);
  assert.deepEqual(savedCalls, [
    { name: 'New', body: { visibility: 'private' }, actor: 'alice' },
  ]);

  await assert.rejects(
    () =>
      callRoute(
        {
          overviewHistoryViews: () => all,
          overviewHistoryViewRoles: ['admin'],
          saveOverviewHistoryView: () => view('x'),
        },
        'PUT',
        '/workbench/overview/history/views/New',
        {},
        { principal: 'bob' },
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_FORBIDDEN', 403),
  );

  const ownerSave = await callRoute(
    {
      overviewHistoryViews: () => all,
      overviewHistoryViewRoles: ['admin'],
      saveOverviewHistoryView: (name: string) => view(name),
    },
    'PUT',
    '/workbench/overview/history/views/Shared',
    {},
    { principal: 'alice' },
  );
  assert.equal(ownerSave.status, 200);

  const roleSave = await callRoute(
    {
      overviewHistoryViews: () => all,
      overviewHistoryViewRoles: ['admin'],
      saveOverviewHistoryView: (name: string) => view(name),
    },
    'PUT',
    '/workbench/overview/history/views/New',
    {},
    { principal: 'bob', headers: { 'x-novadb-roles': 'admin' } },
  );
  assert.equal(roleSave.status, 200);

  const privateSave = await callRoute(
    {
      overviewHistoryViews: () => all,
      overviewHistoryViewRoles: ['admin'],
      saveOverviewHistoryView: (name: string) => view(name),
    },
    'PUT',
    '/workbench/overview/history/views/New',
    { visibility: 'private' },
    { principal: 'bob' },
  );
  assert.equal(privateSave.status, 200);

  await assert.rejects(
    () =>
      callRoute(
        { overviewHistoryViews: () => all, removeOverviewHistoryView: () => true },
        'DELETE',
        '/workbench/overview/history/views/Alice%20private',
        undefined,
        { principal: 'bob' },
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_FORBIDDEN', 403),
  );
  await assert.rejects(
    () =>
      callRoute(
        { overviewHistoryViews: () => all, removeOverviewHistoryView: () => true },
        'DELETE',
        '/workbench/overview/history/views/Alice%20private',
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_FORBIDDEN', 403),
  );

  const removedPrivate = await callRoute(
    {
      overviewHistoryViews: () => all,
      removeOverviewHistoryView: (name: string, actor: string) => {
        assert.equal(name, 'Alice private');
        assert.equal(actor, 'alice');
        return true;
      },
    },
    'DELETE',
    '/workbench/overview/history/views/Alice%20private',
    undefined,
    { principal: 'alice' },
  );
  assert.equal(removedPrivate.status, 200);

  await assert.rejects(
    () =>
      callRoute(
        {
          overviewHistoryViews: () => all,
          overviewHistoryViewRoles: ['admin'],
          removeOverviewHistoryView: () => true,
        },
        'DELETE',
        '/workbench/overview/history/views/Shared',
        undefined,
        { principal: 'bob' },
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_FORBIDDEN', 403),
  );

  const roleRemove = await callRoute(
    {
      overviewHistoryViews: () => all,
      overviewHistoryViewRoles: ['admin'],
      removeOverviewHistoryView: () => true,
    },
    'DELETE',
    '/workbench/overview/history/views/Shared',
    undefined,
    { principal: 'bob', headers: { 'x-novadb-roles': 'admin' } },
  );
  assert.equal(roleRemove.status, 200);

  const ownerRemove = await callRoute(
    {
      overviewHistoryViews: () => all,
      overviewHistoryViewRoles: ['admin'],
      removeOverviewHistoryView: () => true,
    },
    'DELETE',
    '/workbench/overview/history/views/Shared',
    undefined,
    { principal: 'alice' },
  );
  assert.equal(ownerRemove.status, 200);

  await assert.rejects(
    () =>
      callRoute(
        { overviewHistoryViews: () => all, removeOverviewHistoryView: () => false },
        'DELETE',
        '/workbench/overview/history/views/Missing',
      ),
    (error: unknown) => hasCode(error, 'E_VIEW_NOT_FOUND', 404),
  );
});

test('saved history view audit route parses limit and before and forwards the query', async () => {
  const absent = await callRoute({}, 'GET', '/workbench/overview/history/views/audit');
  assert.deepEqual(absent, { status: 200, results: null, applied: 7 });

  const queries: unknown[] = [];
  const page = { events: [], total: 0, nextBefore: null };
  const listed = await callRoute(
    {
      overviewHistoryViewAudit: (query: unknown) => {
        queries.push(query);
        return page;
      },
    },
    'GET',
    '/workbench/overview/history/views/audit?limit=10&before=25',
  );
  assert.deepEqual(listed.results, page);
  assert.deepEqual(queries, [{ limit: 10, before: 25 }]);

  await assert.rejects(
    () => callRoute({}, 'GET', '/workbench/overview/history/views/audit?action=view.saved'),
    (error: unknown) => hasCode(error, 'E_VALIDATION_FAILED', 400),
  );
  await assert.rejects(
    () => callRoute({}, 'GET', '/workbench/overview/history/views/audit?limit=0'),
    (error: unknown) => hasCode(error, 'E_VIEW_BAD_INPUT', 422),
  );
});
