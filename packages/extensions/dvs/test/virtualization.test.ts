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
  parseNovadbEndpoint,
} from '../src/index.ts';
import type {
  VirtualizationGatewayHost,
  VirtualizationHttpContext,
  VirtualizationHttpReply,
} from '../src/index.ts';

test('virtualization manifest, catalogue and error problem statuses', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest['name'], '@agentix-e/novadb-extension-dvs');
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
  for (const code of [
    'E_CONNECTOR_CONFLICT',
    'E_CONNECTOR_UNKNOWN',
    'E_CAPABILITY_UNSUPPORTED',
    'E_CONNECTOR_UNREACHABLE',
    'E_PEER_REFUSED',
    'E_PEER_PROTOCOL',
    'E_DECISION_UNKNOWN',
    'E_TIE_BROKEN',
    'E_REGISTRY_FROZEN',
  ]) {
    assert.equal(isVirtualizationErrorCode(code), true, code);
  }
  assert.equal(isVirtualizationErrorCode('E_UNKNOWN'), false);
  const problem = new NovaError('E_CONNECTOR_KIND_UNKNOWN').toProblem();
  assert.equal(problem.status, 404);
  assert.equal(problem.retryable, false);
  assert.equal(problem.detail, undefined);
  assert.equal(problem.context, undefined);
  const detailed = new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'bad', { field: 'kind' }).toProblem();
  assert.equal(detailed.detail, 'bad');
  assert.deepEqual(detailed.context, { field: 'kind' });
  const unreachable = new NovaError('E_CONNECTOR_UNREACHABLE').toProblem();
  assert.equal(unreachable.status, 502);
  assert.equal(unreachable.retryable, true);
  const refused = new NovaError('E_PEER_REFUSED').toProblem();
  assert.equal(refused.status, 502);
  assert.equal(refused.retryable, true);
  const protocol = new NovaError('E_PEER_PROTOCOL').toProblem();
  assert.equal(protocol.status, 502);
  assert.equal(protocol.retryable, true);
  assert.equal(new NovaError('E_CONNECTOR_UNKNOWN').toProblem().status, 404);
  assert.equal(new NovaError('E_CAPABILITY_UNSUPPORTED').toProblem().status, 409);
  assert.equal(new NovaError('E_DECISION_UNKNOWN').toProblem().status, 404);
  assert.equal(new NovaError('E_TIE_BROKEN').toProblem().status, 409);
  assert.equal(new NovaError('E_REGISTRY_FROZEN').toProblem().status, 409);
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
    tenant: '*',
    credentialsRef: null,
    priority: 100,
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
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

test('novadb connector locations accept only novadb://host[:port]', () => {
  const registration = parseConnectorRegistration({
    id: 'peer',
    kind: 'novadb',
    location: 'novadb://Peer.Local:8080',
  });
  assert.equal(registration.location, 'novadb://Peer.Local:8080');
  assert.equal(parseNovadbEndpoint('novadb://Peer.Local:8080'), 'http://peer.local:8080');
  assert.equal(parseNovadbEndpoint('novadb://peer-1'), 'http://peer-1');
  assert.equal(parseNovadbEndpoint('novadb://127.0.0.1:65535'), 'http://127.0.0.1:65535');
  for (const location of [
    'http://peer:8080',
    'novadb://',
    'novadb:///path',
    'novadb://peer/path',
    'novadb://user@peer',
    'novadb://peer:0',
    'novadb://peer:65536',
    'novadb://peer:abc',
    'novadb://peer?x=1',
    'novadb://peer#frag',
    'novadb://-bad',
  ]) {
    assert.throws(
      () => parseNovadbEndpoint(location),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_VIRTUALIZATION_BAD_REQUEST' && error.status === 422,
      location,
    );
  }
  assert.throws(
    () => parseConnectorRegistration({ id: 'peer', kind: 'novadb', location: 'novadb://peer/path' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VIRTUALIZATION_BAD_REQUEST',
  );
});

test('connector registry resolves by priority, rejects ties and freezes after resolve', () => {
  const registry = createConnectorRegistry();
  assert.deepEqual([...registry.list(undefined)], []);
  assert.equal(registry.get('missing'), undefined);
  registry.register({ id: 'b-pg', kind: 'postgres', location: 'pg://b', priority: 100 });
  registry.register({ id: 'a-pg', kind: 'postgres', location: 'pg://a', priority: 100 });
  registry.register({ id: 'top-pg', kind: 'postgres', location: 'pg://t', priority: 200 });
  registry.register({ id: 's3', kind: 'aws-s3', location: 's3://bucket', priority: 150 });
  registry.register({ id: 'x1', kind: 'x-acme', location: 'acme://a', priority: 10 });
  assert.equal(registry.get('a-pg')?.location, 'pg://a');
  const all = registry.list(undefined);
  assert.deepEqual(all.map((entry) => entry.id), ['s3', 'top-pg', 'a-pg', 'b-pg', 'x1']);
  assert.deepEqual(registry.list('postgres').map((entry) => entry.id), ['top-pg', 'a-pg', 'b-pg']);
  assert.equal(all.find((entry) => entry.id === 's3')?.capabilities.length, 2);
  assert.throws(
    () => registry.register({ id: 's3', kind: 'aws-s3', location: 's3://again' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_CONNECTOR_CONFLICT',
  );
  assert.throws(
    () => registry.update('missing', { kind: 'postgres', location: 'pg://missing' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_CONNECTOR_UNKNOWN',
  );
  assert.throws(
    () => registry.update('b-pg', 'nope'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VIRTUALIZATION_BAD_REQUEST',
  );
  assert.throws(
    () => registry.update('b-pg', { id: 'other', kind: 'postgres', location: 'pg://x' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VIRTUALIZATION_BAD_REQUEST',
  );
  assert.throws(
    () => registry.remove('missing'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_CONNECTOR_UNKNOWN',
  );
  assert.throws(
    () => registry.resolve(''),
    (error: unknown) => error instanceof NovaError && error.code === 'E_VIRTUALIZATION_BAD_REQUEST',
  );
  assert.throws(
    () => registry.resolve('mysql'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_CONNECTOR_KIND_UNKNOWN',
  );
  assert.deepEqual(registry.resolve('postgres'), {
    selected: 'top-pg',
    reason: 'priority=200',
    candidates: ['top-pg', 'a-pg', 'b-pg'],
  });
  for (const attempt of [
    () => registry.register({ id: 'late', kind: 'postgres', location: 'pg://late' }),
    () => registry.update('b-pg', { kind: 'postgres', location: 'pg://b', priority: 300 }),
    () => registry.remove('b-pg'),
  ]) {
    assert.throws(
      attempt,
      (error: unknown) => error instanceof NovaError && error.code === 'E_REGISTRY_FROZEN' && error.status === 409,
    );
  }
  const tied = createConnectorRegistry();
  tied.register({ id: 'b', kind: 'trino', location: 'trino://b' });
  tied.register({ id: 'a', kind: 'trino', location: 'trino://a' });
  tied.register({ id: 'z', kind: 'trino', location: 'trino://z' });
  tied.register({ id: 'm', kind: 'trino', location: 'trino://m' });
  assert.deepEqual(tied.list('trino').map((entry) => entry.id), ['a', 'b', 'm', 'z']);
  assert.throws(
    () => tied.resolve('trino'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_TIE_BROKEN' && error.status === 409,
  );
  const removed = tied.remove('z');
  assert.equal(removed.id, 'z');
  const updated = tied.update('a', { id: 'a', kind: 'trino', location: 'trino://a', priority: 300 });
  assert.equal(updated.priority, 300);
  assert.equal(tied.resolve('trino').selected, 'a');
  assert.throws(
    () => tied.remove('m'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_REGISTRY_FROZEN',
  );
});

test('virtualization gateway lists redacted connectors, registers and resolves', async () => {
  const gateway = createVirtualizationGateway();
  assert.equal(gateway.capability, 'virtualization');
  const routes = new Map<
    string,
    (ctx: VirtualizationHttpContext) => VirtualizationHttpReply | Promise<VirtualizationHttpReply>
  >();
  const host: VirtualizationGatewayHost = {
    lsn: () => 21,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  assert.deepEqual([...routes.keys()], [
    'GET /control/connectors',
    'GET /control/policy-matrix',
    'GET /control/connectors/:id/policy',
    'POST /control/connectors',
    'PUT /control/connectors/:id',
    'DELETE /control/connectors/:id',
    'POST /control/connectors/resolve',
    'POST /control/connectors/:id/health',
    'POST /control/connectors/:id/pull',
    'POST /control/connectors/:id/push',
    'GET /control/connectors/audit',
    'GET /control/connectors/audit/verify',
    'GET /control/pull-approvals',
    'GET /control/pull-approvals/audit',
    'GET /control/pull-approvals/audit/verify',
    'POST /control/pull-approvals/:approvalId/approve',
    'POST /control/pull-approvals/:approvalId/reject',
    'POST /control/pull-approvals/:approvalId/withdraw',
    'GET /control/pull-approvals/:approvalId',
    'GET /control/usage',
    'GET /control/decisions',
    'GET /control/decisions/:id',
  ]);
  const ctx = (body: unknown, url: string, params: Record<string, string> = {}): VirtualizationHttpContext => ({
    tenant: 'acme',
    body,
    url: new URL(url),
    params,
  });
  const registered = await routes.get('POST /control/connectors')!(
    ctx({ id: 'pg-1', kind: 'postgres', location: 'postgres://db1' }, 'http://localhost/control/connectors'),
  );
  assert.equal(registered.applied, 21);
  assert.deepEqual((registered.results as Record<string, unknown>)['connector'], {
    id: 'pg-1',
    kind: 'postgres',
    location: 'postgres://db1',
    tenant: '*',
    credentialsRef: null,
    priority: 100,
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
  });
  await routes.get('POST /control/connectors')!(
    ctx(
      { id: 's3-1', kind: 'aws-s3', location: 's3://b', credentialsRef: 'aws://archive' },
      'http://localhost/control/connectors',
    ),
  );
  const listed = await routes.get('GET /control/connectors')!(ctx(undefined, 'http://localhost/control/connectors'));
  const entries = (listed.results as { connectors: Record<string, unknown>[] }).connectors;
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    id: 's3-1',
    kind: 'aws-s3',
    location: '[redacted]',
    tenant: '*',
    credentialsRef: '[redacted]',
    priority: 100,
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
    capabilities: ['read', 'write'],
  });
  assert.deepEqual(entries[1], {
    id: 'pg-1',
    kind: 'postgres',
    location: '[redacted]',
    tenant: '*',
    credentialsRef: null,
    priority: 100,
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
    capabilities: ['read', 'write'],
  });
  const filtered = await routes.get('GET /control/connectors')!(
    ctx(undefined, 'http://localhost/control/connectors?kind=postgres'),
  );
  const filteredEntries = (filtered.results as { connectors: Record<string, unknown>[] }).connectors;
  assert.equal(filteredEntries.length, 1);
  assert.equal(filteredEntries[0]!.id, 'pg-1');
  const updated = await routes.get('PUT /control/connectors/:id')!(
    ctx(
      { kind: 'postgres', location: 'postgres://db1', priority: 180 },
      'http://localhost/control/connectors/pg-1',
      { id: 'pg-1' },
    ),
  );
  assert.equal(updated.applied, 21);
  assert.equal((updated.results as { connector: { priority: number } }).connector.priority, 180);
  const deleted = await routes.get('DELETE /control/connectors/:id')!(
    ctx(undefined, 'http://localhost/control/connectors/s3-1', { id: 's3-1' }),
  );
  assert.equal(deleted.applied, 21);
  assert.deepEqual(deleted.results, { id: 's3-1', removed: true });
  const resolved = await routes.get('POST /control/connectors/resolve')!(
    ctx({ kind: 'postgres' }, 'http://localhost/control/connectors/resolve'),
  );
  assert.equal((resolved.results as Record<string, unknown>)['selected'], 'pg-1');
  await assert.rejects(
    async () =>
      routes.get('POST /control/connectors/resolve')!(ctx(null, 'http://localhost/control/connectors/resolve')),
    NovaError,
  );
  await assert.rejects(
    async () =>
      routes.get('POST /control/connectors/resolve')!(ctx('bad', 'http://localhost/control/connectors/resolve')),
    NovaError,
  );
  await assert.rejects(
    async () =>
      routes.get('POST /control/connectors/resolve')!(
        ctx({ kind: 'mysql' }, 'http://localhost/control/connectors/resolve'),
      ),
    NovaError,
  );
  await assert.rejects(
    async () =>
      routes.get('PUT /control/connectors/:id')!(
        ctx({ kind: 'postgres', location: 'postgres://db1' }, 'http://localhost/control/connectors/pg-1', {
          id: 'pg-1',
        }),
      ),
    (error: unknown) => error instanceof NovaError && error.code === 'E_REGISTRY_FROZEN',
  );
});

test('connector registrations validate pull approval policy fields', () => {
  const base = { id: 'pg', kind: 'postgres', location: 'postgres://db1' };
  const full = parseConnectorRegistration({
    ...base,
    pullApproval: 'required',
    pullApprovalQuorum: 2,
    pullApprovalApprovers: ['bob', 'carol'],
    pullApprovalTtlMs: 30_000,
  });
  assert.equal(full.pullApproval, 'required');
  assert.equal(full.pullApprovalQuorum, 2);
  assert.deepEqual(full.pullApprovalApprovers, ['bob', 'carol']);
  assert.equal(full.pullApprovalTtlMs, 30_000);
  const explicitNone = parseConnectorRegistration({
    ...base,
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
  });
  assert.equal(explicitNone.pullApproval, 'none');
  assert.equal(explicitNone.pullApprovalQuorum, null);

  const invalid: [Record<string, unknown>, string][] = [
    [{ ...base, pullApproval: 'always' }, 'pullApproval'],
    [{ ...base, pullApproval: 7 }, 'pullApproval'],
    [{ ...base, pullApproval: 'none', pullApprovalQuorum: 1 }, 'pullApprovalQuorum'],
    [{ ...base, pullApproval: 'none', pullApprovalApprovers: ['bob'] }, 'pullApprovalApprovers'],
    [{ ...base, pullApproval: 'none', pullApprovalTtlMs: 5_000 }, 'pullApprovalTtlMs'],
    [{ ...base, pullApproval: 'required', pullApprovalQuorum: 0 }, 'pullApprovalQuorum'],
    [{ ...base, pullApproval: 'required', pullApprovalQuorum: 6 }, 'pullApprovalQuorum'],
    [{ ...base, pullApproval: 'required', pullApprovalQuorum: 1.5 }, 'pullApprovalQuorum'],
    [{ ...base, pullApproval: 'required', pullApprovalQuorum: '1' }, 'pullApprovalQuorum'],
    [{ ...base, pullApproval: 'required', pullApprovalApprovers: 'bob' }, 'pullApprovalApprovers'],
    [{ ...base, pullApproval: 'required', pullApprovalApprovers: [] }, 'pullApprovalApprovers'],
    [
      {
        ...base,
        pullApproval: 'required',
        pullApprovalApprovers: Array.from({ length: 65 }, (_, index) => `user-${index}`),
      },
      'pullApprovalApprovers',
    ],
    [{ ...base, pullApproval: 'required', pullApprovalApprovers: [''] }, 'pullApprovalApprovers'],
    [{ ...base, pullApproval: 'required', pullApprovalApprovers: [' '] }, 'pullApprovalApprovers'],
    [
      { ...base, pullApproval: 'required', pullApprovalApprovers: ['x'.repeat(129)] },
      'pullApprovalApprovers',
    ],
    [{ ...base, pullApproval: 'required', pullApprovalApprovers: [7] }, 'pullApprovalApprovers'],
    [
      { ...base, pullApproval: 'required', pullApprovalApprovers: ['bob', 'bob'] },
      'pullApprovalApprovers',
    ],
    [{ ...base, pullApproval: 'required', pullApprovalTtlMs: 999 }, 'pullApprovalTtlMs'],
    [
      { ...base, pullApproval: 'required', pullApprovalTtlMs: 86_400_001 },
      'pullApprovalTtlMs',
    ],
    [{ ...base, pullApproval: 'required', pullApprovalTtlMs: 1.5 }, 'pullApprovalTtlMs'],
    [
      {
        ...base,
        pullApproval: 'required',
        pullApprovalQuorum: 2,
        pullApprovalApprovers: ['bob'],
      },
      'pullApprovalQuorum',
    ],
  ];
  for (const [body, field] of invalid) {
    assert.throws(
      () => parseConnectorRegistration(body),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VIRTUALIZATION_BAD_REQUEST' &&
        error.status === 422 &&
        error.context?.['field'] === field,
      field,
    );
  }

  const registry = createConnectorRegistry({ now: () => 100 });
  registry.register({ ...base, pullApproval: 'required', pullApprovalApprovers: ['bob'] });
  const updated = registry.update('pg', {
    ...base,
    pullApproval: 'none',
    priority: 200,
  });
  assert.equal(updated.pullApproval, 'none');
  assert.equal(registry.verifyAudit().valid, true);
  assert.equal(registry.audit().matched, 2);
});
