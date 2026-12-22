import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError, isNovaErrorCode } from '../src/errors.ts';

test('isNovaErrorCode recognises catalog codes and rejects unknown ones', () => {
  assert.equal(isNovaErrorCode('E_ITEM_NOT_FOUND'), true);
  assert.equal(isNovaErrorCode('E_INTERNAL'), true);
  assert.equal(isNovaErrorCode('E_NOT_IN_THE_CATALOG'), false);
  assert.equal(isNovaErrorCode('toString'), false);
});

test('NovaError recognises structured errors from extension packages', () => {
  const structural = Object.assign(new Error('external'), {
    code: 'E_AI_BAD_REQUEST',
    status: 422,
    title: 'AI request or provider descriptor is malformed',
    retryable: false,
    toProblem: () => ({}),
  });
  assert.equal(structural instanceof NovaError, true);
  assert.equal(new Error('plain') instanceof NovaError, false);
  assert.equal(({} as unknown) instanceof NovaError, false);
  assert.equal(Object.assign(new Error('unknown'), { ...structural, code: 'E_NOT_IN_CATALOG' }) instanceof NovaError, false);
  assert.equal(
    Object.assign(new Error('incomplete'), {
      code: 'E_AI_BAD_REQUEST',
      status: 422,
      title: 'x',
      retryable: 'no',
      toProblem: () => ({}),
    }) instanceof NovaError,
    false,
  );
});
