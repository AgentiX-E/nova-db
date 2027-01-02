import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DVS_TENANT_PATTERN,
  DVS_TENANT_WILDCARD,
  MAX_DVS_POLICY_RULES,
  NovaError,
  createConnectorRegistry,
  createDvsPolicyMatrix,
  createVirtualizationGateway,
  isConnectorVisibleTo,
  isValidDvsTenantScope,
  parseConnectorRegistration,
  parseDvsPolicyRule,
  parseDvsPolicyRules,
  resolveDvsPullPolicy,
} from '../src/index.ts';
import type { ConnectorRegistration, DvsPolicyRule } from '../src/index.ts';

function connectorOf(overrides: Partial<ConnectorRegistration> = {}): ConnectorRegistration {
  return {
    id: 'pg',
    kind: 'postgres',
    location: 'postgres://db1',
    tenant: DVS_TENANT_WILDCARD,
    credentialsRef: null,
    priority: 100,
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
    ...overrides,
  };
}

function expectBadRequest(action: () => unknown, field: string): void {
  assert.throws(
    action,
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIRTUALIZATION_BAD_REQUEST' &&
      error.status === 422 &&
      error.context?.['field'] === field,
    `field ${field}`,
  );
}

test('policy error codes and tenant scope helpers', () => {
  const conflict = new NovaError('E_DVS_POLICY_CONFLICT', 'conflict');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.retryable, false);
  const forbidden = new NovaError('E_DVS_TENANT_FORBIDDEN', 'forbidden');
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.retryable, false);

  assert.equal(isValidDvsTenantScope('*'), true);
  assert.equal(isValidDvsTenantScope('acme'), true);
  assert.equal(isValidDvsTenantScope('a-1'), true);
  assert.equal(isValidDvsTenantScope('Acme'), false);
  assert.equal(isValidDvsTenantScope(''), false);
  assert.equal(isValidDvsTenantScope('-acme'), false);
  assert.equal(isValidDvsTenantScope('a'.repeat(65)), false);
  assert.equal(DVS_TENANT_PATTERN.test('a'.repeat(64)), true);
  assert.equal(DVS_TENANT_WILDCARD, '*');

  assert.equal(isConnectorVisibleTo({ tenant: '*' }, 'acme'), true);
  assert.equal(isConnectorVisibleTo({ tenant: '*' }, '*'), true);
  assert.equal(isConnectorVisibleTo({ tenant: 'acme' }, 'acme'), true);
  assert.equal(isConnectorVisibleTo({ tenant: 'acme' }, 'bravo'), false);
  assert.equal(isConnectorVisibleTo({ tenant: 'acme' }, '*'), false);

  const defaulted = parseConnectorRegistration({ id: 'pg', kind: 'postgres', location: 'postgres://db' });
  assert.equal(defaulted.tenant, '*');
  const scoped = parseConnectorRegistration({
    id: 'pg',
    kind: 'postgres',
    location: 'postgres://db',
    tenant: 'acme',
  });
  assert.equal(scoped.tenant, 'acme');
  for (const tenant of [7, null, '', 'Acme', '-acme', 'a'.repeat(65)]) {
    expectBadRequest(
      () => parseConnectorRegistration({ id: 'pg', kind: 'postgres', location: 'postgres://db', tenant }),
      'tenant',
    );
  }
});

test('policy matrix rules validate closed fields and reject duplicate coordinates', () => {
  assert.deepEqual([...parseDvsPolicyRules(undefined)], []);
  assert.deepEqual([...parseDvsPolicyRules(null)], []);
  expectBadRequest(() => parseDvsPolicyRules({}), 'rules');
  expectBadRequest(() => parseDvsPolicyRules('rules'), 'rules');
  expectBadRequest(
    () =>
      parseDvsPolicyRules(
        Array.from({ length: MAX_DVS_POLICY_RULES + 1 }, (_, index) => ({
          tenant: '*',
          kind: `x-k${index}`,
          pullApproval: 'none',
        })),
      ),
    'rules',
  );
  expectBadRequest(() => parseDvsPolicyRule(null), 'rules');
  expectBadRequest(() => parseDvsPolicyRule([]), 'rules');
  expectBadRequest(() => parseDvsPolicyRule({ tenant: '*', kind: '*', extra: true }), 'extra');
  for (const tenant of [7, '', 'Acme', '-acme']) {
    expectBadRequest(() => parseDvsPolicyRule({ tenant, kind: '*', pullApproval: 'none' }), 'tenant');
  }
  for (const kind of [7, '', 'oracle', 'X-Bad']) {
    expectBadRequest(() => parseDvsPolicyRule({ tenant: '*', kind, pullApproval: 'none' }), 'kind');
  }
  expectBadRequest(
    () => parseDvsPolicyRule({ tenant: '*', kind: '*', pullApproval: 'always' }),
    'pullApproval',
  );
  expectBadRequest(
    () =>
      parseDvsPolicyRule({
        tenant: '*',
        kind: '*',
        pullApproval: 'none',
        pullApprovalQuorum: 1,
      }),
    'pullApprovalQuorum',
  );
  expectBadRequest(
    () =>
      parseDvsPolicyRule({
        tenant: '*',
        kind: '*',
        pullApproval: 'required',
        pullApprovalQuorum: 6,
      }),
    'pullApprovalQuorum',
  );
  expectBadRequest(
    () =>
      parseDvsPolicyRule({
        tenant: '*',
        kind: '*',
        pullApproval: 'required',
        pullApprovalTtlMs: 999,
      }),
    'pullApprovalTtlMs',
  );
  expectBadRequest(
    () =>
      parseDvsPolicyRule({
        tenant: '*',
        kind: '*',
        pullApproval: 'required',
        pullApprovalApprovers: [],
      }),
    'pullApprovalApprovers',
  );
  expectBadRequest(
    () =>
      parseDvsPolicyRule({
        tenant: '*',
        kind: '*',
        pullApproval: 'required',
        pullApprovalApprovers: ['bob', 'bob'],
      }),
    'pullApprovalApprovers',
  );
  expectBadRequest(
    () =>
      parseDvsPolicyRule({
        tenant: '*',
        kind: '*',
        pullApproval: 'required',
        pullApprovalQuorum: 2,
        pullApprovalApprovers: ['bob'],
      }),
    'pullApprovalQuorum',
  );
  expectBadRequest(
    () =>
      parseDvsPolicyRules([
        { tenant: '*', kind: 'postgres', pullApproval: 'none' },
        { tenant: '*', kind: 'postgres', pullApproval: 'required' },
      ]),
    'rules',
  );

  const wildcard = parseDvsPolicyRule({ tenant: '*', kind: '*', pullApproval: 'none' });
  assert.equal(Object.isFrozen(wildcard), true);
  assert.deepEqual(wildcard, {
    tenant: '*',
    kind: '*',
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
  });
  const full = parseDvsPolicyRule({
    tenant: 'acme',
    kind: 'x-acme-driver',
    pullApproval: 'required',
    pullApprovalQuorum: 2,
    pullApprovalApprovers: ['bob', 'carol'],
    pullApprovalTtlMs: 30_000,
  });
  assert.deepEqual(full.pullApprovalApprovers, ['bob', 'carol']);
  assert.equal(Object.isFrozen(full.pullApprovalApprovers), true);
  assert.equal(full.pullApprovalTtlMs, 30_000);
});

test('policy matrix matches the most specific tenant and kind rule', () => {
  const rules = parseDvsPolicyRules([
    { tenant: 'acme', kind: 'postgres', pullApproval: 'required', pullApprovalQuorum: 2 },
    { tenant: 'acme', kind: '*', pullApproval: 'required', pullApprovalQuorum: 3 },
    { tenant: '*', kind: 'postgres', pullApproval: 'required', pullApprovalQuorum: 1 },
    { tenant: '*', kind: '*', pullApproval: 'required', pullApprovalQuorum: 4 },
  ]);
  const matrix = createDvsPolicyMatrix(rules);
  assert.equal(matrix.rules.length, 4);
  const describe = (rule: DvsPolicyRule | null): string =>
    rule === null ? 'none' : `${rule.tenant}|${rule.kind}|${rule.pullApprovalQuorum}`;
  assert.equal(describe(matrix.match('postgres', 'acme')), 'acme|postgres|2');
  assert.equal(describe(matrix.match('mysql', 'acme')), 'acme|*|3');
  assert.equal(describe(matrix.match('postgres', 'bravo')), '*|postgres|1');
  assert.equal(describe(matrix.match('mysql', 'bravo')), '*|*|4');
  assert.equal(describe(matrix.match('postgres', '*')), '*|postgres|1');
  assert.equal(describe(matrix.match('mysql', '*')), '*|*|4');

  const empty = createDvsPolicyMatrix();
  assert.deepEqual([...empty.rules], []);
  assert.equal(empty.match('postgres', 'acme'), null);
  assert.equal(createDvsPolicyMatrix([]).match('postgres', 'acme'), null);
  assert.throws(
    () => createVirtualizationGateway({ policyMatrix: 'not-a-matrix' }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIRTUALIZATION_BAD_REQUEST' &&
      error.status === 422,
  );
  const gateway = createVirtualizationGateway();
  assert.deepEqual([...gateway.policyMatrix.rules], []);
});

test('effective pull policy tightens connector policy with the matched rule', () => {
  const matrix = createDvsPolicyMatrix([
    {
      tenant: 'acme',
      kind: 'postgres',
      pullApproval: 'required',
      pullApprovalQuorum: 2,
      pullApprovalApprovers: ['bob', 'carol'],
      pullApprovalTtlMs: 30_000,
    },
    { tenant: 'acme', kind: 'mysql', pullApproval: 'none' },
    { tenant: '*', kind: 'mysql', pullApproval: 'required', pullApprovalQuorum: 1 },
    {
      tenant: 'bravo',
      kind: '*',
      pullApproval: 'required',
      pullApprovalQuorum: 1,
      pullApprovalApprovers: ['bob'],
    },
  ]);

  const tightened = matrix.resolve(
    connectorOf({
      pullApproval: 'required',
      pullApprovalQuorum: 1,
      pullApprovalApprovers: ['bob', 'carol', 'dave'],
      pullApprovalTtlMs: 60_000,
    }),
    'acme',
  );
  assert.equal(tightened.pullApproval, 'required');
  assert.equal(tightened.pullApprovalQuorum, 2);
  assert.equal(tightened.pullApprovalTtlMs, 30_000);
  assert.deepEqual(tightened.pullApprovalApprovers, ['bob', 'carol']);
  assert.deepEqual(tightened.rule, { tenant: 'acme', kind: 'postgres' });

  const shadowed = matrix.resolve(connectorOf({ kind: 'mysql' }), 'acme');
  assert.deepEqual(shadowed, {
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
    rule: { tenant: 'acme', kind: 'mysql' },
  });

  const connectorFloor = matrix.resolve(
    connectorOf({
      kind: 'mysql',
      pullApproval: 'required',
      pullApprovalQuorum: 1,
      pullApprovalApprovers: ['eve'],
    }),
    'acme',
  );
  assert.equal(connectorFloor.pullApproval, 'required');
  assert.equal(connectorFloor.pullApprovalQuorum, 1);
  assert.deepEqual(connectorFloor.pullApprovalApprovers, ['eve']);
  assert.equal(connectorFloor.pullApprovalTtlMs, null);
  assert.deepEqual(connectorFloor.rule, { tenant: 'acme', kind: 'mysql' });

  const ruleOnly = matrix.resolve(connectorOf({ kind: 'duckdb' }), 'bravo');
  assert.equal(ruleOnly.pullApproval, 'required');
  assert.equal(ruleOnly.pullApprovalQuorum, 1);
  assert.deepEqual(ruleOnly.pullApprovalApprovers, ['bob']);
  assert.equal(ruleOnly.pullApprovalTtlMs, null);
  assert.deepEqual(ruleOnly.rule, { tenant: 'bravo', kind: '*' });

  const connectorOnly = matrix.resolve(
    connectorOf({
      kind: 'postgres',
      pullApproval: 'required',
      pullApprovalQuorum: 2,
      pullApprovalApprovers: ['ann', 'bob'],
      pullApprovalTtlMs: 20_000,
    }),
    'charlie',
  );
  assert.equal(connectorOnly.pullApprovalQuorum, 2);
  assert.deepEqual(connectorOnly.pullApprovalApprovers, ['ann', 'bob']);
  assert.equal(connectorOnly.pullApprovalTtlMs, 20_000);
  assert.equal(connectorOnly.rule, null);

  const unknownRule = matrix.resolve(connectorOf({ kind: 'postgres' }), 'charlie');
  assert.equal(unknownRule.pullApproval, 'none');
  assert.equal(unknownRule.rule, null);

  const bare = resolveDvsPullPolicy(
    connectorOf({ pullApproval: 'required', pullApprovalQuorum: 2 }),
    'charlie',
    null,
  );
  assert.equal(bare.pullApproval, 'required');
  assert.equal(bare.pullApprovalQuorum, 2);
  assert.equal(bare.pullApprovalApprovers, null);
  assert.equal(bare.pullApprovalTtlMs, null);
  assert.equal(bare.rule, null);
});

test('effective pull policy rejects conflicting policy layers', () => {
  const disjoint = createDvsPolicyMatrix([
    {
      tenant: '*',
      kind: 'postgres',
      pullApproval: 'required',
      pullApprovalApprovers: ['carol'],
    },
  ]);
  assert.throws(
    () =>
      disjoint.resolve(
        connectorOf({ pullApproval: 'required', pullApprovalApprovers: ['bob'] }),
        'acme',
      ),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_DVS_POLICY_CONFLICT' &&
      error.status === 409 &&
      error.context?.['connectorId'] === 'pg' &&
      error.context?.['kind'] === 'postgres' &&
      error.context?.['tenant'] === 'acme',
  );

  const unsatisfiable = createDvsPolicyMatrix([
    {
      tenant: '*',
      kind: 'postgres',
      pullApproval: 'required',
      pullApprovalQuorum: 1,
      pullApprovalApprovers: ['bob', 'carol'],
    },
  ]);
  assert.throws(
    () =>
      unsatisfiable.resolve(
        connectorOf({ pullApproval: 'required', pullApprovalQuorum: 3, pullApprovalApprovers: ['bob', 'carol', 'dave'] }),
        'bravo',
      ),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_DVS_POLICY_CONFLICT' &&
      error.status === 409 &&
      typeof error.detail === 'string' &&
      error.detail.includes('effective pull approval quorum 3'),
  );
  assert.throws(
    () =>
      createDvsPolicyMatrix([
        {
          tenant: '*',
          kind: 'postgres',
          pullApproval: 'required',
          pullApprovalQuorum: 2,
          pullApprovalApprovers: ['bob', 'carol'],
        },
      ]).resolve(
        connectorOf({ pullApproval: 'required', pullApprovalQuorum: 2, pullApprovalApprovers: ['carol', 'dave'] }),
        'bravo',
      ),
    (error: unknown) => error instanceof NovaError && error.code === 'E_DVS_POLICY_CONFLICT',
  );
  const fine = unsatisfiable.resolve(
    connectorOf({ pullApproval: 'required', pullApprovalQuorum: 2, pullApprovalApprovers: ['bob', 'carol'] }),
    'bravo',
  );
  assert.equal(fine.pullApprovalQuorum, 2);
});

test('connector registry filters listings and resolution by tenant scope', () => {
  const registry = createConnectorRegistry({ now: () => 10 });
  assert.deepEqual([...registry.list(undefined)], []);
  assert.throws(
    () =>
      registry.register(
        { id: 'bravo-scoped', kind: 'postgres', location: 'postgres://b', tenant: 'bravo' },
        'acme',
      ),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_DVS_TENANT_FORBIDDEN' &&
      error.status === 403 &&
      error.context?.['tenant'] === 'acme',
  );
  registry.register({
    id: 'acme-pg',
    kind: 'postgres',
    location: 'postgres://a',
    tenant: 'acme',
    priority: 500,
  });
  registry.register({ id: 'shared-mysql', kind: 'mysql', location: 'mysql://s', tenant: '*' }, 'acme');
  registry.register({
    id: 'bravo-pg',
    kind: 'postgres',
    location: 'postgres://b',
    tenant: 'bravo',
    priority: 300,
  });
  assert.deepEqual(
    registry.list(undefined).map((entry) => entry.id),
    ['shared-mysql', 'acme-pg', 'bravo-pg'],
  );
  assert.deepEqual(
    registry.list(undefined, 'acme').map((entry) => entry.id),
    ['shared-mysql', 'acme-pg'],
  );
  assert.deepEqual(
    registry.list(undefined, 'bravo').map((entry) => entry.id),
    ['shared-mysql', 'bravo-pg'],
  );
  assert.deepEqual(
    registry.list(undefined, 'charlie').map((entry) => entry.id),
    ['shared-mysql'],
  );
  assert.deepEqual(
    registry.list('postgres', 'acme').map((entry) => entry.id),
    ['acme-pg'],
  );
  assert.deepEqual(
    registry.list('postgres', 'charlie').map((entry) => entry.id),
    [],
  );
  assert.deepEqual(registry.list(undefined, '*').map((entry) => entry.id), ['shared-mysql']);

  assert.throws(
    () =>
      registry.update(
        'acme-pg',
        { kind: 'postgres', location: 'postgres://a', tenant: 'bravo' },
        'acme',
      ),
    (error: unknown) =>
      error instanceof NovaError && error.code === 'E_DVS_TENANT_FORBIDDEN',
  );
  const updated = registry.update(
    'acme-pg',
    { kind: 'postgres', location: 'postgres://a', tenant: 'acme', priority: 500 },
    'acme',
  );
  assert.equal(updated.tenant, 'acme');

  const restored = createConnectorRegistry({
    snapshot: {
      schema: 1,
      frozen: false,
      connectors: [
        { id: 'legacy', kind: 'postgres', location: 'postgres://legacy' },
        { ...connectorOf({ id: 'scoped', tenant: 'acme' }) },
      ],
    },
  });
  const legacy = restored.get('legacy');
  assert.equal(legacy?.tenant, '*');
  assert.deepEqual(restored.list(undefined, 'bravo').map((entry) => entry.id), ['legacy']);
  assert.deepEqual(restored.snapshot().connectors.map((entry) => entry.tenant), ['*', 'acme']);

  assert.throws(
    () => registry.resolve('postgres', 'charlie'),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_DVS_TENANT_FORBIDDEN' &&
      error.status === 403 &&
      error.context?.['tenant'] === 'charlie',
  );
  assert.throws(
    () => registry.resolve('oracle', 'charlie'),
    (error: unknown) =>
      error instanceof NovaError && error.code === 'E_CONNECTOR_KIND_UNKNOWN' && error.status === 404,
  );
  const first = registry.resolve('postgres', 'acme');
  assert.equal(first.selected, 'acme-pg');
  assert.deepEqual([...first.candidates], ['acme-pg']);
  const second = registry.resolve('postgres', 'bravo');
  assert.equal(second.selected, 'bravo-pg');
  const shared = registry.resolve('mysql', 'charlie');
  assert.equal(shared.selected, 'shared-mysql');
  assert.equal(registry.resolve('postgres').selected, 'acme-pg');
  assert.throws(
    () => registry.resolve('postgres', '*'),
    (error: unknown) =>
      error instanceof NovaError && error.code === 'E_DVS_TENANT_FORBIDDEN',
  );
});
