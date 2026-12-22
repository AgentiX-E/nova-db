import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BUILTIN_CONNECTOR_KINDS,
  VIRTUALIZATION_CAPABILITIES,
  NovaError,
  connectorCapabilities,
  createConnectorRegistry,
  createVirtualizationGateway,
  isVirtualizationErrorCode,
  parseConnectorRegistration,
} from '../src/index.ts';
import type { VirtualizationGatewayHost, VirtualizationHttpContext, VirtualizationHttpReply } from '../src/index.ts';

test('virtualization manifest, catalogue and error problem statuses', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest['name'], '@agentix-e/novadb-virtualization');
  assert.deepEqual(manifest['dependencies'], {});
  assert.equal(manifest['bin'], undefined);
  assert.deepEqual([...VIRTUALIZATION_CAPABILITIES], [
    'virtualization.connectors',
    'virtualization.trino',
    'virtualization.spi',
    'virtualization.duckdb',
    'virtualization.federation',
  ]);
  assert.deepEqual([...BUILTIN_CONNECTOR_KINDS], ['novadb', 'postgres', 'mysql', 'duckdb', 'trino', 'aws-s3', 'gcp-gcs']);
  assert.equal(isVirtualizationErrorCode('E_CONNECTOR_CONFLICT'), true);
  assert.equal(isVirtualizationErrorCode('E_UNKNOWN'), false);
  const problem = new NovaError('E_CONNECTOR_KIND_UNKNOWN').toProblem();
  assert.equal(problem.status, 404);
  assert.equal(problem.retryable, false);
  assert.equal(problem.detail, undefined);
  assert.equal(problem.context, undefined);
  const detailed = new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'bad', { field: 'kind' }).toProblem();
  assert.equal(detailed.detail, 'bad');
  assert.deepEqual(detailed.context, { field: 'kind' });
  const fallback = new NovaError('E_UNDECLARED');
  assert.equal(fallback.status, 500);
  assert.equal(fallback.retryable, true);
});

test('connector registrations validate fields, kinds, refs and priorities', () => {
  const base = { id: 'c1', kind: 'postgres', location: 'postgres://host/db' };
  assert.deepEqual(parseConnectorRegistration(base), {
    id: 'c1',
    kind: 'postgres',
    location: 'postgres://host/db',
    credentialsRef: null,
    priority: 100,
  });
  const full = parseConnectorRegistration({ ...base, credentialsRef: 'pg://default', priority: 50 });
  assert.equal(full.credentialsRef, 'pg://default');
  assert.equal(full.priority, 50);
  const thirdParty = parseConnectorRegistration({ id: 'x1', kind: 'x-acme-driver', location: 'acme://host' });
  assert.equal(thirdParty.kind, 'x-acme-driver');
  assert.deepEqual([...connectorCapabilities('novadb')], ['read']);
  assert.deepEqual([...connectorCapabilities('postgres')], ['read', 'write']);

  assert.throws(() => parseConnectorRegistration(null), NovaError);
  assert.throws(() => parseConnectorRegistration({ ...base, extra: true }), NovaError);
  assert.throws(() => parseConnectorRegistration({ kind: 'postgres', location: 'x' }), NovaError);
  assert.throws(() => parseConnectorRegistration({ id: ' ', kind: 'postgres', location: 'x' }), NovaError);
  assert.throws(() => parseConnectorRegistration({ id: 'c1', kind: 'oracle', location: 'x' }), NovaError);
  assert.throws(() => parseConnectorRegistration({ id: 'c1', kind: 'X-Bad', location: 'x' }), NovaError);
  assert.throws(() => parseConnectorRegistration({ id: 'c1', kind: 'postgres', location: '' }), NovaError);
  assert.throws(
    () => parseConnectorRegistration({ ...base, credentialsRef: ' ' }),
    NovaError,
  );
  assert.throws(() => parseConnectorRegistration({ ...base, priority: 'high' }), NovaError);
  assert.throws(() => parseConnectorRegistration({ ...base, priority: 1.5 }), NovaError);
  assert.throws(() => parseConnectorRegistration({ ...base, priority: -1 }), NovaError);
  assert.throws(() => parseConnectorRegistration({ ...base, priority: 1001 }), NovaError);
});

test('connector registry resolves candidates by priority then id', () => {
  const registry = createConnectorRegistry();
  assert.deepEqual([...registry.list(undefined)], []);
  registry.register({ id: 'b-pg', kind: 'postgres', location: 'pg://b', priority: 100 });
  registry.register({ id: 'a-pg', kind: 'postgres', location: 'pg://a', priority: 100 });
  registry.register({ id: 'top-pg', kind: 'postgres', location: 'pg://t', priority: 200 });
  registry.register({ id: 's3', kind: 'aws-s3', location: 's3://bucket', priority: 150 });
  registry.register({ id: 'x1', kind: 'x-acme', location: 'acme://a', priority: 10 });
  const all = registry.list(undefined);
  assert.deepEqual(all.map((entry) => entry.id), ['s3', 'top-pg', 'a-pg', 'b-pg', 'x1']);
  assert.deepEqual(registry.list('postgres').map((entry) => entry.id), ['top-pg', 'a-pg', 'b-pg']);
  assert.equal(all.find((entry) => entry.id === 's3')?.capabilities.length, 2);
  assert.deepEqual(registry.resolve('postgres'), {
    selected: 'top-pg',
    reason: 'priority=200',
    candidates: ['top-pg', 'a-pg', 'b-pg'],
  });
  const tied = createConnectorRegistry();
  tied.register({ id: 'b', kind: 'trino', location: 'trino://b' });
  tied.register({ id: 'a', kind: 'trino', location: 'trino://a' });
  tied.register({ id: 'z', kind: 'trino', location: 'trino://z' });
  tied.register({ id: 'm', kind: 'trino', location: 'trino://m' });
  assert.deepEqual(tied.list('trino').map((entry) => entry.id), ['a', 'b', 'm', 'z']);
  assert.equal(tied.resolve('trino').selected, 'a');
  assert.throws(() => registry.register({ id: 's3', kind: 'aws-s3', location: 's3://again' }), NovaError);
  assert.throws(() => registry.resolve('mysql'), NovaError);
  assert.throws(() => registry.resolve(''), NovaError);
});

test('virtualization gateway lists, registers and resolves connectors', () => {
  const gateway = createVirtualizationGateway();
  assert.equal(gateway.capability, 'virtualization');
  const routes = new Map<string, (ctx: VirtualizationHttpContext) => VirtualizationHttpReply>();
  const host: VirtualizationGatewayHost = {
    lsn: () => 21,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  assert.deepEqual([...routes.keys()], [
    'GET /control/connectors',
    'POST /control/connectors',
    'POST /control/connectors/resolve',
  ]);
  const ctx = (body: unknown, url: string): VirtualizationHttpContext => ({
    tenant: 'acme',
    body,
    url: new URL(url),
  });
  const registered = routes.get('POST /control/connectors')!(
    ctx({ id: 'pg-1', kind: 'postgres', location: 'postgres://db1' }, 'http://localhost/control/connectors'),
  );
  assert.equal(registered.applied, 21);
  assert.deepEqual((registered.results as Record<string, unknown>)['connector'], {
    id: 'pg-1',
    kind: 'postgres',
    location: 'postgres://db1',
    credentialsRef: null,
    priority: 100,
  });
  routes.get('POST /control/connectors')!(
    ctx({ id: 's3-1', kind: 'aws-s3', location: 's3://b' }, 'http://localhost/control/connectors'),
  );
  const listed = routes.get('GET /control/connectors')!(ctx(undefined, 'http://localhost/control/connectors'));
  assert.equal((listed.results as { connectors: unknown[] }).connectors.length, 2);
  const filtered = routes.get('GET /control/connectors')!(
    ctx(undefined, 'http://localhost/control/connectors?kind=postgres'),
  );
  assert.equal((filtered.results as { connectors: unknown[] }).connectors.length, 1);
  const resolved = routes.get('POST /control/connectors/resolve')!(
    ctx({ kind: 'postgres' }, 'http://localhost/control/connectors/resolve'),
  );
  assert.equal((resolved.results as Record<string, unknown>)['selected'], 'pg-1');
  assert.throws(
    () => routes.get('POST /control/connectors/resolve')!(ctx(null, 'http://localhost/control/connectors/resolve')),
    NovaError,
  );
  assert.throws(
    () => routes.get('POST /control/connectors/resolve')!(ctx('bad', 'http://localhost/control/connectors/resolve')),
    NovaError,
  );
  assert.throws(
    () => routes.get('POST /control/connectors/resolve')!(ctx({ kind: 'mysql' }, 'http://localhost/control/connectors/resolve')),
    NovaError,
  );
});
