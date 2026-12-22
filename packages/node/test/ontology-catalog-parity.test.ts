import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NovaError as NodeNovaError,
  isNovaErrorCode,
} from '../src/errors.ts';
import {
  NovaError as OntologyNovaError,
  ONTOLOGY_ERROR_SPECS,
  planOntologySpawns,
  type OntologyErrorCode,
} from '@agentix-e/novadb-core-ontology';

test('core ontology error metadata matches the product error catalog', () => {
  for (const [code, spec] of Object.entries(ONTOLOGY_ERROR_SPECS)) {
    assert.equal(isNovaErrorCode(code), true, code);
    const product = new NodeNovaError(code as OntologyErrorCode);
    assert.equal(product.status, spec.status, code);
    assert.equal(product.title, spec.title, code);
    assert.equal(product.retryable, spec.retryable, code);
  }
});

test('single-node NovaError recognises ontology package errors across the package boundary', () => {
  const coreError = new OntologyNovaError('SPARQL_PARSE_ERROR', 'bad syntax', { expected: 'x' });
  assert.equal(coreError instanceof NodeNovaError, true);
  assert.equal(coreError instanceof OntologyNovaError, true);
  const nodeError = new NodeNovaError('SPARQL_PARSE_ERROR', 'bad syntax');
  assert.equal(nodeError instanceof NodeNovaError, true);
  assert.equal(nodeError instanceof OntologyNovaError, false);
  assert.equal(new Error('plain') instanceof NodeNovaError, false);
  assert.equal({ code: 'SPARQL_PARSE_ERROR' } instanceof NodeNovaError, false);
  assert.equal(
    Object.assign(new Error('unknown code'), {
      code: 'NOT_A_CODE',
      status: 400,
      title: 'x',
      retryable: false,
      toProblem: () => ({}),
    }) instanceof NodeNovaError,
    false,
  );
  assert.equal(
    planOntologySpawns(['ontology'])[0]?.worker,
    'ontology-worker',
  );
});
