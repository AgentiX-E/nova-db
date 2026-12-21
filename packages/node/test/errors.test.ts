import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNovaErrorCode } from '../src/errors.ts';

test('isNovaErrorCode recognises catalog codes and rejects unknown ones', () => {
  assert.equal(isNovaErrorCode('E_ITEM_NOT_FOUND'), true);
  assert.equal(isNovaErrorCode('E_INTERNAL'), true);
  assert.equal(isNovaErrorCode('E_NOT_IN_THE_CATALOG'), false);
  assert.equal(isNovaErrorCode('toString'), false);
});
