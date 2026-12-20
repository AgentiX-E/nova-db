import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeView, VIEW_LANGS } from '../src/store/view.ts';

function invalid(body: unknown, detail?: string): void {
  assert.throws(
    () => normalizeView(body),
    (error: unknown) => {
      const nova = error as { code?: string; detail?: string };
      assert.equal(nova.code, 'E_VALIDATION_FAILED');
      if (detail !== undefined) assert.match(nova.detail ?? '', new RegExp(detail));
      return true;
    },
  );
}

test('normalizes every supported view language', () => {
  assert.deepEqual(VIEW_LANGS, ['sql', 'cypher', 'ontology', 'shape', 'rules']);

  const sql = normalizeView({
    name: 'orders_sql',
    lang: 'sql',
    columns: { id: 'INT64', total: 'FLOAT[3]', label: 'STRING', active: 'BOOL', at: 'TIMESTAMP', ratio: 'FLOAT' },
  });
  assert.deepEqual(sql.declaration, {
    columns: { id: 'INT64', total: 'FLOAT[3]', label: 'STRING', active: 'BOOL', at: 'TIMESTAMP', ratio: 'FLOAT' },
  });
  assert.match(sql.digest, /^[0-9a-f]{64}$/);

  const cypher = normalizeView({
    name: 'graph_view',
    lang: 'cypher',
    nodes: [
      { label: 'Order', columns: { id: 'STRING' } },
      { label: 'Item', columns: { sku: 'STRING' } },
    ],
    edges: [{ type: 'CONTAINS', from: 'Order', to: 'Item' }],
  });
  assert.deepEqual(cypher.declaration.edges, [{ type: 'CONTAINS', from: 'Order', to: 'Item' }]);

  const minimalCypher = normalizeView({
    name: 'graph_only',
    lang: 'cypher',
    nodes: [{ label: 'Node', columns: { id: 'STRING' } }],
  });
  assert.deepEqual(minimalCypher.declaration.edges, []);

  const ontology = normalizeView({
    name: 'onto_view',
    lang: 'ontology',
    ruleSetId: 'ruleset_1',
    imports: ['https://example.test/onto.ttl'],
  });
  assert.deepEqual(ontology.declaration, { ruleSetId: 'ruleset_1', imports: ['https://example.test/onto.ttl'] });

  const bareOntology = normalizeView({ name: 'onto_bare', lang: 'ontology', ruleSetId: 'ruleset_2' });
  assert.deepEqual(bareOntology.declaration, { ruleSetId: 'ruleset_2', imports: [] });

  const shape = normalizeView({
    name: 'shape_view',
    lang: 'shape',
    targetClass: 'ex:Order',
    constraints: [
      { path: 'ex:id', minCount: 1, maxCount: 2, datatype: 'xsd:string', class: 'ex:Id' },
    ],
  });
  assert.deepEqual(shape.declaration.targetClass, 'ex:Order');

  const rules = normalizeView({
    name: 'rules_view',
    lang: 'rules',
    rules: [{ id: 'r1', body: 'ancestor(x, y) :- parent(x, y).' }],
    closurePolicy: 'RDFS',
  });
  assert.deepEqual(rules.declaration, {
    rules: [{ id: 'r1', body: 'ancestor(x, y) :- parent(x, y).' }],
    closurePolicy: 'RDFS',
  });

  const same = normalizeView({ name: 'orders_sql', lang: 'sql', columns: { id: 'INT64', total: 'FLOAT[3]', label: 'STRING', active: 'BOOL', at: 'TIMESTAMP', ratio: 'FLOAT' } });
  assert.equal(same.digest, sql.digest);
});

test('rejects malformed view envelopes and names', () => {
  invalid('not-an-object');
  invalid([]);
  invalid({ name: 'v', lang: 'json' });
  invalid({ name: 'v' });
  invalid({ name: '1bad', lang: 'sql', columns: { id: 'INT64' } });
  invalid({ name: 'v', lang: 'sql', columns: 'x' });
  invalid({ name: 'v', lang: 'sql', columns: {} });
  invalid({ name: 'v', lang: 'sql', columns: { 'bad-name': 'INT64' } });
  invalid({ name: 'v', lang: 'sql', columns: { id: 'DECIMAL' } });
  invalid({ name: 'v', lang: 'sql', columns: { id: 'FLOAT[0]' } });
  invalid({ name: 'v', lang: 'sql', columns: { id: 'INT64' }, extra: 1 });
});

test('rejects malformed cypher declarations', () => {
  invalid({ name: 'v', lang: 'cypher', nodes: 'x' });
  invalid({ name: 'v', lang: 'cypher', nodes: [] });
  invalid({ name: 'v', lang: 'cypher', nodes: ['x'] });
  invalid({ name: 'v', lang: 'cypher', nodes: [{ label: 'A', columns: { id: 'STRING' }, extra: 1 }] });
  invalid({ name: 'v', lang: 'cypher', nodes: [{ label: '1bad', columns: { id: 'STRING' } }] });
  invalid({
    name: 'v',
    lang: 'cypher',
    nodes: [
      { label: 'A', columns: { id: 'STRING' } },
      { label: 'A', columns: { id: 'STRING' } },
    ],
  });
  invalid({ name: 'v', lang: 'cypher', nodes: [{ label: 'A', columns: { id: 'STRING' } }], edges: 'x' });
  invalid({ name: 'v', lang: 'cypher', nodes: [{ label: 'A', columns: { id: 'STRING' } }], edges: ['x'] });
  invalid({
    name: 'v',
    lang: 'cypher',
    nodes: [{ label: 'A', columns: { id: 'STRING' } }],
    edges: [{ type: 'T', from: 'A', to: 'B', extra: 1 }],
  });
  invalid({
    name: 'v',
    lang: 'cypher',
    nodes: [{ label: 'A', columns: { id: 'STRING' } }],
    edges: [{ type: '1bad', from: 'A', to: 'A' }],
  });
  invalid({
    name: 'v',
    lang: 'cypher',
    nodes: [{ label: 'A', columns: { id: 'STRING' } }],
    edges: [{ type: 'T', from: 'A', to: 'Missing' }],
  });
});

test('rejects malformed ontology, shape and rules declarations', () => {
  invalid({ name: 'v', lang: 'ontology', ruleSetId: '1bad' });
  invalid({ name: 'v', lang: 'ontology', ruleSetId: 'r', imports: 'x' });
  invalid({ name: 'v', lang: 'ontology', ruleSetId: 'r', imports: [''] });
  invalid({ name: 'v', lang: 'ontology', ruleSetId: 'r', imports: ['x'.repeat(513)] });
  invalid({ name: 'v', lang: 'ontology', ruleSetId: 'r', imports: Array.from({ length: 65 }, (_, i) => `i${i}`) });
  invalid({ name: 'v', lang: 'ontology', ruleSetId: 'r', extra: true });

  invalid({ name: 'v', lang: 'shape', targetClass: '', constraints: [{ path: 'p', minCount: 1 }] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: 'x' });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: [] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: ['x'] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: [{ path: 'p', minCount: 1, extra: 1 }] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: [{ path: '', minCount: 1 }] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: [{ path: 'p' }] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: [{ path: 'p', minCount: -1 }] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: [{ path: 'p', maxCount: 1.5 }] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: [{ path: 'p', datatype: '' }] });
  invalid({ name: 'v', lang: 'shape', targetClass: 'C', constraints: [{ path: 'p', class: 7 }] });

  invalid({ name: 'v', lang: 'rules', rules: 'x', closurePolicy: 'NONE' });
  invalid({ name: 'v', lang: 'rules', rules: [], closurePolicy: 'NONE' });
  invalid({ name: 'v', lang: 'rules', rules: ['x'], closurePolicy: 'NONE' });
  invalid({ name: 'v', lang: 'rules', rules: [{ id: 'r', body: 'x', extra: 1 }], closurePolicy: 'NONE' });
  invalid({ name: 'v', lang: 'rules', rules: [{ id: '1bad', body: 'x' }], closurePolicy: 'NONE' });
  invalid({
    name: 'v',
    lang: 'rules',
    rules: [
      { id: 'r', body: 'a' },
      { id: 'r', body: 'b' },
    ],
    closurePolicy: 'NONE',
  });
  invalid({ name: 'v', lang: 'rules', rules: [{ id: 'r', body: '' }], closurePolicy: 'NONE' });
  invalid({ name: 'v', lang: 'rules', rules: [{ id: 'r', body: 'x' }], closurePolicy: 'OWL' });
  invalid({ name: 'v', lang: 'rules', rules: [{ id: 'r', body: 'x' }] });
});
