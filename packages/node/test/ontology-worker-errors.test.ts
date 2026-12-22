import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError, isNovaErrorCode } from '../src/errors.ts';

const ONTOLOGY_CODES = [
  'BAD_FEDERATED_RESPONSE',
  'DL_CLASSIFICATION_PENDING',
  'E_FEDERATION_UNAVAILABLE',
  'E_NOT_FOUND',
  'E_SEMANTIC_UNSUPPORTED',
  'E_VALIDATION_FAILED',
  'FANOUT_SUM_REJECTED',
  'FEDERATED_REMOTE_FAILED',
  'FEDERATED_SILENT_REJECTED',
  'FEDERATED_SNAPSHOT_UNANCHORED',
  'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED',
  'ONTOLOGY_INCONSISTENT',
  'ONTOLOGY_POISON_GRAPH',
  'OWL_DL_FULL_REASONING_UNSUPPORTED',
  'SERVICE_IRI_NOT_ALLOWED',
  'SERVICE_QUOTA_EXCEEDED',
  'SERVICE_TIMEOUT',
  'SERVICE_UNAUTHORIZED',
  'SPARQL_PARSE_ERROR',
  'SPARQL_PATH_BUDGET_EXCEEDED',
  'SPARQL_POISON_GRAPH',
  'WRITE_STATEMENT_REJECTED',
] as const;

test('every ontology projection error code maps to a catalog problem body', () => {
  assert.equal(ONTOLOGY_CODES.length, 22);
  for (const code of ONTOLOGY_CODES) {
    assert.equal(isNovaErrorCode(code), true, code);
    const error = new NovaError(code);
    assert.equal(error.name, 'NovaError');
    assert.equal(error.code, code);
    assert.equal(typeof error.status, 'number');
    assert.ok(error.status >= 400 && error.status < 600);
    assert.equal(typeof error.title, 'string');
    assert.equal(typeof error.retryable, 'boolean');
    const body = error.toProblem();
    assert.equal(body.type, `urn:novadb:error:${code}`);
    assert.equal(body.status, error.status);
    assert.equal(body.title, error.title);
    assert.equal(body.code, code);
    assert.equal(body.retryable, error.retryable);
    assert.equal(body.engineWriteDelta, 0);
    assert.equal('detail' in body, false);
    assert.equal('context' in body, false);
  }
  const detailed = new NovaError('SPARQL_POISON_GRAPH', 'too many nodes', { seen: 9 });
  assert.equal(detailed.message, 'too many nodes');
  assert.equal(detailed.detail, 'too many nodes');
  assert.deepEqual(detailed.context, { seen: 9 });
  const body = detailed.toProblem();
  assert.equal(body.detail, 'too many nodes');
  assert.deepEqual(body.context, { seen: 9 });
});

test('NovaError instanceof rejects ordinary errors and forged shapes', () => {
  assert.equal(new Error('plain') instanceof NovaError, false);
  const forged = Object.assign(new Error('forged'), {
    code: 'E_VALIDATION_FAILED',
    status: 400,
    title: 'Validation failed',
    retryable: false,
  });
  assert.equal(forged instanceof NovaError, false);
  assert.equal(new NovaError('E_VALIDATION_FAILED') instanceof NovaError, true);
});
