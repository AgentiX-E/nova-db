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

async function callRoute(
  options: Record<string, unknown>,
  method: string,
  url: string,
  body?: unknown,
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
    return await handler(params, { url: parsed, body } as never);
  }
  throw new Error(`route ${method} ${pathname} not found`);
}

function view(name: string): WorkbenchOverviewHistoryView {
  return Object.freeze({
    name,
    rangeMs: 300_000,
    step: 10_000,
    aggregate: 'p95',
    limit: 60,
    createdAt: 1_000,
    updatedAt: 2_000,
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

  const savedCalls: Array<{ name: string; body: unknown }> = [];
  const saved = await callRoute(
    {
      saveOverviewHistoryView: (name: string, body: unknown) => {
        savedCalls.push({ name, body });
        return view(name);
      },
    },
    'PUT',
    '/workbench/overview/history/views/Peak%20rate',
    { aggregate: 'p95' },
  );
  assert.deepEqual(saved, { status: 200, results: { view: view('Peak rate') }, applied: 7 });
  assert.deepEqual(savedCalls, [{ name: 'Peak rate', body: { aggregate: 'p95' } }]);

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
