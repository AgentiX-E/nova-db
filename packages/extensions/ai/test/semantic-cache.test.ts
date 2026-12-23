import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LlmChatResponse } from '@agentix-e/novadb-specs';
import { NovaError } from '@agentix-e/novadb-extension-ai';
import { SemanticCache } from '@agentix-e/novadb-extension-ai';

function response(overrides: Partial<LlmChatResponse> = {}): LlmChatResponse {
  return {
    content: 'ok',
    reasoningContent: null,
    finishReason: 'stop',
    model: 'm',
    usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 },
    ...overrides,
  };
}

function assertCorrupt(fn: () => unknown, detail: string | RegExp): void {
  let captured: unknown;
  assert.throws(fn, (error: unknown) => {
    captured = error;
    return true;
  });
  assert.ok(captured instanceof NovaError);
  assert.equal(captured.code, 'E_AI_STATE_CORRUPT');
  const text = captured.detail ?? '';
  if (typeof detail === 'string') assert.equal(text, detail);
  else assert.match(text, detail);
}

test('SemanticCache matches by cosine threshold with bucket and tenant isolation', () => {
  const cache = new SemanticCache(8);
  cache.set('acme', 'bucket-a', 'hello', [2, 0], response());
  const hit = cache.lookup('acme', 'bucket-a', [5, 0], 1);
  assert.notEqual(hit, null);
  assert.equal(hit?.similarity, 1);
  assert.deepEqual(hit?.response, response());
  assert.equal(hit?.response.cached, undefined);

  // Below-threshold vectors miss without touching stored entries.
  assert.equal(cache.lookup('acme', 'bucket-a', [0.5, 0.5], 0.92), null);
  assert.equal(cache.lookup('acme', 'bucket-a', [0.99, 0.1], 0.999), null);
  // Zero vectors yield zero similarity.
  assert.equal(cache.lookup('acme', 'bucket-a', [0, 0], 0.01), null);
  // Dimension mismatches are skipped instead of comparing truncated vectors.
  cache.set('acme', 'bucket-b', 'wide', [1, 0, 0], response({ content: 'wide' }));
  assert.equal(cache.lookup('acme', 'bucket-b', [1, 0], 0.5), null);
  // Bucket and tenant isolation.
  cache.set('acme', 'bucket-c', 'other', [0, 1], response({ content: 'other' }));
  assert.equal(cache.lookup('acme', 'bucket-c', [1, 0], 0.5), null);
  assert.equal(cache.lookup('beta', 'bucket-a', [1, 0], 0.5), null);

  assert.deepEqual(cache.snapshot('acme'), {
    entries: 3,
    hits: 1,
    misses: 5,
    savedTokens: 8,
  });
  assert.deepEqual(cache.snapshot('beta'), { entries: 0, hits: 0, misses: 1, savedTokens: 0 });
  assert.deepEqual(cache.snapshot('gamma'), { entries: 0, hits: 0, misses: 0, savedTokens: 0 });

  // Re-storing the same tenant/bucket/text replaces in place without growing entries.
  cache.set('acme', 'bucket-a', 'hello', [1, 0], response({ content: 'new' }));
  assert.equal(cache.snapshot('acme').entries, 3);
  assert.equal(cache.lookup('acme', 'bucket-a', [1, 0], 1)?.response.content, 'new');

  // The closest entry wins when several entries share a bucket.
  cache.set('acme', 'bucket-a', 'farewell', [0, 1], response({ content: 'farewell' }));
  const nearest = cache.lookup('acme', 'bucket-a', [0.1, 0.9], 0.5);
  assert.equal(nearest?.response.content, 'farewell');
});

test('SemanticCache keeps LRU order, copies responses and evicts the coldest tenant entry', () => {
  const cache = new SemanticCache(2);
  const withTools = response({
    content: '',
    reasoningContent: 'thought',
    finishReason: 'tool_calls',
    toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
    usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, reasoningTokens: 2 },
  });
  cache.set('a', 'b', 'first', [1, 0], withTools);
  const hit = cache.lookup('a', 'b', [1, 0], 1);
  assert.deepEqual(hit?.response, withTools);
  assert.notEqual(hit?.response, withTools);
  assert.notEqual(hit?.response.toolCalls, withTools.toolCalls);
  assert.notEqual(hit?.response.toolCalls?.[0], withTools.toolCalls?.[0]);
  assert.deepEqual(withTools.toolCalls?.[0]?.function, { name: 'lookup', arguments: '{}' });
  assert.equal(hit?.response.usage.reasoningTokens, 2);

  cache.set('b', 'b', 'second', [1, 0], response());
  // Refreshing tenant a makes tenant b the least recently used entry.
  assert.notEqual(cache.lookup('a', 'b', [1, 0], 1), null);
  cache.set('c', 'b', 'third', [1, 0], response());
  assert.equal(cache.snapshot('b').entries, 0);
  assert.equal(cache.snapshot('a').entries, 1);
  assert.equal(cache.snapshot('c').entries, 1);
  assert.equal(cache.lookup('b', 'b', [1, 0], 1), null);
  assert.equal(cache.lookup('a', 'b', [1, 0], 1)?.response.toolCalls?.length, 1);
  // Responses without reasoning tokens keep the field absent and clone cleanly.
  assert.equal(cache.lookup('c', 'b', [1, 0], 1)?.response.usage.reasoningTokens, undefined);
});

test('SemanticCache exports and restores entries, stats and counters', () => {
  const cache = new SemanticCache(4);
  cache.set('zeta', 'bucket', 'a', [1, 0], response());
  cache.set('alpha', 'bucket', 'b', [0, 1], response({ content: 'b' }));
  assert.notEqual(cache.lookup('alpha', 'bucket', [0, 1], 1), null);
  assert.equal(cache.lookup('alpha', 'bucket', [1, 0], 1), null);
  const exported = cache.exportState();
  assert.deepEqual(Object.keys(exported.stats), ['alpha', 'zeta']);
  assert.equal(exported.entries.length, 2);

  const restored = new SemanticCache(4);
  restored.restoreState(JSON.parse(JSON.stringify(exported)));
  assert.deepEqual(restored.exportState(), exported);
  assert.equal(restored.lookup('alpha', 'bucket', [0, 1], 1)?.response.content, 'b');
  assert.deepEqual(restored.snapshot('alpha'), {
    entries: 1,
    hits: 2,
    misses: 1,
    savedTokens: 16,
  });
  assert.deepEqual(restored.snapshot('zeta'), { entries: 1, hits: 0, misses: 0, savedTokens: 0 });

  // Stats for a tenant without entries and entries for a tenant without stats both restore.
  const mixed = new SemanticCache(4);
  mixed.restoreState({
    entries: [
      {
        key: 'a'.repeat(64),
        tenant: 'solo',
        bucket: 'bucket',
        vector: [1, 0],
        response: response(),
      },
    ],
    stats: { empty: { hits: 1, misses: 2, savedTokens: 0 } },
  });
  assert.deepEqual(mixed.snapshot('solo'), { entries: 1, hits: 0, misses: 0, savedTokens: 0 });
  assert.deepEqual(mixed.snapshot('empty'), { entries: 0, hits: 1, misses: 2, savedTokens: 0 });

  // Restored responses keep optional tool calls and reasoning token usage.
  const rich = new SemanticCache(4);
  rich.restoreState({
    entries: [
      {
        key: 'c'.repeat(64),
        tenant: 'acme',
        bucket: 'bucket',
        vector: [1, 0],
        response: response({
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } },
          ],
          usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, reasoningTokens: 2 },
        }),
      },
    ],
    stats: {},
  });
  const richHit = rich.lookup('acme', 'bucket', [1, 0], 1);
  assert.equal(richHit?.response.toolCalls?.[0]?.function.name, 'lookup');
  assert.equal(richHit?.response.usage.reasoningTokens, 2);
  assert.deepEqual(rich.exportState().entries[0]?.response.toolCalls, [
    { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } },
  ]);
});

test('SemanticCache rejects corrupt persisted state', () => {
  const validEntry = {
    key: 'b'.repeat(64),
    tenant: 'acme',
    bucket: 'bucket',
    vector: [1, 0],
    response: response(),
  };
  const valid = { entries: [validEntry], stats: {} };
  const cases: readonly [unknown, string | RegExp][] = [
    [null, 'semanticCache must be an object'],
    [{ entries: 'x', stats: {} }, 'semanticCache.entries must be an array'],
    [{ entries: [null], stats: {} }, 'semanticCache.entries[0] must be an object'],
    [
      { entries: [{ ...validEntry, key: '' }], stats: {} },
      'semanticCache.entries[0].key must be a non-empty string',
    ],
    [{ entries: [{ ...validEntry, key: 'nope' }], stats: {} }, /key must be a sha256 hex digest/],
    [
      { entries: [validEntry, { ...validEntry }], stats: {} },
      'semanticCache.entries[1].key is duplicated',
    ],
    [
      { entries: [{ ...validEntry, tenant: '' }], stats: {} },
      'semanticCache.entries[0].tenant must be a non-empty string',
    ],
    [
      { entries: [{ ...validEntry, bucket: 7 }], stats: {} },
      'semanticCache.entries[0].bucket must be a non-empty string',
    ],
    [
      { entries: [{ ...validEntry, vector: [] }], stats: {} },
      'semanticCache.entries[0].vector must be a non-empty numeric array',
    ],
    [
      { entries: [{ ...validEntry, vector: [1, 'x'] }], stats: {} },
      'semanticCache.entries[0].vector entries must be finite numbers',
    ],
    [
      { entries: [{ ...validEntry, vector: [1, Number.POSITIVE_INFINITY] }], stats: {} },
      'semanticCache.entries[0].vector entries must be finite numbers',
    ],
    [
      { entries: [{ ...validEntry, response: null }], stats: {} },
      'semanticCache.entries[0].response must be an object',
    ],
    [
      { entries: [{ ...validEntry, response: { ...response(), extra: 1 } }], stats: {} },
      'unknown semanticCache.entries[0].response key extra',
    ],
    [
      { entries: [{ ...validEntry, response: { ...response(), content: 7 } }], stats: {} },
      'semanticCache.entries[0].response.content must be a string',
    ],
    [
      { entries: [{ ...validEntry, response: { ...response(), reasoningContent: 7 } }], stats: {} },
      'semanticCache.entries[0].response.reasoningContent must be a string or null',
    ],
    [
      { entries: [{ ...validEntry, response: { ...response(), finishReason: '' } }], stats: {} },
      'semanticCache.entries[0].response.finishReason must be a non-empty string',
    ],
    [
      { entries: [{ ...validEntry, response: { ...response(), model: 7 } }], stats: {} },
      'semanticCache.entries[0].response.model must be a non-empty string',
    ],
    [
      {
        entries: [
          { ...validEntry, response: { ...response(), toolCalls: { id: 'x' } } },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.toolCalls must be an array',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              toolCalls: [{ id: 'x', type: 'function', function: { name: 'f', arguments: '{}' }, extra: 1 }],
            },
          },
        ],
        stats: {},
      },
      'unknown semanticCache.entries[0].response.toolCalls[0] key extra',
    ],
    [
      {
        entries: [{ ...validEntry, response: { ...response(), toolCalls: [null] } }],
        stats: {},
      },
      'semanticCache.entries[0].response.toolCalls[0] must be an object',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              toolCalls: [{ id: '', type: 'function', function: { name: 'f', arguments: '{}' } }],
            },
          },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.toolCalls[0].id must be a non-empty string',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: { ...response(), toolCalls: [{ id: 'x', type: 'other', function: {} }] },
          },
        ],
        stats: {},
      },
      "semanticCache.entries[0].response.toolCalls[0].type must be 'function'",
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              toolCalls: [{ id: 'x', type: 'function', function: null }],
            },
          },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.toolCalls[0].function must be an object',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              toolCalls: [{ id: 'x', type: 'function', function: {} }],
            },
          },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.toolCalls[0].function.name must be a non-empty string',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              toolCalls: [{ id: 'x', type: 'function', function: { name: 'f' } }],
            },
          },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.toolCalls[0].function.arguments must be a non-empty string',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              toolCalls: [{ id: 'x', type: 'function', function: { name: 'f', arguments: '{}', extra: 1 } }],
            },
          },
        ],
        stats: {},
      },
      'unknown semanticCache.entries[0].response.toolCalls[0].function key extra',
    ],
    [
      { entries: [{ ...validEntry, response: { ...response(), usage: null } }], stats: {} },
      'semanticCache.entries[0].response.usage must be an object',
    ],
    [
      {
        entries: [{ ...validEntry, response: { ...response(), usage: { ...response().usage, extra: 1 } } }],
        stats: {},
      },
      'unknown semanticCache.entries[0].response.usage key extra',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              usage: { promptTokens: -1, completionTokens: 0, totalTokens: 0 },
            },
          },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.usage.promptTokens must be a non-negative integer',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              usage: { promptTokens: 0, completionTokens: -1, totalTokens: 0 },
            },
          },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.usage.completionTokens must be a non-negative integer',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              usage: { promptTokens: 0, completionTokens: 0, totalTokens: -1 },
            },
          },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.usage.totalTokens must be a non-negative integer',
    ],
    [
      {
        entries: [
          {
            ...validEntry,
            response: {
              ...response(),
              usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: -1 },
            },
          },
        ],
        stats: {},
      },
      'semanticCache.entries[0].response.usage.reasoningTokens must be a non-negative integer',
    ],
    [{ entries: [], stats: null }, 'semanticCache.stats must be an object'],
    [{ entries: [], stats: { '': { hits: 0, misses: 0, savedTokens: 0 } } }, /stats key must be a non-empty string/],
    [{ entries: [], stats: { acme: null } }, 'semanticCache.stats.acme must be an object'],
    [{ entries: [], stats: { acme: { hits: -1, misses: 0, savedTokens: 0 } } }, /hits must be a non-negative integer/],
    [{ entries: [], stats: { acme: { hits: 0, misses: -1, savedTokens: 0 } } }, /misses must be a non-negative integer/],
    [{ entries: [], stats: { acme: { hits: 0, misses: 0, savedTokens: -1 } } }, /savedTokens must be a non-negative integer/],
  ];
  for (const [value, detail] of cases) {
    assertCorrupt(() => new SemanticCache(2).restoreState(value), detail);
  }
  assertCorrupt(
    () => new SemanticCache(0).restoreState(JSON.parse(JSON.stringify(valid))),
    'semanticCache.entries exceeds maxEntries',
  );
  // A single valid entry fits the capacity of one.
  const one = new SemanticCache(1);
  one.restoreState(JSON.parse(JSON.stringify(valid)));
  assert.equal(one.snapshot('acme').entries, 1);
});
