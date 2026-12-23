import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/http/router.ts';
import {
  executeControlPlaneRoute,
  resolveControlPlaneRoute,
  type ControlPlaneFailure,
} from '../src/http/control-plane.ts';

type Reply = { readonly status: number; readonly results?: unknown };

test('resolveControlPlaneRoute resolves handlers and reports missing paths or methods through the failure factory', () => {
  const router = new Router<{ readonly tenant: string }, Reply>();
  router.add('POST', '/control/:id', (params, ctx) => ({
    status: 200,
    results: { id: params.id, tenant: ctx.tenant },
  }));
  const fail = (failure: ControlPlaneFailure): Error => new Error(`${failure.method} ${failure.endpoint} unavailable`);
  const matched = resolveControlPlaneRoute(router, 'POST', '/control/abc', fail);
  assert.equal(matched.params['id'], 'abc');
  assert.throws(() => resolveControlPlaneRoute(router, 'POST', '/control/abc/extra', fail), /POST \/control\/abc\/extra unavailable/);
  assert.throws(() => resolveControlPlaneRoute(router, 'POST', '/missing', fail), /POST \/missing unavailable/);
  assert.throws(() => resolveControlPlaneRoute(router, 'GET', '/control/abc', fail), /GET \/control\/abc unavailable/);
});

test('executeControlPlaneRoute awaits handlers and omits absent results', async () => {
  const router = new Router<{ readonly tenant: string }, Reply>();
  router.add('POST', '/with', () => ({ status: 200, results: { ok: true } }));
  router.add('POST', '/without', async () => ({ status: 204 }));
  const fail = (): Error => new Error('unexpected');
  const withResults = await executeControlPlaneRoute(
    resolveControlPlaneRoute(router, 'POST', '/with', fail),
    { tenant: 't' },
  );
  assert.deepEqual(withResults, { status: 200, results: { ok: true } });
  const without = await executeControlPlaneRoute(
    resolveControlPlaneRoute(router, 'POST', '/without', fail),
    { tenant: 't' },
  );
  assert.deepEqual(without, { status: 204 });
  assert.equal('results' in without, false);
});
