import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/http/router.ts';

interface Ctx {
  readonly tag: string;
}

test('router matches literals, parameters and decodes values', () => {
  const router = new Router<Ctx, string>();
  router.add('GET', '/tables/:table/items/:key', (_params, ctx) => `${ctx.tag}:item`);
  const match = router.match('GET', '/tables/orders/items/a%20b');
  assert.ok(match !== null && 'handler' in match);
  assert.equal(match.params.table, 'orders');
  assert.equal(match.params.key, 'a b');
  assert.equal(match.route, 'GET /tables/:table/items/:key');
  assert.equal(match.handler(match.params, { tag: 'x' }), 'x:item');
  assert.ok(router.match('GET', '/tables/orders/items/a/') !== null);
});

test('router reports method misses with allowed methods', () => {
  const router = new Router<Ctx, string>();
  router.add('GET', '/tables/:table', () => 'get');
  router.add('PATCH', '/tables/:table', () => 'patch');
  router.add('GET', '/tables', () => 'list');
  const miss = router.match('DELETE', '/tables/orders');
  assert.ok(miss !== null && 'allowed' in miss);
  assert.deepEqual(miss.allowed, ['GET', 'PATCH']);
  const miss2 = router.match('POST', '/tables');
  assert.ok(miss2 !== null && 'allowed' in miss2);
  assert.deepEqual(miss2.allowed, ['GET']);
});

test('router returns null for unknown paths and malformed escapes', () => {
  const router = new Router<Ctx, string>();
  router.add('GET', '/tables/:table', () => 'x');
  assert.equal(router.match('GET', '/unknown'), null);
  assert.equal(router.match('GET', '/tables/%E0%A4%A'), null);
});

test('router rejects duplicate routes', () => {
  const router = new Router<Ctx, string>();
  router.add('GET', '/a/:b', () => 'x');
  assert.throws(() => router.add('GET', '/a/:c', () => 'y'), { message: 'duplicate route GET /a/:c' });
  router.add('GET', '/', () => 'root');
  const root = router.match('GET', '/');
  assert.ok(root !== null && 'handler' in root);
  assert.equal(root.handler({}, { tag: '' }), 'root');
});
