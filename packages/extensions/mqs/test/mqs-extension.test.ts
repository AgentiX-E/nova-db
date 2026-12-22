import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MQS_CAPABILITIES,
  NovaError,
  createMqsGateway,
  createMqsPlane,
  isMqsErrorCode,
} from '../src/index.ts';
import { testGatewayOptions } from './authz-harness.ts';
import type { MqsGatewayHost, MqsHttpContext, MqsHttpReply } from '../src/index.ts';

test('mqs extension manifest and closed capability list', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest['name'], '@agentix-e/novadb-extension-mqs');
  assert.deepEqual(manifest['dependencies'], {});
  assert.equal(manifest['bin'], undefined);
  assert.deepEqual([...MQS_CAPABILITIES], [
    'mqs.topics',
    'mqs.subscriptions',
    'mqs.seek',
    'mqs.snapshots',
    'mqs.policies',
    'mqs.bindings',
  ]);
  assert.equal(isMqsErrorCode('E_MQS_BAD_REQUEST'), true);
  assert.equal(isMqsErrorCode('E_UNKNOWN'), false);
  const problem = new NovaError('E_INVALID_POLICY').toProblem();
  assert.equal(problem.status, 422);
  assert.equal(problem.retryable, false);
  assert.equal(problem.detail, undefined);
  assert.equal(problem.context, undefined);
  const detailed = new NovaError('E_RESOURCE_NOT_FOUND', 'gone', { id: 's1' }).toProblem();
  assert.equal(detailed.detail, 'gone');
  assert.deepEqual(detailed.context, { id: 's1' });
  const fallback = new NovaError('E_UNDECLARED');
  assert.equal(fallback.status, 500);
  assert.equal(fallback.retryable, true);
});

test('mqs plane manages topics and enforces topic quotas', () => {
  const plane = createMqsPlane();
  assert.deepEqual(plane.createTopic('acme', 'proj', 'orders'), { topic: 'orders', created: true });
  assert.deepEqual(plane.createTopic('acme', 'proj', 'orders'), { topic: 'orders', created: false });
  assert.throws(() => plane.createTopic('acme', 'proj', 'bad name'), NovaError);
  assert.throws(() => plane.createTopic('acme', 'bad project', 'orders'), NovaError);
  assert.throws(() => plane.createTopic('', 'proj', 'orders'), NovaError);
  const partial = plane.setPolicy('acme', { maxQueues: 1 });
  assert.equal(partial.maxQueues, 1);
  assert.equal(partial.maxSubscriptions, 1000);
  assert.throws(() => plane.createTopic('acme', 'proj', 'events'), NovaError);
});

test('mqs plane creates, lists, updates and deletes subscriptions', () => {
  const plane = createMqsPlane();
  assert.deepEqual(plane.listSubscriptions('acme', 'proj'), []);
  plane.createTopic('acme', 'proj', 'orders');
  const byIdParam = plane.createSubscription('acme', 'proj', 'sub-1', { topic: 'orders' });
  assert.equal(byIdParam.id, 'sub-1');
  assert.equal(byIdParam.filter, null);
  assert.equal(byIdParam.ackDeadlineSeconds, 30);
  assert.equal(byIdParam.messageRetentionSeconds, 604800);
  assert.equal(byIdParam.watermark, 0);
  assert.equal(byIdParam.ackedCount, 0);
  const byBodyId = plane.createSubscription('acme', 'proj', undefined, {
    id: 'sub-2',
    topic: 'orders',
    filter: 'attributes.kind="a"',
    ackDeadlineSeconds: 10,
    messageRetentionSeconds: 3600,
  });
  assert.equal(byBodyId.id, 'sub-2');
  assert.equal(byBodyId.filter, 'attributes.kind="a"');
  assert.equal(byBodyId.ackDeadlineSeconds, 10);
  assert.equal(byBodyId.messageRetentionSeconds, 3600);
  assert.equal(plane.listSubscriptions('acme', 'proj').length, 2);
  assert.equal(plane.getSubscription('acme', 'proj', 'sub-2').id, 'sub-2');

  assert.throws(() => plane.createSubscription('acme', 'proj', 'sub-1', { topic: 'orders' }), NovaError);
  assert.throws(() => plane.createSubscription('acme', 'proj', 'sub-3', { topic: 'missing' }), NovaError);
  assert.throws(() => plane.createSubscription('acme', 'proj', 'sub-3', { topic: 'orders', filter: '' }), NovaError);
  assert.throws(() => plane.createSubscription('acme', 'proj', 'sub-3', { topic: 'orders', ackDeadlineSeconds: 0 }), NovaError);
  assert.throws(
    () => plane.createSubscription('acme', 'proj', 'sub-3', { topic: 'orders', messageRetentionSeconds: 1 }),
    NovaError,
  );
  assert.throws(() => plane.createSubscription('acme', 'proj', 'sub-3', 'no'), NovaError);
  assert.throws(() => plane.createSubscription('acme', 'proj', undefined, {}), NovaError);
  planaQuotaCheck(plane);

  const updated = plane.updateSubscription('acme', 'proj', 'sub-1', { filter: 'attributes.x="1"', ackDeadlineSeconds: 45 });
  assert.equal(updated.filter, 'attributes.x="1"');
  assert.equal(updated.ackDeadlineSeconds, 45);
  assert.equal(updated.messageRetentionSeconds, 604800);
  const updated2 = plane.updateSubscription('acme', 'proj', 'sub-1', { messageRetentionSeconds: 120 });
  assert.equal(updated2.messageRetentionSeconds, 120);
  const updated3 = plane.updateSubscription('acme', 'proj', 'sub-1', { ackDeadlineSeconds: 20 });
  assert.equal(updated3.ackDeadlineSeconds, 20);
  assert.throws(() => plane.updateSubscription('acme', 'proj', 'sub-1', 'bad'), NovaError);
  assert.throws(() => plane.updateSubscription('acme', 'proj', 'sub-1', {}), NovaError);
  assert.throws(() => plane.updateSubscription('acme', 'proj', 'sub-1', { topic: 'orders' }), NovaError);
  assert.throws(() => plane.getSubscription('acme', 'proj', 'missing'), NovaError);

  assert.deepEqual(plane.deleteSubscription('acme', 'proj', 'sub-2'), { removed: true });
  assert.deepEqual(plane.deleteSubscription('acme', 'proj', 'sub-2'), { removed: false });
});

function planaQuotaCheck(plane: ReturnType<typeof createMqsPlane>): void {
  plane.setPolicy('quota', { maxSubscriptions: 1 });
  plane.createTopic('quota', 'proj', 't');
  plane.createSubscription('quota', 'proj', 's1', { topic: 't' });
  assert.throws(() => plane.createSubscription('quota', 'proj', 's2', { topic: 't' }), NovaError);
}

test('mqs plane validates policies, principals and snapshots', () => {
  const plane = createMqsPlane();
  assert.deepEqual(plane.getPolicy('acme'), { maxQueues: 100, maxSubscriptions: 1000 });
  const policy = plane.setPolicy('acme', { maxQueues: 5, maxSubscriptions: 50 });
  assert.deepEqual(policy, { maxQueues: 5, maxSubscriptions: 50 });
  assert.equal(plane.getPolicy('acme').maxQueues, 5);
  assert.throws(() => plane.setPolicy('acme', 'bad'), NovaError);
  assert.throws(() => plane.setPolicy('acme', { extra: 1 }), NovaError);
  assert.throws(() => plane.setPolicy('acme', { maxQueues: 0 }), NovaError);
  assert.throws(() => plane.setPolicy('acme', { maxQueues: 1.5 }), NovaError);
  assert.throws(() => plane.setPolicy('acme', { maxQueues: 200000 }), NovaError);
  assert.throws(() => plane.setPolicy('acme', { maxSubscriptions: 0 }), NovaError);
  assert.throws(() => plane.setPolicy('acme', { maxSubscriptions: 1.5 }), NovaError);
  assert.throws(() => plane.setPolicy('acme', { maxSubscriptions: 200000 }), NovaError);

  assert.deepEqual([...plane.listPrincipals('acme')], []);
  assert.deepEqual([...plane.addPrincipal('acme', { principal: 'u:zed' })], ['u:zed']);
  assert.deepEqual([...plane.addPrincipal('acme', { principal: 'u:ada' })], ['u:ada', 'u:zed']);
  assert.deepEqual([...plane.addPrincipal('acme', { principal: 'u:ada' })], ['u:ada', 'u:zed']);
  assert.throws(() => plane.addPrincipal('acme', 'bad'), NovaError);
  assert.throws(() => plane.addPrincipal('acme', { principal: '' }), NovaError);

  plane.createTopic('acme', 'proj', 'orders');
  plane.createSubscription('acme', 'proj', 'sub-1', { topic: 'orders' });
  const snapshot = plane.createSnapshot('acme', 'proj', 'snap-1', { subscription: 'sub-1' });
  assert.deepEqual(snapshot, {
    name: 'snap-1',
    snapshotId: 'snapshot-proj-snap-1',
    subscription: 'sub-1',
    watermark: 0,
    acked: [],
  });
  assert.throws(() => plane.createSnapshot('acme', 'proj', 'snap-1', { subscription: 'sub-1' }), NovaError);
  assert.throws(() => plane.createSnapshot('acme', 'proj', 'snap-2', { subscription: 'missing' }), NovaError);
  assert.throws(() => plane.createSnapshot('acme', 'proj', 'snap-2', 'bad'), NovaError);
  assert.throws(() => plane.createSnapshot('acme', 'proj', 'bad name', { subscription: 'sub-1' }), NovaError);
});

test('mqs gateway mounts the project, subscription, snapshot and control routes', () => {
  const gateway = createMqsGateway(undefined, undefined, testGatewayOptions());
  assert.equal(gateway.capability, 'mqs');
  const routes = new Map<
    string,
    (params: Record<string, string>, ctx: MqsHttpContext) => MqsHttpReply
  >();
  const host: MqsGatewayHost = {
    lsn: () => 11,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  assert.equal(routes.size, 23);
  const ctx = (body: unknown): MqsHttpContext => ({ tenant: 'acme', body });
  const topic = routes.get('POST /v1/projects/:project/topics/:topic')!({ project: 'proj', topic: 'orders' }, ctx({}));
  assert.deepEqual(topic.results, { project: 'proj', topic: 'orders', created: true });
  const sub = routes.get('POST /v1/projects/:project/subscriptions/:id')!(
    { project: 'proj', id: 'sub-1' },
    ctx({ topic: 'orders' }),
  );
  assert.equal((sub.results as Record<string, unknown>)['id'], 'sub-1');
  const createdByBody = routes.get('POST /v1/projects/:project/subscriptions')!(
    { project: 'proj' },
    ctx({ id: 'sub-2', topic: 'orders' }),
  );
  assert.equal((createdByBody.results as Record<string, unknown>)['id'], 'sub-2');
  const listed = routes.get('GET /v1/projects/:project/subscriptions')!({ project: 'proj' }, ctx(undefined));
  assert.equal((listed.results as { subscriptions: unknown[] }).subscriptions.length, 2);
  const fetched = routes.get('GET /v1/projects/:project/subscriptions/:id')!({ project: 'proj', id: 'sub-1' }, ctx(undefined));
  assert.equal((fetched.results as Record<string, unknown>)['id'], 'sub-1');
  const patched = routes.get('PATCH /v1/projects/:project/subscriptions/:id')!(
    { project: 'proj', id: 'sub-1' },
    ctx({ ackDeadlineSeconds: 15 }),
  );
  assert.equal((patched.results as Record<string, unknown>)['ackDeadlineSeconds'], 15);
  const snap = routes.get('POST /v1/projects/:project/snapshots/:name')!(
    { project: 'proj', name: 'snap-1' },
    ctx({ subscription: 'sub-1' }),
  );
  assert.equal((snap.results as Record<string, unknown>)['snapshotId'], 'snapshot-proj-snap-1');
  const removed = routes.get('DELETE /v1/projects/:project/subscriptions/:id')!(
    { project: 'proj', id: 'sub-2' },
    ctx(undefined),
  );
  assert.deepEqual(removed.results, { removed: true });
  const quotas = routes.get('GET /control/mqs/quotas')!({}, ctx(undefined));
  assert.deepEqual(quotas.results, { maxQueues: 100, maxSubscriptions: 1000 });
  const updatedPolicy = routes.get('PUT /control/mqs/quotas')!({}, ctx({ maxQueues: 7 }));
  assert.deepEqual(updatedPolicy.results, { maxQueues: 7, maxSubscriptions: 1000 });
  const policy = routes.get('GET /control/mqs/policies')!({}, ctx(undefined));
  assert.deepEqual(policy.results, { policy: null, algorithms: ['deny-overrides', 'permit-overrides', 'first-applicable', 'only-one-applicable'] });
  const declaredPolicy = routes.get('PUT /control/mqs/policies')!(
    {},
    ctx({ combining: 'deny-overrides', rules: [{ effect: 'deny', subjectMatch: 'u:ada' }] }),
  );
  assert.equal((declaredPolicy.results as Record<string, unknown>)['declared'], true);
  assert.equal(typeof (declaredPolicy.results as Record<string, unknown>)['policyId'], 'string');
  const principals = routes.get('GET /control/mqs/principals')!({}, ctx(undefined));
  assert.deepEqual(principals.results, { superAdmins: ['root', 'root@platform'], logMaterialized: true });
  const added = routes.get('POST /control/mqs/principals')!({}, ctx({ principal: 'u.ada', grant: true }));
  assert.deepEqual(added.results, { declared: true, superAdmins: ['root', 'root@platform', 'u.ada'] });
  const resources = routes.get('GET /control/mqs/resources')!({}, ctx(undefined));
  assert.equal((resources.results as { total: number }).total, 3);
  const registered = routes.get('POST /control/mqs/resources')!(
    {},
    ctx({ resourceId: 'mqs.queue:proj:extra', kind: 'mqs.queue', attributes: { queue: 'extra' } }),
  );
  assert.equal(registered.status, 201);
  assert.equal((registered.results as { declared: boolean }).declared, true);
  const bound = routes.get('POST /control/mqs/bindings')!(
    {},
    ctx({
      items: [{ roleId: 'u.ada', resourceId: 'mqs.queue:proj:extra', operationSet: ['mqs.queue:send'] }],
    }),
  );
  assert.equal(bound.status, 201);
  assert.deepEqual(bound.results, { code: 'OK', materialized: 1 });
  const removedResource = routes.get('DELETE /control/mqs/resources/:id')!({ id: 'mqs.queue:proj:extra' }, ctx(undefined));
  assert.deepEqual(removedResource.results, { removed: true });
  const bindings = routes.get('GET /control/mqs/bindings')!({}, ctx(undefined));
  assert.deepEqual(bindings.results, { bindings: [], total: 0 });
  const decisions = routes.get('GET /control/mqs/decisions')!({}, ctx(undefined));
  assert.equal((decisions.results as { chainValid: boolean }).chainValid, true);
  const validation = routes.get('POST /control/mqs/validate')!({}, ctx({ kind: 'mqs.queue', attributes: { queue: 'orders' } }));
  assert.deepEqual(validation.results, {
    codes: [],
    unknownUnit: null,
    rangeHole: null,
    missingUnits: false,
    allOrNothing: true,
  });
  const summary = routes.get('GET /control/mqs/summary')!({}, ctx(undefined));
  assert.equal((summary.results as { chainValid: boolean }).chainValid, true);
  assert.equal(added.applied, 11);
});
