import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MQS_ALGORITHMS,
  MQS_DEFAULT_PRINCIPAL,
  MQS_QUEUE_OPERATIONS,
  MQS_QUEUE_TYPE,
  MQS_ROOT_PRINCIPALS,
  MQS_SUBSCRIPTION_OPERATIONS,
  MQS_SUBSCRIPTION_TYPE,
  NovaError,
  SqsActionError,
  createMqsGateway,
  createMqsGovernance,
  createMqsStore,
  queueResourceId,
  subscriptionResourceId,
} from '../src/index.ts';
import type {
  MqsGateway,
  MqsGovernance,
  MqsHttpContext,
  MqsHttpReply,
  MqsStore,
} from '../src/index.ts';
import { mountMqsGateway, testAuthzPrimitives, testGatewayOptions } from './authz-harness.ts';

function expectNovaError(fn: () => unknown, code: string): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected NovaError(${code})`);
}

function expectSqsError(fn: () => unknown, code: string): SqsActionError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SqsActionError, `expected SqsActionError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected SqsActionError(${code})`);
}

function newGovernance(now = 1000): { readonly store: MqsStore; readonly governance: MqsGovernance } {
  const store = createMqsStore({ now: () => now });
  return { store, governance: createMqsGovernance(store, testAuthzPrimitives()) };
}

function gatewayRoutes(gateway: MqsGateway): Map<
  string,
  (params: Record<string, string>, ctx: MqsHttpContext) => MqsHttpReply
> {
  return mountMqsGateway(gateway, 1);
}

test('governance resource ids encode names and expose derived operation tables', () => {
  assert.equal(queueResourceId('proj', 'Orders_Q'), 'mqs.queue:proj:_4frders_5f_51');
  assert.equal(
    queueResourceId('proj', `caf${String.fromCharCode(0xe9)}`),
    'mqs.queue:proj:caf_c3_a9',
  );
  assert.equal(subscriptionResourceId('proj', 'orders', 'sub-1'), 'mqs.subscription:proj:orders:sub-1');
  assert.deepEqual(
    [...MQS_QUEUE_OPERATIONS],
    ['create', 'describe', 'send', 'receive', 'purge', 'tag', 'acl', 'seek', 'attributes', 'delete'],
  );
  assert.deepEqual(
    [...MQS_SUBSCRIPTION_OPERATIONS],
    ['create', 'describe', 'receive', 'ack', 'seek', 'filter', 'snapshot', 'delete'],
  );
  assert.deepEqual([...MQS_ALGORITHMS], [
    'deny-overrides',
    'permit-overrides',
    'first-applicable',
    'only-one-applicable',
  ]);
  assert.equal(MQS_DEFAULT_PRINCIPAL, 'root@platform');
  assert.deepEqual([...MQS_ROOT_PRINCIPALS], ['root', 'root@platform']);
  expectNovaError(() => createMqsGateway(), 'E_MQS_BAD_REQUEST');
  const { governance } = newGovernance();
  assert.deepEqual(
    [...governance.operationsForType(MQS_QUEUE_TYPE)],
    MQS_QUEUE_OPERATIONS.map((operation) => `${MQS_QUEUE_TYPE}:${operation}`),
  );
  assert.deepEqual(
    [...governance.operationsForType(MQS_SUBSCRIPTION_TYPE)],
    MQS_SUBSCRIPTION_OPERATIONS.map((operation) => `${MQS_SUBSCRIPTION_TYPE}:${operation}`),
  );
  assert.deepEqual([...governance.operationsForType('mqs.unknown')], []);
});

test('governance registration validates resources through the shared vocabulary', () => {
  const { governance } = newGovernance();
  const tenant = 'acme';
  expectNovaError(() => governance.registerResource(tenant, 'bad'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.registerResource(tenant, { kind: 'mqs.queue' }), 'E_MQS_BAD_REQUEST');
  expectNovaError(
    () => governance.registerResource(tenant, { resourceId: 'mqs.queue:proj:a', kind: '' }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      governance.registerResource(tenant, {
        resourceId: 'mqs.queue:proj:a',
        kind: 'mqs.queue',
        attributes: 'bad',
      }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      governance.registerResource(tenant, {
        resourceId: 'mqs.queue:proj:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
        bogus: 1,
      }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      governance.registerResource(tenant, {
        resourceId: 'mqs.queue:proj:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
        operations: 'send',
      }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      governance.registerResource(tenant, {
        resourceId: 'mqs.queue:proj:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
        operations: [1],
      }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      governance.registerResource(tenant, {
        resourceId: 'mqs.queue:proj:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
        source: 'other',
      }),
    'E_UNKNOWN_SOURCE',
  );
  expectNovaError(
    () =>
      governance.registerResource(tenant, {
        resourceId: 'mqs.queue:proj:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
        integrity: '',
      }),
    'E_MQS_BAD_REQUEST',
  );
  const attributeError = expectNovaError(
    () =>
      governance.registerResource(tenant, {
        resourceId: 'mqs.queue:proj:a',
        kind: 'mqs.queue',
        attributes: { bogus: 'x' },
      }),
    'E_ATTRIBUTE_UNKNOWN',
  );
  assert.ok(attributeError.message.includes('bogus'));
  expectNovaError(
    () => governance.registerResource(tenant, { resourceId: 'mqs.queue:proj:a', kind: 'mqs.nope', attributes: {} }),
    'E_RESOURCE_TYPE_UNKNOWN',
  );
  expectNovaError(
    () => governance.registerResource(tenant, { resourceId: 'Bad Id', kind: 'mqs.queue', attributes: {} }),
    'E_INVALID_RESOURCE_ID',
  );

  const queue = governance.registerResource(tenant, {
    resourceId: 'mqs.queue:proj:orders',
    kind: 'mqs.queue',
    attributes: { queue: 'orders' },
  });
  assert.equal(queue.kind, 'mqs.queue');
  assert.equal(queue.source, 'extension');
  assert.equal(queue.operations.length, 10);
  assert.match(queue.integrity, /^[0-9a-f]{64}$/);
  assert.equal(queue.createdAt, 1000);
  assert.deepEqual(governance.resources(tenant), [queue]);
  expectNovaError(
    () =>
      governance.registerResource(tenant, {
        resourceId: 'mqs.queue:proj:orders',
        kind: 'mqs.queue',
        attributes: { queue: 'orders' },
      }),
    'E_ALREADY_REGISTERED',
  );

  const host = governance.registerResource(tenant, {
    resourceId: 'mqs.queue:proj:host',
    kind: 'mqs.queue',
    attributes: { queue: 'host', region: 'cn' },
    operations: ['mqs.queue:send'],
    source: 'host',
    integrity: 'sha256:host',
  });
  assert.equal(host.source, 'host');
  assert.equal(host.integrity, 'sha256:host');
  assert.deepEqual([...host.operations], ['mqs.queue:send']);
  assert.equal(host.attributes['region'], 'cn');

  governance.ensureResource(tenant, MQS_QUEUE_TYPE, 'mqs.queue:proj:orders', { queue: 'orders' });
  assert.equal(governance.resources(tenant).length, 2);
  governance.ensureResource(tenant, MQS_SUBSCRIPTION_TYPE, 'mqs.subscription:proj:orders:default', {
    topic: 'orders',
  });
  assert.equal(governance.resources(tenant).length, 3);

  governance.bindOperations(tenant, {
    items: [{ roleId: 'producer', resourceId: 'mqs.queue:proj:host', operationSet: ['mqs.queue:send'] }],
  });
  assert.equal(governance.bindings(tenant).length, 1);
  assert.equal(governance.unregisterResource(tenant, 'mqs.queue:missing'), false);
  assert.equal(governance.unregisterResource(tenant, 'mqs.queue:proj:host'), true);
  assert.equal(governance.resources(tenant).length, 2);
  assert.deepEqual(governance.bindings(tenant), []);
  const bare = governance.registerResource(tenant, {
    resourceId: 'mqs.queue:proj:bare',
    kind: MQS_QUEUE_TYPE,
  });
  assert.deepEqual(bare.attributes, {});
});

test('governance maps unexpected primitive failures to typed errors', () => {
  const store = createMqsStore();
  const base = testAuthzPrimitives();
  const withOverride = (override: Partial<Parameters<typeof createMqsGovernance>[1]>): MqsGovernance =>
    createMqsGovernance(store, { ...base, ...override });

  const asObject = (thrown: unknown): never => {
    throw thrown;
  };
  const stringFail = withOverride({ validateResourceAttributes: () => asObject('plain failure') });
  const stringError = expectNovaError(
    () =>
      stringFail.registerResource('t1', {
        resourceId: 'mqs.queue:p:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
      }),
    'E_MQS_BAD_REQUEST',
  );
  assert.equal(stringError.message, 'plain failure');

  const errorFail = withOverride({
    validateResourceAttributes: () => asObject(new Error('unexpected event')),
  });
  expectNovaError(
    () =>
      errorFail.registerResource('t2', {
        resourceId: 'mqs.queue:p:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
      }),
    'E_MQS_BAD_REQUEST',
  );

  const customError = withOverride({
    validateResourceAttributes: () => asObject(new Error('E_CUSTOM_CODE: melodic detail')),
  });
  expectNovaError(
    () =>
      customError.registerResource('t3', {
        resourceId: 'mqs.queue:p:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
      }),
    'E_CUSTOM_CODE',
  );

  const objectCode = withOverride({
    validateResourceAttributes: () => asObject({ code: 'E_FROM_OBJECT' }),
  });
  expectNovaError(
    () =>
      objectCode.registerResource('t4', {
        resourceId: 'mqs.queue:p:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
      }),
    'E_FROM_OBJECT',
  );

  const numericCode = withOverride({
    validateResourceAttributes: () => asObject({ code: 5 }),
  });
  expectNovaError(
    () =>
      numericCode.registerResource('t5', {
        resourceId: 'mqs.queue:p:a',
        kind: 'mqs.queue',
        attributes: { queue: 'a' },
      }),
    'E_MQS_BAD_REQUEST',
  );

  const batchString = withOverride({
    assignOperationSets: () => asObject('batch offline'),
  });
  batchString.registerResource('t6', {
    resourceId: 'mqs.queue:p:a',
    kind: 'mqs.queue',
    attributes: { queue: 'a' },
  });
  const batchStringError = expectNovaError(
    () =>
      batchString.bindOperations('t6', {
        items: [{ roleId: 'producer', resourceId: 'mqs.queue:p:a', operationSet: ['mqs.queue:send'] }],
      }),
    'E_PARTIAL_FAILURE',
  );
  assert.equal(batchStringError.context?.['materialized'], 0);

  const batchError = withOverride({
    assignOperationSets: () => asObject(new Error('E_BATCH_FAIL: broken')),
  });
  batchError.registerResource('t7', {
    resourceId: 'mqs.queue:p:a',
    kind: 'mqs.queue',
    attributes: { queue: 'a' },
  });
  expectNovaError(
    () =>
      batchError.bindOperations('t7', {
        items: [{ roleId: 'producer', resourceId: 'mqs.queue:p:a', operationSet: ['mqs.queue:send'] }],
      }),
    'E_BATCH_FAIL',
  );
});

test('governance bindings judge operation sets and replace bindings atomically', () => {
  const { governance } = newGovernance();
  const tenant = 'acme';
  governance.registerResource(tenant, {
    resourceId: 'mqs.queue:proj:orders',
    kind: 'mqs.queue',
    attributes: { queue: 'orders' },
  });
  expectNovaError(() => governance.bindOperations(tenant, 'bad'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.bindOperations(tenant, { items: 'bad' }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.bindOperations(tenant, { items: ['bad'] }), 'E_MQS_BAD_REQUEST');
  const item = (extra: Record<string, unknown>): Record<string, unknown> => ({
    roleId: 'producer',
    resourceId: 'mqs.queue:proj:orders',
    operationSet: ['mqs.queue:send'],
    ...extra,
  });
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ bogus: true })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ roleId: 'pro:ducer' })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ resourceId: 'Bad Id' })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ resourceId: 'mqs.queue:proj:missing' })] }),
    'E_RESOURCE_NOT_FOUND',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ operationSet: 'send' })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ operationSet: [1] })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ effect: 'maybe' })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ condition: 'bad' })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ mask: 'bad' })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ mask: ['bad'] })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ mask: [{ property: 'queue', bogus: 1 }] })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ mask: [{ property: '' }] })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      governance.bindOperations(tenant, {
        items: [item({ mask: [{ property: 'queue', unless: 'bad' }] })],
      }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ grantorOperations: 'bad' })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ grantorOperations: [1] })] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ operationSet: ['mqs.queue:fly'] })] }),
    'E_UNKNOWN_UNIT',
  );
  expectNovaError(
    () => governance.bindOperations(tenant, { items: [item({ operationSet: [] })] }),
    'E_MISSING_UNITS',
  );
  expectNovaError(
    () =>
      governance.bindOperations(tenant, {
        items: [item({ condition: { bogus: ['context.x', 1] } })],
      }),
    'E_CONDITION_INVALID',
  );
  expectNovaError(
    () =>
      governance.bindOperations(tenant, {
        items: [
          item({}),
          item({ roleId: 'auditor', operationSet: ['mqs.queue:describex'] }),
        ],
      }),
    'E_UNKNOWN_UNIT',
  );
  assert.deepEqual(governance.bindings(tenant), []);

  const bound = governance.bindOperations(tenant, {
    items: [item({ operationSet: ['mqs.queue:send', 'mqs.queue:describe'] })],
  });
  assert.deepEqual(bound, { code: 'OK', materialized: 1 });
  assert.equal(governance.bindings(tenant).length, 1);
  const firstBinding = governance.bindings(tenant)[0]!;
  assert.deepEqual([...firstBinding.operationSet], ['mqs.queue:send', 'mqs.queue:describe']);
  assert.equal(firstBinding.effect, 'allow');
  assert.equal(firstBinding.createdAt, 1000);

  governance.bindOperations(tenant, {
    items: [
      item({
        effect: 'deny',
        condition: { eq: ['context.purpose', 'audit'] },
        mask: [{ property: 'queue', unless: { eq: ['context.purpose', 'audit'] } }],
      }),
    ],
  });
  assert.equal(governance.bindings(tenant).length, 1);
  const replaced = governance.bindings(tenant)[0]!;
  assert.equal(replaced.effect, 'deny');
  assert.deepEqual([...replaced.operationSet], ['mqs.queue:send']);
  assert.deepEqual(replaced.condition, { eq: ['context.purpose', 'audit'] });
  assert.deepEqual(replaced.mask, [{ property: 'queue', unless: { eq: ['context.purpose', 'audit'] } }]);
  governance.bindOperations(tenant, {
    items: [item({ mask: [{ property: 'queue' }] })],
  });
  assert.deepEqual(governance.bindings(tenant)[0]!.mask, [{ property: 'queue' }]);

  const granted = governance.bindOperations(tenant, {
    items: [
      {
        roleId: 'auditor',
        resourceId: 'mqs.queue:proj:orders',
        operationSet: ['mqs.queue:describe'],
        grantorOperations: ['mqs.queue:describe', 'mqs.queue:send'],
      },
    ],
  });
  assert.deepEqual(granted, { code: 'OK', materialized: 1 });
  const escalation = expectNovaError(
    () =>
      governance.bindOperations(tenant, {
        items: [
          {
            roleId: 'auditor',
            resourceId: 'mqs.queue:proj:orders',
            operationSet: ['mqs.queue:send'],
            grantorOperations: ['mqs.queue:describe'],
          },
        ],
      }),
    'E_ESCALATION_REFUSED',
  );
  assert.equal(escalation.context?.['materialized'], 0);
  expectNovaError(() => governance.bindOperations(tenant, { items: [] }), 'E_PARTIAL_FAILURE');
});

test('governance policies fail closed and gate decisions before bindings', () => {
  const { governance } = newGovernance();
  const tenant = 'acme';
  expectNovaError(() => governance.setPolicy(tenant, 'bad'), 'E_INVALID_POLICY');
  expectNovaError(() => governance.setPolicy(tenant, { rules: [], bogus: 1 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(
    () => governance.setPolicy(tenant, { combining: 'first-match', rules: [] }),
    'E_INVALID_POLICY',
  );
  expectNovaError(() => governance.setPolicy(tenant, { rules: 'bad' }), 'E_INVALID_POLICY');
  expectNovaError(() => governance.setPolicy(tenant, { rules: ['bad'] }), 'E_INVALID_POLICY');
  expectNovaError(
    () => governance.setPolicy(tenant, { rules: [{ effect: 'deny', bogus: 1 }] }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(() => governance.setPolicy(tenant, { rules: [{ effect: 'allow' }] }), 'E_INVALID_EFFECT');
  expectNovaError(
    () => governance.setPolicy(tenant, { rules: [{ effect: 'deny', subjectMatch: 1 }] }),
    'E_INVALID_POLICY',
  );
  expectNovaError(
    () => governance.setPolicy(tenant, { rules: [{ effect: 'deny', subjectMatch: '' }] }),
    'E_INVALID_POLICY',
  );
  expectNovaError(() => governance.setPolicy(tenant, { id: '', rules: [] }), 'E_INVALID_POLICY');

  const declared = governance.setPolicy(tenant, { rules: [{ effect: 'permit' }] });
  assert.equal(declared.policy.id.startsWith('policy-'), true);
  assert.equal(declared.policy.id.length, 'policy-'.length + 12);
  assert.equal(declared.policy.combining, 'deny-overrides');
  assert.match(declared.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(governance.policy(tenant), declared.policy);
  const explicit = governance.setPolicy(tenant, { id: 'p-1', combining: 'permit-overrides', rules: [] });
  assert.equal(explicit.policy.id, 'p-1');
  assert.equal(governance.policy(tenant)?.id, 'p-1');
  const anonymous = governance.setPolicy(tenant, { rules: [{ effect: 'deny' }] });
  const anonymousDeny = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.deepEqual(anonymousDeny.plan, { policyId: anonymous.policy.id, ruleId: null });
  assert.equal(anonymousDeny.code, 'E_POLICY_DENY');
  governance.setPolicy(tenant, { rules: [] });

  assert.equal(governance.isSuperAdmin(tenant, 'root'), true);
  assert.equal(governance.isSuperAdmin(tenant, 'producer'), false);
  assert.deepEqual(
    governance.decide(tenant, {
      principal: 'root',
      operation: 'mqs.queue:send',
      resourceId: 'mqs.queue:proj:orders',
      resourceType: MQS_QUEUE_TYPE,
    }),
    { allowed: true, code: 'SUPERADMIN', masked: [], plan: { roleOperations: ['*'], bindingCount: 0 } },
  );

  const unbound = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.equal(unbound.allowed, false);
  assert.equal(unbound.code, 'E_NOT_GRANTED');
  assert.deepEqual(unbound.plan, { roleOperations: [], bindingCount: 0 });

  governance.setPolicy(tenant, {
    combining: 'deny-overrides',
    rules: [
      {
        id: 'deny-producer',
        effect: 'deny',
        subjectMatch: 'producer',
        actionMatch: 'mqs.queue:send',
        resourceMatch: '*',
        operation: 'mqs.queue:send',
        resourceType: MQS_QUEUE_TYPE,
      },
    ],
  });
  const denied = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.deepEqual(denied, {
    allowed: false,
    code: 'E_POLICY_DENY',
    masked: [],
    plan: { policyId: governance.policy(tenant)!.id, ruleId: 'deny-producer' },
  });

  const nonMatches: readonly [
    string,
    { readonly principal: string; readonly operation: string; readonly resourceId: string; readonly resourceType: string },
  ][] = [
    [
      'subject',
      {
        principal: 'other',
        operation: 'mqs.queue:send',
        resourceId: 'mqs.queue:proj:orders',
        resourceType: MQS_QUEUE_TYPE,
      },
    ],
    [
      'action',
      {
        principal: 'producer',
        operation: 'mqs.queue:describe',
        resourceId: 'mqs.queue:proj:orders',
        resourceType: MQS_QUEUE_TYPE,
      },
    ],
    [
      'operation',
      {
        principal: 'producer',
        operation: 'mqs.queue:describe',
        resourceId: 'mqs.queue:proj:orders',
        resourceType: MQS_QUEUE_TYPE,
      },
    ],
    [
      'resourceType',
      {
        principal: 'producer',
        operation: 'mqs.queue:send',
        resourceId: 'mqs.queue:proj:orders',
        resourceType: MQS_SUBSCRIPTION_TYPE,
      },
    ],
  ];
  for (const [dimension, input] of nonMatches) {
    assert.equal(governance.decide(tenant, input).code, 'E_NOT_GRANTED', dimension);
  }

  governance.setPolicy(tenant, {
    rules: [
      { effect: 'deny', resourceMatch: 'mqs.queue:proj:other' },
      { effect: 'deny', operation: 'mqs.queue:purge' },
      { effect: 'deny', resourceType: MQS_SUBSCRIPTION_TYPE },
    ],
  });
  assert.equal(
    governance.decide(tenant, {
      principal: 'producer',
      operation: 'mqs.queue:send',
      resourceId: 'mqs.queue:proj:orders',
      resourceType: MQS_QUEUE_TYPE,
    }).code,
    'E_NOT_GRANTED',
  );

  governance.setPolicy(tenant, { rules: [{ effect: 'indeterminate', subjectMatch: 'producer' }] });
  const indeterminate = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.equal(indeterminate.allowed, false);
  assert.equal(indeterminate.code, 'E_INDETERMINATE_DENY');
  assert.deepEqual(indeterminate.plan, { policyId: governance.policy(tenant)!.id, ruleId: null });

  governance.setPolicy(tenant, { rules: [{ effect: 'permit', subjectMatch: 'producer' }] });
  assert.equal(
    governance.decide(tenant, {
      principal: 'producer',
      operation: 'mqs.queue:send',
      resourceId: 'mqs.queue:proj:orders',
      resourceType: MQS_QUEUE_TYPE,
    }).code,
    'E_NOT_GRANTED',
  );

  governance.registerResource(tenant, {
    resourceId: 'mqs.queue:proj:orders',
    kind: MQS_QUEUE_TYPE,
    attributes: { queue: 'orders' },
  });
  governance.bindOperations(tenant, {
    items: [
      { roleId: 'producer', resourceId: 'mqs.queue:proj:orders', operationSet: ['mqs.queue:send'] },
    ],
  });
  const allowed = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.code, 'OK');
  assert.deepEqual(allowed.plan, { roleOperations: ['mqs.queue:send'], bindingCount: 1 });

  const explicitAttributes = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
    resourceAttributes: { queue: 'orders', classification: 'internal', region: 'eu' },
  });
  assert.equal(explicitAttributes.allowed, true);

  governance.bindOperations(tenant, {
    items: [
      {
        roleId: 'producer',
        resourceId: 'mqs.queue:proj:orders',
        operationSet: ['mqs.queue:send'],
        effect: 'deny',
      },
    ],
  });
  const explicitDeny = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.equal(explicitDeny.allowed, false);
  assert.equal(explicitDeny.code, 'E_EXPLICIT_DENY');

  governance.bindOperations(tenant, {
    items: [
      {
        roleId: 'producer',
        resourceId: 'mqs.queue:proj:orders',
        operationSet: ['mqs.queue:send'],
        condition: { eq: ['context.purpose', 'audit'] },
      },
    ],
  });
  const conditionUnmet = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.equal(conditionUnmet.allowed, false);
  assert.equal(conditionUnmet.code, 'E_CONDITION_UNMET');

  governance.bindOperations(tenant, {
    items: [
      {
        roleId: 'producer',
        resourceId: 'mqs.queue:proj:orders',
        operationSet: ['mqs.queue:send'],
        mask: [{ property: 'queue', unless: { eq: ['context.purpose', 'audit'] } }],
      },
    ],
  });
  const masked = governance.decide(tenant, {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.equal(masked.allowed, true);
  assert.deepEqual([...masked.masked], ['queue']);

  // The unregistered resource falls back to default attributes at check time.
  const fallback = governance.decide(tenant, {
    principal: 'unbound',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:ghost',
    resourceType: MQS_QUEUE_TYPE,
  });
  assert.equal(fallback.allowed, false);
  assert.equal(fallback.code, 'E_NOT_GRANTED');
});

test('governance policy combining algorithms resolve matching rules deterministically', () => {
  const { governance } = newGovernance();
  const tenant = 'acme';
  const input = {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceId: 'mqs.queue:proj:orders',
    resourceType: MQS_QUEUE_TYPE,
  } as const;
  const decide = () => governance.decide(tenant, input);
  const policyId = () => governance.policy(tenant)!.id;

  governance.setPolicy(tenant, {
    combining: 'permit-overrides',
    rules: [
      { id: 'deny-first', effect: 'deny', subjectMatch: 'producer' },
      { id: 'permit-second', effect: 'permit', subjectMatch: 'producer' },
    ],
  });
  assert.equal(decide().code, 'E_NOT_GRANTED');

  governance.setPolicy(tenant, {
    combining: 'permit-overrides',
    rules: [
      { id: 'deny-first', effect: 'deny', subjectMatch: 'producer' },
      { id: 'indeterminate-second', effect: 'indeterminate', subjectMatch: 'producer' },
    ],
  });
  const permitOverridesIndeterminate = decide();
  assert.equal(permitOverridesIndeterminate.code, 'E_INDETERMINATE_DENY');
  assert.deepEqual(permitOverridesIndeterminate.plan, { policyId: policyId(), ruleId: 'indeterminate-second' });

  governance.setPolicy(tenant, {
    combining: 'permit-overrides',
    rules: [{ id: 'deny-only', effect: 'deny', subjectMatch: 'producer' }],
  });
  assert.equal(decide().code, 'E_POLICY_DENY');
  assert.deepEqual(decide().plan, { policyId: policyId(), ruleId: 'deny-only' });

  governance.setPolicy(tenant, {
    combining: 'permit-overrides',
    rules: [{ id: 'other-subject', effect: 'permit', subjectMatch: 'someone' }],
  });
  assert.equal(decide().code, 'E_NOT_GRANTED');

  governance.setPolicy(tenant, {
    combining: 'deny-overrides',
    rules: [
      { id: 'permit-first', effect: 'permit', subjectMatch: 'producer' },
      { id: 'deny-second', effect: 'deny', subjectMatch: 'producer' },
    ],
  });
  assert.equal(decide().code, 'E_POLICY_DENY');
  assert.deepEqual(decide().plan, { policyId: policyId(), ruleId: 'deny-second' });

  governance.setPolicy(tenant, {
    combining: 'deny-overrides',
    rules: [
      { id: 'permit-first', effect: 'permit', subjectMatch: 'producer' },
      { id: 'indeterminate-second', effect: 'indeterminate', subjectMatch: 'producer' },
    ],
  });
  const denyOverridesIndeterminate = decide();
  assert.equal(denyOverridesIndeterminate.code, 'E_INDETERMINATE_DENY');
  assert.deepEqual(denyOverridesIndeterminate.plan, {
    policyId: policyId(),
    ruleId: 'indeterminate-second',
  });

  governance.setPolicy(tenant, {
    combining: 'deny-overrides',
    rules: [{ id: 'permit-only', effect: 'permit', subjectMatch: 'producer' }],
  });
  assert.equal(decide().code, 'E_NOT_GRANTED');

  governance.setPolicy(tenant, {
    combining: 'first-applicable',
    rules: [
      { id: 'first-permit', effect: 'permit', subjectMatch: 'producer' },
      { id: 'second-deny', effect: 'deny', subjectMatch: 'producer' },
    ],
  });
  assert.equal(decide().code, 'E_NOT_GRANTED');

  governance.setPolicy(tenant, {
    combining: 'first-applicable',
    rules: [
      { id: 'first-other', effect: 'deny', subjectMatch: 'someone' },
      { id: 'second-deny', effect: 'deny', subjectMatch: 'producer' },
    ],
  });
  const firstApplicableDeny = decide();
  assert.equal(firstApplicableDeny.code, 'E_POLICY_DENY');
  assert.deepEqual(firstApplicableDeny.plan, { policyId: policyId(), ruleId: 'second-deny' });

  governance.setPolicy(tenant, {
    combining: 'first-applicable',
    rules: [{ id: 'indeterminate-only', effect: 'indeterminate', subjectMatch: 'producer' }],
  });
  assert.equal(decide().code, 'E_INDETERMINATE_DENY');

  governance.setPolicy(tenant, {
    combining: 'first-applicable',
    rules: [{ id: 'other-only', effect: 'deny', subjectMatch: 'someone' }],
  });
  assert.equal(decide().code, 'E_NOT_GRANTED');

  governance.setPolicy(tenant, {
    combining: 'only-one-applicable',
    rules: [{ id: 'single-permit', effect: 'permit', subjectMatch: 'producer' }],
  });
  assert.equal(decide().code, 'E_NOT_GRANTED');

  governance.setPolicy(tenant, {
    combining: 'only-one-applicable',
    rules: [
      { id: 'permit-one', effect: 'permit', subjectMatch: 'producer' },
      { id: 'deny-two', effect: 'deny', subjectMatch: 'producer' },
    ],
  });
  const ambiguous = decide();
  assert.equal(ambiguous.code, 'E_INDETERMINATE_DENY');
  assert.deepEqual(ambiguous.plan, { policyId: policyId(), ruleId: null });

  governance.setPolicy(tenant, {
    combining: 'only-one-applicable',
    rules: [{ id: 'single-deny', effect: 'deny', subjectMatch: 'producer' }],
  });
  const singleDeny = decide();
  assert.equal(singleDeny.code, 'E_POLICY_DENY');
  assert.deepEqual(singleDeny.plan, { policyId: policyId(), ruleId: 'single-deny' });

  governance.setPolicy(tenant, {
    combining: 'only-one-applicable',
    rules: [
      { id: 'match-one', effect: 'indeterminate', subjectMatch: 'producer' },
      { id: 'other-two', effect: 'deny', subjectMatch: 'someone' },
    ],
  });
  assert.equal(decide().code, 'E_INDETERMINATE_DENY');

  governance.setPolicy(tenant, {
    combining: 'only-one-applicable',
    rules: [{ id: 'other-only', effect: 'deny', subjectMatch: 'someone' }],
  });
  assert.equal(decide().code, 'E_NOT_GRANTED');
});

test('governance decision pages are cursor-bounded and validated', () => {
  const { governance } = newGovernance();
  const tenant = 'acme';
  for (let index = 0; index < 5; index += 1) {
    governance.enforce(tenant, {
      principal: 'root',
      operation: 'mqs.queue:send',
      resourceId: 'mqs.queue:default:orders',
      resourceType: MQS_QUEUE_TYPE,
    });
  }
  const latest = governance.decisionsPage(tenant, { limit: 2 });
  assert.deepEqual(latest.entries.map((entry) => entry.seq), [4, 5]);
  assert.equal(latest.limit, 2);
  assert.equal(latest.before, null);
  assert.equal(latest.hasMore, true);
  assert.equal(latest.nextBefore, 4);
  const older = governance.decisionsPage(tenant, { limit: 2, before: latest.nextBefore! });
  assert.deepEqual(older.entries.map((entry) => entry.seq), [2, 3]);
  assert.equal(older.before, 4);
  assert.equal(older.hasMore, true);
  assert.equal(older.nextBefore, 2);
  const oldest = governance.decisionsPage(tenant, { limit: 2, before: older.nextBefore! });
  assert.deepEqual(oldest.entries.map((entry) => entry.seq), [1]);
  assert.equal(oldest.hasMore, false);
  assert.equal(oldest.nextBefore, null);
  assert.equal(latest.after, null);
  assert.equal(latest.nextAfter, null);
  const defaults = governance.decisionsPage(tenant);
  assert.equal(defaults.limit, 20);
  assert.equal(defaults.entries.length, 5);
  assert.equal(defaults.hasMore, false);
  assert.equal(defaults.after, null);
  assert.equal(defaults.nextAfter, null);
  const empty = governance.decisionsPage(tenant, { before: 1 });
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextBefore, null);
  const fresh = governance.decisionsPage('fresh');
  assert.deepEqual(fresh.entries, []);
  assert.equal(fresh.hasMore, false);
  const forward = governance.decisionsPage(tenant, { limit: 2, after: 0 });
  assert.deepEqual(forward.entries.map((entry) => entry.seq), [1, 2]);
  assert.equal(forward.after, 0);
  assert.equal(forward.before, null);
  assert.equal(forward.hasMore, true);
  assert.equal(forward.nextAfter, 2);
  assert.equal(forward.nextBefore, null);
  const middle = governance.decisionsPage(tenant, { limit: 2, after: forward.nextAfter! });
  assert.deepEqual(middle.entries.map((entry) => entry.seq), [3, 4]);
  assert.equal(middle.after, 2);
  assert.equal(middle.hasMore, true);
  assert.equal(middle.nextAfter, 4);
  const tail = governance.decisionsPage(tenant, { limit: 2, after: middle.nextAfter! });
  assert.deepEqual(tail.entries.map((entry) => entry.seq), [5]);
  assert.equal(tail.hasMore, false);
  assert.equal(tail.nextAfter, null);
  const range = governance.decisionsPage(tenant, { limit: 2, after: 1, before: 5 });
  assert.deepEqual(range.entries.map((entry) => entry.seq), [2, 3]);
  assert.equal(range.after, 1);
  assert.equal(range.before, 5);
  assert.equal(range.hasMore, true);
  assert.equal(range.nextAfter, 3);
  assert.equal(range.nextBefore, null);
  const rangeDone = governance.decisionsPage(tenant, { limit: 5, after: 3, before: 5 });
  assert.deepEqual(rangeDone.entries.map((entry) => entry.seq), [4]);
  assert.equal(rangeDone.hasMore, false);
  assert.equal(rangeDone.nextAfter, null);
  const exhausted = governance.decisionsPage(tenant, { after: 5 });
  assert.deepEqual(exhausted.entries, []);
  assert.equal(exhausted.hasMore, false);
  assert.equal(exhausted.nextAfter, null);
  expectNovaError(() => governance.decisionsPage(tenant, { limit: 0 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.decisionsPage(tenant, { limit: 101 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.decisionsPage(tenant, { limit: 1.5 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.decisionsPage(tenant, { before: 0 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.decisionsPage(tenant, { before: Number.NaN }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.decisionsPage(tenant, { after: -1 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.decisionsPage(tenant, { after: 1.5 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.decisionsPage(tenant, { after: 4, before: 4 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.decisionsPage(tenant, { after: 5, before: 2 }), 'E_MQS_BAD_REQUEST');
});

test('governance decisions form a digest chain and detect tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-gov-'));
  try {
    const statePath = join(dir, 'mqs-state.json');
    const store = createMqsStore({ now: () => 1000, statePath });
    const governance = createMqsGovernance(store, testAuthzPrimitives());
    const first = governance.enforce('acme', {
      principal: 'root',
      operation: 'mqs.queue:send',
      resourceId: 'mqs.queue:default:orders',
      resourceType: MQS_QUEUE_TYPE,
    });
    assert.equal(first.audit.seq, 1);
    assert.match(first.audit.digest, /^[0-9a-f]{64}$/);
    const second = governance.enforce('acme', {
      principal: 'producer',
      operation: 'mqs.queue:send',
      resourceId: 'mqs.queue:default:orders',
      resourceType: MQS_QUEUE_TYPE,
    });
    assert.equal(second.audit.seq, 2);
    assert.equal(second.allowed, false);
    const chain = governance.auditChainValid('acme');
    assert.deepEqual(chain, { valid: true, length: 2, headDigest: second.audit.digest });
    const entries = governance.decisions('acme');
    assert.equal(entries[0]!.prevDigest, 'sha256:genesis');
    assert.equal(entries[1]!.prevDigest, entries[0]!.digest);
    assert.deepEqual(governance.summary('acme'), {
      resources: 0,
      bindings: 0,
      policyId: null,
      chainLength: 2,
      chainHead: second.audit.digest,
      chainValid: true,
    });

    const reloadedStore = createMqsStore({ now: () => 2000, statePath });
    const reloaded = createMqsGovernance(reloadedStore, testAuthzPrimitives());
    assert.equal(reloaded.decisions('acme').length, 2);
    assert.equal(reloaded.auditChainValid('acme').valid, true);

    const stored = store.governanceStates()['acme']!;
    const mutable = stored.decisions[0] as { digest: string };
    const originalDigest = mutable.digest;
    mutable.digest = 'sha256:bad';
    const digestTamper = governance.auditChainValid('acme');
    assert.equal(digestTamper.valid, false);
    assert.equal(digestTamper.at, 1);
    assert.equal(digestTamper.length, 2);
    mutable.digest = originalDigest;
    const secondEntry = stored.decisions[1] as { prevDigest: string };
    secondEntry.prevDigest = 'sha256:other';
    const linkTamper = governance.auditChainValid('acme');
    assert.equal(linkTamper.valid, false);
    assert.equal(linkTamper.at, 2);
    secondEntry.prevDigest = originalDigest;
    assert.equal(governance.auditChainValid('acme').valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('governance validation reports vocabulary and operation-set verdicts', () => {
  const { governance } = newGovernance();
  const tenant = 'acme';
  expectNovaError(() => governance.validate('bad'), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.validate({ attributes: {} }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.validate({ kind: 'mqs.queue', bogus: 1 }), 'E_MQS_BAD_REQUEST');
  expectNovaError(() => governance.validate({ kind: 'mqs.queue', attributes: 'bad' }), 'E_MQS_BAD_REQUEST');
  expectNovaError(
    () => governance.validate({ kind: 'mqs.queue', operations: 'send' }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.validate({ kind: 'mqs.queue', operations: [1] }),
    'E_MQS_BAD_REQUEST',
  );

  assert.deepEqual(governance.validate({ kind: MQS_QUEUE_TYPE, attributes: { queue: 'orders' } }), {
    codes: [],
    unknownUnit: null,
    rangeHole: null,
    missingUnits: false,
    allOrNothing: true,
  });
  assert.deepEqual(
    governance.validate({ kind: MQS_QUEUE_TYPE, attributes: { bogus: 'x' } }).codes,
    ['E_ATTRIBUTE_UNKNOWN'],
  );
  assert.deepEqual(governance.validate({ kind: 'mqs.nope' }).codes, ['E_RESOURCE_TYPE_UNKNOWN']);
  assert.deepEqual(governance.validate({ kind: MQS_QUEUE_TYPE, operations: ['mqs.queue:fly'] }), {
    codes: ['E_UNKNOWN_UNIT'],
    unknownUnit: ['mqs.queue:fly'],
    rangeHole: null,
    missingUnits: false,
    allOrNothing: true,
  });
  assert.deepEqual(governance.validate({ kind: MQS_QUEUE_TYPE, operations: [] }), {
    codes: ['E_MISSING_UNITS'],
    unknownUnit: null,
    rangeHole: null,
    missingUnits: true,
    allOrNothing: true,
  });
  const hole = governance.validate({
    kind: MQS_QUEUE_TYPE,
    operations: ['mqs.queue:create', 'mqs.queue:send'],
    contiguous: true,
  });
  assert.deepEqual(hole.codes, ['E_RANGE_HOLE']);
  assert.equal(hole.rangeHole !== null && hole.rangeHole.includes('mqs.queue:describe'), true);
  assert.equal(hole.unknownUnit, null);
  assert.equal(hole.missingUnits, false);
  assert.deepEqual(
    governance.validate({ kind: MQS_QUEUE_TYPE, operations: ['mqs.queue:create', 'mqs.queue:send'] }).codes,
    [],
  );
  assert.deepEqual(
    governance.validate({ kind: MQS_QUEUE_TYPE, operations: ['mqs.queue:send'], contiguous: true }).codes,
    [],
  );

  const principals = governance.setSuperAdmin(tenant, { principal: 'u.ada', grant: true });
  assert.deepEqual([...principals], ['root', 'root@platform', 'u.ada']);
  assert.equal(governance.isSuperAdmin(tenant, 'u.ada'), true);
  assert.deepEqual(
    [...governance.setSuperAdmin(tenant, { principal: 'u.ada', grant: true })],
    ['root', 'root@platform', 'u.ada'],
  );
  assert.deepEqual(
    [...governance.setSuperAdmin(tenant, { principal: 'u.ada', grant: false })],
    ['root', 'root@platform'],
  );
  assert.deepEqual(
    [...governance.setSuperAdmin(tenant, { principal: 'u.ada', grant: false })],
    ['root', 'root@platform'],
  );
  expectNovaError(() => governance.setSuperAdmin(tenant, 'bad'), 'E_MQS_BAD_REQUEST');
  expectNovaError(
    () => governance.setSuperAdmin(tenant, { principal: 'u.ada', grant: true, bogus: 1 }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.setSuperAdmin(tenant, { principal: 'u:ada', grant: true }),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => governance.setSuperAdmin(tenant, { principal: 'u.ada', grant: 'yes' }),
    'E_MQS_BAD_REQUEST',
  );
  assert.deepEqual([...governance.superAdmins(tenant)], ['root', 'root@platform']);
});

test('gateway governance routes require a log-materialized super admin', () => {
  const gateway = createMqsGateway(undefined, undefined, testGatewayOptions({ now: () => 1000 }));
  const routes = gatewayRoutes(gateway);
  const admin = (body: unknown): MqsHttpContext => ({ tenant: 'acme', body });
  const user = (body: unknown): MqsHttpContext => ({ tenant: 'acme', body, principal: 'u.ada' });

  const resource = routes.get('POST /control/mqs/resources')!(
    {},
    admin({
      resourceId: 'mqs.queue:proj:orders',
      kind: 'mqs.queue',
      attributes: { queue: 'orders' },
    }),
  );
  assert.equal(resource.status, 201);
  const binding = routes.get('POST /control/mqs/bindings')!(
    {},
    admin({
      items: [
        {
          roleId: 'u.ada',
          resourceId: 'mqs.queue:proj:orders',
          operationSet: ['mqs.queue:send'],
        },
      ],
    }),
  );
  assert.equal(binding.status, 201);
  assert.deepEqual(binding.results, { code: 'OK', materialized: 1 });
  const policy = routes.get('PUT /control/mqs/policies')!(
    {},
    admin({ rules: [{ effect: 'permit', subjectMatch: 'u.ada' }] }),
  );
  assert.equal((policy.results as Record<string, unknown>)['declared'], true);

  const governanceCases: readonly (readonly [string, Record<string, string>, unknown])[] = [
    ['GET /control/mqs/quotas', {}, undefined],
    ['PUT /control/mqs/quotas', {}, { maxQueues: 1 }],
    ['GET /control/mqs/policies', {}, undefined],
    ['PUT /control/mqs/policies', {}, { rules: [] }],
    ['GET /control/mqs/principals', {}, undefined],
    ['POST /control/mqs/principals', {}, { principal: 'u.ada', grant: true }],
    ['GET /control/mqs/resources', {}, undefined],
    ['POST /control/mqs/resources', {}, {}],
    ['DELETE /control/mqs/resources/:id', { id: 'mqs.queue:proj:orders' }, undefined],
    ['GET /control/mqs/bindings', {}, undefined],
    ['POST /control/mqs/bindings', {}, { items: [] }],
    ['GET /control/mqs/decisions', {}, undefined],
    ['POST /control/mqs/validate', {}, { kind: 'mqs.queue' }],
    ['GET /control/mqs/summary', {}, undefined],
  ];
  for (const [route, params, body] of governanceCases) {
    const handler = routes.get(route);
    assert.ok(handler !== undefined, route);
    expectNovaError(() => handler(params, user(body)), 'E_SUPERADMIN_REQUIRED');
  }

  const replay = routes.get('GET /control/mqs/decisions')!(
    {},
    { ...admin(undefined), url: new URL('http://localhost/control/mqs/decisions?replay=1') },
  );
  const replayResult = replay.results as Record<string, unknown>;
  assert.equal(replayResult['chainValid'], true);
  assert.equal(replayResult['replayValid'], true);

  const summary = routes.get('GET /control/mqs/summary')!({}, admin(undefined));
  assert.deepEqual(summary.results, {
    resources: 1,
    bindings: 1,
    policyId: gateway.governance.policy('acme')!.id,
    chainLength: 0,
    chainHead: 'sha256:genesis',
    chainValid: true,
  });
  const missingResource = routes.get('DELETE /control/mqs/resources/:id')!(
    { id: 'mqs.queue:missing' },
    admin(undefined),
  );
  assert.deepEqual(missingResource.results, { removed: false });
  const principals = routes.get('POST /control/mqs/principals')!(
    {},
    admin({ principal: 'u.ada', grant: true }),
  );
  assert.deepEqual(principals.results, {
    declared: true,
    superAdmins: ['root', 'root@platform', 'u.ada'],
  });
  const validation = routes.get('POST /control/mqs/validate')!(
    {},
    admin({ kind: 'mqs.queue', attributes: { queue: 'orders' } }),
  );
  assert.deepEqual(validation.results, {
    codes: [],
    unknownUnit: null,
    rangeHole: null,
    missingUnits: false,
    allOrNothing: true,
  });
  const listedResources = routes.get('GET /control/mqs/resources')!({}, admin(undefined));
  assert.equal((listedResources.results as { total: number }).total, 1);
  const listedBindings = routes.get('GET /control/mqs/bindings')!({}, admin(undefined));
  assert.equal((listedBindings.results as { total: number }).total, 1);
  const decision = routes.get('GET /control/mqs/decisions')!({}, admin(undefined));
  assert.equal((decision.results as { length: number }).length, 0);
  expectNovaError(
    () =>
      routes.get('GET /control/mqs/decisions')!(
        {},
        { ...admin(undefined), url: new URL('http://localhost/control/mqs/decisions?limit=abc') },
      ),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      routes.get('GET /control/mqs/decisions')!(
        {},
        { ...admin(undefined), url: new URL('http://localhost/control/mqs/decisions?before=0') },
      ),
    'E_MQS_BAD_REQUEST',
  );
  const paged = routes.get('GET /control/mqs/decisions')!(
    {},
    { ...admin(undefined), url: new URL('http://localhost/control/mqs/decisions?limit=5&before=10') },
  );
  const pagedResult = paged.results as Record<string, unknown>;
  assert.deepEqual(pagedResult['entries'], []);
  assert.deepEqual(pagedResult['page'], {
    limit: 5,
    before: 10,
    after: null,
    hasMore: false,
    nextBefore: null,
    nextAfter: null,
  });
  expectNovaError(
    () =>
      routes.get('GET /control/mqs/decisions')!(
        {},
        { ...admin(undefined), url: new URL('http://localhost/control/mqs/decisions?after=-1') },
      ),
    'E_MQS_BAD_REQUEST',
  );
  const forwardPage = routes.get('GET /control/mqs/decisions')!(
    {},
    { ...admin(undefined), url: new URL('http://localhost/control/mqs/decisions?limit=5&after=0') },
  );
  assert.deepEqual((forwardPage.results as Record<string, unknown>)['page'], {
    limit: 5,
    before: null,
    after: 0,
    hasMore: false,
    nextBefore: null,
    nextAfter: null,
  });
});

test('project plane routes enforce per-request governance checks', () => {
  const gateway = createMqsGateway(undefined, undefined, testGatewayOptions({ now: () => 1000 }));
  const routes = gatewayRoutes(gateway);
  const admin = (body: unknown): MqsHttpContext => ({ tenant: 'acme', body });
  const user = (body: unknown): MqsHttpContext => ({ tenant: 'acme', body, principal: 'u.ada' });

  routes.get('POST /v1/projects/:project/topics/:topic')!({ project: 'proj', topic: 'orders' }, admin({}));
  routes.get('POST /v1/projects/:project/subscriptions/:id')!(
    { project: 'proj', id: 'sub-1' },
    admin({ topic: 'orders' }),
  );

  expectNovaError(
    () => routes.get('POST /v1/projects/:project/topics/:topic')!({ project: 'proj', topic: 'orders' }, user({})),
    'E_ACCESS_DENIED',
  );
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-2' },
        user({ topic: 'orders' }),
      ),
    'E_ACCESS_DENIED',
  );
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/subscriptions')!(
        { project: 'proj' },
        user({ id: 'sub-2', topic: 'orders' }),
      ),
    'E_ACCESS_DENIED',
  );
  assert.deepEqual(routes.get('GET /v1/projects/:project/subscriptions')!({ project: 'proj' }, user(undefined)).results, {
    subscriptions: [],
  });
  expectNovaError(
    () =>
      routes.get('GET /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-1' },
        user(undefined),
      ),
    'E_ACCESS_DENIED',
  );
  expectNovaError(
    () =>
      routes.get('PATCH /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-1' },
        user({ ackDeadlineSeconds: 10 }),
      ),
    'E_ACCESS_DENIED',
  );
  expectNovaError(
    () =>
      routes.get('DELETE /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-1' },
        user(undefined),
      ),
    'E_ACCESS_DENIED',
  );
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/snapshots/:name')!(
        { project: 'proj', name: 'snap-1' },
        user({ subscription: 'sub-1' }),
      ),
    'E_ACCESS_DENIED',
  );
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-1:pull' },
        user({ maxMessages: 1 }),
      ),
    'E_ACCESS_DENIED',
  );
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-1:weird' },
        user({ topic: 'orders' }),
      ),
    'E_ACCESS_DENIED',
  );
  expectNovaError(
    () =>
      routes.get('GET /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-missing' },
        user(undefined),
      ),
    'E_RESOURCE_NOT_FOUND',
  );
  expectNovaError(
    () =>
      routes.get('GET /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'bad id' },
        user(undefined),
      ),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/snapshots/:name')!(
        { project: 'proj', name: 'snap-1' },
        user({ subscription: 'sub-missing' }),
      ),
    'E_RESOURCE_NOT_FOUND',
  );

  gateway.governance.bindOperations('acme', {
    items: [
      {
        roleId: 'u.ada',
        resourceId: 'mqs.queue:proj:orders',
        operationSet: ['mqs.queue:create', 'mqs.queue:describe'],
      },
      {
        roleId: 'u.ada',
        resourceId: 'mqs.subscription:proj:orders:sub-1',
        operationSet: [
          'mqs.subscription:describe',
          'mqs.subscription:filter',
          'mqs.subscription:receive',
          'mqs.subscription:snapshot',
          'mqs.subscription:delete',
        ],
      },
    ],
  });
  const created = routes.get('POST /v1/projects/:project/topics/:topic')!({ project: 'proj', topic: 'orders' }, user({}));
  assert.deepEqual(created.results, { project: 'proj', topic: 'orders', created: false });
  const listed = routes.get('GET /v1/projects/:project/subscriptions')!({ project: 'proj' }, user(undefined));
  const subscriptions = listed.results as { subscriptions: { id: string }[] };
  assert.deepEqual(subscriptions.subscriptions.map((view) => view.id), ['sub-1']);
  const fetched = routes.get('GET /v1/projects/:project/subscriptions/:id')!(
    { project: 'proj', id: 'sub-1' },
    user(undefined),
  );
  assert.equal((fetched.results as Record<string, unknown>)['id'], 'sub-1');
  const patched = routes.get('PATCH /v1/projects/:project/subscriptions/:id')!(
    { project: 'proj', id: 'sub-1' },
    user({ ackDeadlineSeconds: 12 }),
  );
  assert.equal((patched.results as Record<string, unknown>)['ackDeadlineSeconds'], 12);
  const pulled = routes.get('POST /v1/projects/:project/subscriptions/:id')!(
    { project: 'proj', id: 'sub-1:pull' },
    user({ maxMessages: 1 }),
  );
  assert.deepEqual(pulled.results, { messages: [] });
  const snapshot = routes.get('POST /v1/projects/:project/snapshots/:name')!(
    { project: 'proj', name: 'snap-1' },
    user({ subscription: 'sub-1' }),
  );
  assert.equal((snapshot.results as Record<string, unknown>)['snapshotId'], 'snapshot-proj-snap-1');
  const removed = routes.get('DELETE /v1/projects/:project/subscriptions/:id')!(
    { project: 'proj', id: 'sub-1' },
    user(undefined),
  );
  assert.deepEqual(removed.results, { removed: true });
  assert.equal(
    gateway.governance.resources('acme').some((resource) => resource.resourceId === 'mqs.subscription:proj:orders:sub-1'),
    false,
  );

  gateway.governance.registerResource('acme', {
    resourceId: 'mqs.subscription:proj:orders:sub-2',
    kind: MQS_SUBSCRIPTION_TYPE,
    attributes: { topic: 'orders' },
  });
  gateway.governance.bindOperations('acme', {
    items: [
      {
        roleId: 'u.ada',
        resourceId: 'mqs.subscription:proj:orders:sub-2',
        operationSet: ['mqs.subscription:create'],
      },
    ],
  });
  const byBody = routes.get('POST /v1/projects/:project/subscriptions')!(
    { project: 'proj' },
    user({ id: 'sub-2', topic: 'orders' }),
  );
  assert.equal((byBody.results as Record<string, unknown>)['id'], 'sub-2');
  expectNovaError(
    () => routes.get('POST /v1/projects/:project/subscriptions')!({ project: 'proj' }, admin({})),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () => routes.get('POST /v1/projects/:project/subscriptions')!({ project: 'proj' }, admin('bad')),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-4' },
        admin({}),
      ),
    'E_MQS_BAD_REQUEST',
  );
  expectNovaError(
    () =>
      routes.get('POST /v1/projects/:project/subscriptions/:id')!(
        { project: 'proj', id: 'sub-3' },
        user({ topic: 'orders' }),
      ),
    'E_ACCESS_DENIED',
  );
});

test('sqs dispatch authorizes every action against the governance document', () => {
  const gateway = createMqsGateway(undefined, undefined, testGatewayOptions({ now: () => 1000 }));
  const created = gateway.sqs.dispatch('acme', 'host', 'CreateQueue', { QueueName: 'orders' }) as {
    QueueUrl: string;
  };
  assert.equal(created.QueueUrl, 'urn:novadb:mqs:orders:default');
  const producer = (action: string, params: Record<string, unknown>): unknown =>
    gateway.sqs.dispatch('acme', 'host', action, params, 'producer');

  const denied = expectSqsError(
    () => producer('SendMessage', { QueueUrl: 'orders', MessageBody: 'x' }),
    'AccessDenied',
  );
  assert.equal(denied.status, 403);
  assert.ok(denied.message.includes('E_NOT_GRANTED'));
  expectSqsError(() => producer('GetQueueUrl', { QueueName: 'orders' }), 'AccessDenied');
  expectSqsError(() => producer('DeleteQueue', { QueueUrl: 'orders' }), 'AccessDenied');
  expectSqsError(() => producer('ReceiveMessage', { QueueUrl: 'orders' }), 'AccessDenied');
  expectSqsError(() => producer('PurgeQueue', { QueueUrl: 'orders' }), 'AccessDenied');
  expectSqsError(() => producer('TagQueue', { QueueUrl: 'orders', Tags: { a: 'b' } }), 'AccessDenied');
  expectSqsError(() => producer('AddPermission', { QueueUrl: 'orders' }), 'AccessDenied');
  assert.deepEqual((producer('ListQueues', {}) as { QueueUrls: string[] }).QueueUrls, []);
  assert.ok(gateway.governance.decisions('acme').length >= 7);

  gateway.governance.bindOperations('acme', {
    items: [
      { roleId: 'producer', resourceId: 'mqs.queue:default:orders', operationSet: ['mqs.queue:send'] },
    ],
  });
  const sent = producer('SendMessage', { QueueUrl: 'orders', MessageBody: 'hello' }) as Record<string, unknown>;
  assert.equal(typeof sent['MessageId'], 'string');
  assert.deepEqual((producer('ListQueues', {}) as { QueueUrls: string[] }).QueueUrls, []);

  gateway.governance.bindOperations('acme', {
    items: [
      {
        roleId: 'producer',
        resourceId: 'mqs.queue:default:orders',
        operationSet: ['mqs.queue:send', 'mqs.queue:describe'],
      },
    ],
  });
  const listed = producer('ListQueues', {}) as { QueueUrls: string[] };
  assert.equal(listed.QueueUrls.length, 1);
  assert.equal(listed.QueueUrls[0], 'urn:novadb:mqs:orders:default');
  assert.ok((producer('GetQueueUrl', { QueueName: 'orders' }) as { QueueUrl: string }).QueueUrl.includes('orders'));
  assert.deepEqual(
    Object.keys(producer('GetQueueAttributes', { QueueUrl: 'orders', AttributeNames: ['All'] }) as object),
    ['Attributes'],
  );

  expectSqsError(() => producer('ReceiveMessage', { QueueUrl: 'orders' }), 'AccessDenied');
  gateway.governance.bindOperations('acme', {
    items: [
      {
        roleId: 'producer',
        resourceId: 'mqs.subscription:default:orders:default',
        operationSet: ['mqs.subscription:receive', 'mqs.subscription:ack', 'mqs.subscription:seek'],
      },
    ],
  });
  const received = producer('ReceiveMessage', { QueueUrl: 'orders' }) as {
    Messages: { ReceiptHandle: string }[];
  };
  assert.equal(received.Messages.length, 1);
  producer('DeleteMessage', { QueueUrl: 'orders', ReceiptHandle: received.Messages[0]!.ReceiptHandle });
  const seeked = producer('Seek', { QueueUrl: 'orders', Offset: 0 }) as Record<string, string>;
  assert.equal(seeked['SeekedTo'], '0');

  gateway.governance.bindOperations('acme', {
    items: [
      {
        roleId: 'producer',
        resourceId: 'mqs.queue:default:orders',
        operationSet: ['mqs.queue:send', 'mqs.queue:describe', 'mqs.queue:attributes', 'mqs.queue:tag'],
      },
    ],
  });
  producer('SetQueueAttributes', { QueueUrl: 'orders', Attributes: { VisibilityTimeout: '45' } });
  producer('TagQueue', { QueueUrl: 'orders', Tags: { team: 'core' } });
  const tags = producer('ListQueueTags', { QueueUrl: 'orders' }) as { Tags: Record<string, string> };
  assert.deepEqual(tags.Tags, { team: 'core' });
  producer('UntagQueue', { QueueUrl: 'orders', TagKeys: ['team'] });

  const routes = gatewayRoutes(gateway);
  const jsonDenied = routes.get('POST /')!(
    {},
    {
      tenant: 'acme',
      body: { QueueUrl: 'orders' },
      headers: { 'x-amz-target': 'AmazonSQS.DeleteQueue' },
      principal: 'producer',
    },
  );
  assert.equal(jsonDenied.status, 403);
  assert.equal(jsonDenied.raw?.status, 403);
  assert.equal(
    (JSON.parse(jsonDenied.raw?.body ?? '{}') as Record<string, unknown>)['__type'],
    'com.amazonaws.sqs#AccessDenied',
  );
  const xmlDenied = routes.get('POST /')!(
    {},
    {
      tenant: 'acme',
      body: { Action: 'DeleteQueue', QueueUrl: 'orders' },
      principal: 'producer',
    },
  );
  assert.equal(xmlDenied.status, 403);
  assert.ok(xmlDenied.raw?.body.includes('<Code>AccessDenied</Code>'));
  gateway.governance.bindOperations('acme', {
    items: [
      {
        roleId: 'producer',
        resourceId: 'mqs.queue:default:orders',
        operationSet: ['mqs.queue:delete'],
      },
    ],
  });
  const jsonDeleted = routes.get('POST /')!(
    {},
    {
      tenant: 'acme',
      body: { QueueUrl: 'orders' },
      headers: { 'x-amz-target': 'AmazonSQS.DeleteQueue' },
      principal: 'producer',
    },
  );
  assert.equal(jsonDeleted.status, 200);
  assert.equal(
    gateway.governance.resources('acme').some((entry) => entry.resourceId === 'mqs.queue:default:orders'),
    false,
  );
});
