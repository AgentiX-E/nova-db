import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envelope, isPlainObject, mergePatch } from '../src/envelope.ts';

test('envelope returns frozen five-key object with defaults', () => {
  const value = envelope({ ok: true }, { applied: 7 });
  assert.deepEqual(Object.keys(value).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  assert.equal(value.applied, 7);
  assert.equal(value.results.ok, true);
  assert.equal(value.degraded, false);
  assert.deepEqual(value.checks, {
    readBarrier: 'LOCAL_COMMIT',
    engineWriteDelta: 0,
    idempotentDuplicate: false,
    capabilities: [],
  });
  assert.deepEqual(value.explain, { projection: 'native', via: 'node', watermark: 7 });
  assert.ok(Object.isFrozen(value));
  assert.ok(Object.isFrozen(value.checks));
  assert.ok(Object.isFrozen(value.explain));
});

test('envelope accepts explicit options and deeply freezes results', () => {
  const nested = { list: [{ a: 1 }], flag: true };
  const value = envelope(nested, {
    applied: 3,
    idempotentDuplicate: true,
    degraded: true,
    readBarrier: 'READ_INDEX',
    capabilities: ['tables'],
    projection: 'sql',
    via: 'gateway',
  });
  assert.equal(value.degraded, true);
  assert.equal(value.applied, 3);
  assert.equal(value.checks.idempotentDuplicate, true);
  assert.equal(value.checks.readBarrier, 'READ_INDEX');
  assert.deepEqual(value.checks.capabilities, ['tables']);
  assert.deepEqual(value.explain, { projection: 'sql', via: 'gateway', watermark: 3 });
  assert.ok(Object.isFrozen(nested));
  assert.ok(Object.isFrozen(nested.list));
  assert.ok(Object.isFrozen(nested.list[0]));
  assert.equal(envelope([1, 2], { applied: 1 }).results.length, 2);
  assert.equal(envelope(null, { applied: 0 }).results, null);
});

test('isPlainObject discriminates objects from arrays and primitives', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject('x'), false);
  assert.equal(isPlainObject(3), false);
});

test('mergePatch follows RFC 7386 semantics', () => {
  assert.deepEqual(mergePatch({ a: 1, b: 2 }, { b: null, c: 3 }), { a: 1, c: 3 });
  assert.deepEqual(mergePatch({ nested: { a: 1, b: 2 } }, { nested: { b: null, c: 3 } }), {
    nested: { a: 1, c: 3 },
  });
  assert.deepEqual(mergePatch('scalar', { a: 1 }), { a: 1 });
  assert.deepEqual(mergePatch({ a: 1 }, { a: { nested: true } }), { a: { nested: true } });
  assert.deepEqual(mergePatch({ a: 1 }, [1, 2]), [1, 2]);
  assert.equal(mergePatch({ a: 1 }, 5), 5);
});
