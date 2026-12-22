import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError, ONTOLOGY_ERROR_SPECS, type OntologyErrorCode } from '../src/index.ts';

test('ontology error table produces problem bodies identical to the product contract', () => {
  const codes = Object.keys(ONTOLOGY_ERROR_SPECS) as OntologyErrorCode[];
  assert.ok(codes.includes('SPARQL_PARSE_ERROR'));
  assert.ok(codes.includes('SERVICE_IRI_NOT_ALLOWED'));
  assert.ok(codes.includes('E_FEDERATION_UNAVAILABLE'));
  for (const code of codes) {
    const spec = ONTOLOGY_ERROR_SPECS[code];
    const error = new NovaError(code);
    assert.equal(error.name, 'NovaError');
    assert.equal(error.code, code);
    assert.equal(error.status, spec.status);
    assert.equal(error.title, spec.title);
    assert.equal(error.retryable, spec.retryable);
    const body = error.toProblem();
    assert.equal(body.type, `urn:novadb:error:${code}`);
    assert.equal(body.status, spec.status);
    assert.equal(body.title, spec.title);
    assert.equal(body.code, code);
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
