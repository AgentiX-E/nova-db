import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { MQS_VOCABULARY, createMqsAuthzPrimitives } from '../src/mqs-authz.ts';

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  headers: Headers;
  text: string;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  principal?: string,
  extraHeaders: Record<string, string> = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (principal !== undefined) headers['x-nova-principal'] = principal;
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, headers: response.headers, text };
}

interface Server {
  base: string;
  close(): Promise<void>;
}

async function start(dir: string): Promise<Server> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return { base: `http://${host}:${port}`, close: () => server.close() };
}

test('mqs authz primitives bind the installed db-stack vocabulary to MQS types', () => {
  assert.equal(MQS_VOCABULARY.operations.length, 18);
  assert.ok(MQS_VOCABULARY.operations.includes('mqs.queue:send'));
  assert.ok(MQS_VOCABULARY.operations.includes('mqs.subscription:receive'));
  const primitives = createMqsAuthzPrimitives();
  assert.deepEqual([...primitives.operations], [...MQS_VOCABULARY.operations]);
  primitives.validateResourceAttributes('mqs.queue', { queue: 'orders' });
  assert.throws(
    () => primitives.validateResourceAttributes('mqs.nope', {}),
    (error: { code?: string }) => error.code === 'E_RESOURCE_TYPE_UNKNOWN',
  );
  primitives.validateBinding({ type: 'mqs.queue', effect: 'allow' });
  primitives.validateBinding({
    type: 'mqs.subscription',
    effect: 'deny',
    condition: { eq: ['resource.topic', 'orders'] },
    mask: [{ property: 'queue', unless: { eq: ['context.purpose', 'audit'] } }],
  });
  assert.throws(
    () => primitives.validateBinding({ type: 'mqs.nope', effect: 'allow' }),
    (error: { code?: string }) => error.code === 'E_RESOURCE_TYPE_UNKNOWN',
  );
  primitives.registerResource({
    resourceId: 'mqs.queue:unit:orders',
    operations: ['mqs.queue:send', 'mqs.queue:describe'],
    source: 'extension',
    integrity: 'sha256:unit-orders',
  });
  assert.throws(
    () =>
      primitives.registerResource({
        resourceId: 'Bad Id',
        operations: ['mqs.queue:send'],
        source: 'extension',
        integrity: 'sha256:unit-bad',
      }),
    (error: { message?: string }) => error.message?.includes('E_INVALID_RESOURCE_ID') === true,
  );
  assert.deepEqual(
    primitives.judgeOperationSet(['mqs.queue:create', 'mqs.queue:describe', 'mqs.queue:send'], ['mqs.queue:create', 'mqs.queue:send'], {
      contiguous: true,
    }),
    { code: 'E_RANGE_HOLE', units: ['mqs.queue:describe'] },
  );
  assert.deepEqual(
    primitives.judgeOperationSet(['mqs.queue:send'], ['mqs.queue:fly'], { contiguous: false }),
    { code: 'E_UNKNOWN_UNIT', units: ['mqs.queue:fly'] },
  );
  assert.deepEqual(
    primitives.assignOperationSets([
      {
        roleId: 'producer',
        resourceId: 'mqs.queue:unit:orders',
        operationSet: ['mqs.queue:send'],
        registered: ['mqs.queue:send', 'mqs.queue:describe'],
      },
    ]),
    { code: 'OK', materialized: 1 },
  );
  assert.deepEqual(
    primitives.assignOperationSets([
      {
        roleId: 'producer',
        resourceId: 'mqs.queue:unit:orders',
        operationSet: ['mqs.queue:send'],
        registered: ['mqs.queue:send', 'mqs.queue:describe'],
        grantorOperations: ['mqs.queue:send', 'mqs.queue:describe'],
      },
    ]),
    { code: 'OK', materialized: 1 },
  );
  const escalation = primitives.assignOperationSets([
    {
      roleId: 'producer',
      resourceId: 'mqs.queue:unit:orders',
      operationSet: ['mqs.queue:send'],
      registered: ['mqs.queue:send', 'mqs.queue:describe'],
      grantorOperations: ['mqs.queue:describe'],
    },
  ]);
  assert.equal(escalation.code, 'E_ESCALATION_REFUSED');
  assert.equal(escalation.materialized, 0);
  assert.deepEqual(escalation.units, ['mqs.queue:send']);

  const base = {
    principal: 'producer',
    operation: 'mqs.queue:send',
    resourceType: 'mqs.queue',
    resourceId: 'mqs.queue:unit:orders',
    resourceAttributes: { classification: 'internal', region: 'eu', queue: 'orders' },
  };
  assert.deepEqual(primitives.checkAccess({ ...base, roleOperations: [], bindings: [] }), {
    allowed: false,
    code: 'E_NOT_GRANTED',
    masked: [],
  });
  assert.deepEqual(
    primitives.checkAccess({
      ...base,
      roleOperations: ['mqs.queue:send'],
      bindings: [{ type: 'mqs.queue', effect: 'allow' }],
    }),
    { allowed: true, masked: [] },
  );
  assert.deepEqual(
    primitives.checkAccess({
      ...base,
      roleOperations: ['mqs.queue:send'],
      bindings: [{ type: 'mqs.queue', effect: 'deny' }],
    }),
    { allowed: false, code: 'E_EXPLICIT_DENY', masked: [] },
  );
  assert.deepEqual(
    primitives.checkAccess({
      ...base,
      roleOperations: ['mqs.queue:send'],
      bindings: [{ type: 'mqs.queue', effect: 'allow', condition: { eq: ['context.purpose', 'audit'] } }],
    }),
    { allowed: false, code: 'E_CONDITION_UNMET', masked: [] },
  );
  assert.deepEqual(
    primitives.checkAccess({
      ...base,
      roleOperations: ['mqs.queue:send'],
      bindings: [
        {
          type: 'mqs.queue',
          effect: 'allow',
          mask: [{ property: 'queue', unless: { eq: ['context.purpose', 'audit'] } }],
        },
      ],
    }),
    { allowed: true, masked: ['queue'] },
  );
  assert.equal(primitives.canonicalize({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.match(primitives.digest('x'), /^[0-9a-f]{64}$/);
});

test('governance HTTP routes and data-plane authorization share one persistent document', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-gov-http-'));
  let first = await start(dir);
  try {
    const declared = await call(first.base, 'POST', '/control/mqs/resources', {
      resourceId: 'mqs.queue:proj:orders',
      kind: 'mqs.queue',
      attributes: { queue: 'orders' },
    });
    assert.equal(declared.status, 201);
    const duplicate = await call(first.base, 'POST', '/control/mqs/resources', {
      resourceId: 'mqs.queue:proj:orders',
      kind: 'mqs.queue',
      attributes: { queue: 'orders' },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json?.['code'], 'E_ALREADY_REGISTERED');

    const topic = await call(first.base, 'POST', '/v1/projects/proj/topics/orders', {});
    assert.equal(topic.status, 200);
    const subscription = await call(first.base, 'POST', '/v1/projects/proj/subscriptions/sub-1', {
      topic: 'orders',
    });
    assert.equal(subscription.status, 200);

    const deniedTopic = await call(first.base, 'POST', '/v1/projects/proj/topics/orders', {}, 'producer');
    assert.equal(deniedTopic.status, 403);
    assert.equal(deniedTopic.json?.['code'], 'E_ACCESS_DENIED');
    const hiddenSubscriptions = await call(first.base, 'GET', '/v1/projects/proj/subscriptions', undefined, 'producer');
    assert.equal(hiddenSubscriptions.status, 200);
    assert.deepEqual(hiddenSubscriptions.json?.['results'], { subscriptions: [] });
    const deniedSubscription = await call(
      first.base,
      'GET',
      '/v1/projects/proj/subscriptions/sub-1',
      undefined,
      'producer',
    );
    assert.equal(deniedSubscription.status, 403);
    assert.equal(deniedSubscription.json?.['code'], 'E_ACCESS_DENIED');

    const sqsCreate = await call(
      first.base,
      'POST',
      '/',
      { QueueName: 'orders' },
      undefined,
      { 'x-amz-target': 'AmazonSQS.CreateQueue' },
    );
    assert.equal(sqsCreate.status, 200);
    const deniedSend = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', MessageBody: 'hello' },
      'producer',
      { 'x-amz-target': 'AmazonSQS.SendMessage' },
    );
    assert.equal(deniedSend.status, 403);
    assert.equal(deniedSend.json?.['__type'], 'com.amazonaws.sqs#AccessDenied');
    assert.equal(deniedSend.headers.get('x-amzn-query-error'), 'AccessDenied;Sender');

    const deniedNovaHeader = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', MessageBody: 'blocked' },
      undefined,
      { 'x-novadb-principal': 'producer', 'x-amz-target': 'AmazonSQS.SendMessage' },
    );
    assert.equal(deniedNovaHeader.status, 403);
    assert.equal(deniedNovaHeader.json?.['__type'], 'com.amazonaws.sqs#AccessDenied');

    const deniedGovernance = await call(first.base, 'GET', '/control/mqs/summary', undefined, 'producer');
    assert.equal(deniedGovernance.status, 403);
    assert.equal(deniedGovernance.json?.['code'], 'E_SUPERADMIN_REQUIRED');
    const deniedPolicyWrite = await call(first.base, 'PUT', '/control/mqs/policies', { rules: [] }, 'producer');
    assert.equal(deniedPolicyWrite.status, 403);
    assert.equal(deniedPolicyWrite.json?.['code'], 'E_SUPERADMIN_REQUIRED');

    const bound = await call(first.base, 'POST', '/control/mqs/bindings', {
      items: [
        { roleId: 'producer', resourceId: 'mqs.queue:default:orders', operationSet: ['mqs.queue:send'] },
      ],
    });
    assert.equal(bound.status, 201);
    assert.deepEqual(bound.json?.['results'], { code: 'OK', materialized: 1 });
    const sent = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', MessageBody: 'hello' },
      'producer',
      { 'x-amz-target': 'AmazonSQS.SendMessage' },
    );
    assert.equal(sent.status, 200);
    assert.equal(typeof sent.json?.['MessageId'], 'string');
    const deniedReceive = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', MaxNumberOfMessages: 1 },
      'producer',
      { 'x-amz-target': 'AmazonSQS.ReceiveMessage' },
    );
    assert.equal(deniedReceive.status, 403);
    assert.equal(deniedReceive.json?.['__type'], 'com.amazonaws.sqs#AccessDenied');

    const receiveBinding = await call(first.base, 'POST', '/control/mqs/bindings', {
      items: [
        {
          roleId: 'producer',
          resourceId: 'mqs.subscription:default:orders:default',
          operationSet: ['mqs.subscription:receive', 'mqs.subscription:ack'],
        },
      ],
    });
    assert.equal(receiveBinding.status, 201);
    const received = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', MaxNumberOfMessages: 1 },
      'producer',
      { 'x-amz-target': 'AmazonSQS.ReceiveMessage' },
    );
    assert.equal(received.status, 200);
    const messages = received.json?.['Messages'] as { ReceiptHandle: string; Body: string }[];
    assert.equal(messages[0]!.Body, 'hello');
    const deleted = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', ReceiptHandle: messages[0]!.ReceiptHandle },
      'producer',
      { 'x-amz-target': 'AmazonSQS.DeleteMessage' },
    );
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json, {});

    const policyDeny = await call(first.base, 'PUT', '/control/mqs/policies', {
      combining: 'deny-overrides',
      rules: [
        {
          id: 'deny-producer-send',
          effect: 'deny',
          subjectMatch: 'producer',
          actionMatch: 'mqs.queue:send',
          resourceMatch: 'mqs.queue:default:orders',
          operation: 'mqs.queue:send',
          resourceType: 'mqs.queue',
        },
      ],
    });
    assert.equal(policyDeny.status, 200);
    assert.equal((policyDeny.json?.['results'] as Record<string, unknown>)['declared'], true);
    const policyDenied = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', MessageBody: 'blocked' },
      'producer',
      { 'x-amz-target': 'AmazonSQS.SendMessage' },
    );
    assert.equal(policyDenied.status, 403);
    assert.ok(String(policyDenied.json?.['message']).includes('E_POLICY_DENY'));
    const policyRelaxed = await call(first.base, 'PUT', '/control/mqs/policies', { rules: [] });
    assert.equal(policyRelaxed.status, 200);
    const sentAgain = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', MessageBody: 'released' },
      'producer',
      { 'x-amz-target': 'AmazonSQS.SendMessage' },
    );
    assert.equal(sentAgain.status, 200);

    const promoted = await call(first.base, 'POST', '/control/mqs/principals', {
      principal: 'producer',
      grant: true,
    });
    assert.equal(promoted.status, 200);
    assert.equal(
      (promoted.json?.['results'] as { superAdmins: string[] }).superAdmins.includes('producer'),
      true,
    );
    const promotedSummary = await call(first.base, 'GET', '/control/mqs/summary', undefined, 'producer');
    assert.equal(promotedSummary.status, 200);
    const demoted = await call(first.base, 'POST', '/control/mqs/principals', {
      principal: 'producer',
      grant: false,
    });
    assert.equal(demoted.status, 200);
    const demotedSummary = await call(first.base, 'GET', '/control/mqs/summary', undefined, 'producer');
    assert.equal(demotedSummary.status, 403);

    const validation = await call(first.base, 'POST', '/control/mqs/validate', {
      kind: 'mqs.queue',
      attributes: { queue: 'orders' },
      operations: ['mqs.queue:send', 'mqs.queue:fly'],
    });
    assert.equal(validation.status, 200);
    assert.deepEqual(validation.json?.['results'], {
      codes: ['E_UNKNOWN_UNIT'],
      unknownUnit: ['mqs.queue:fly'],
      rangeHole: null,
      missingUnits: false,
      allOrNothing: true,
    });

    const summary = await call(first.base, 'GET', '/control/mqs/summary');
    const summaryResult = summary.json?.['results'] as Record<string, unknown>;
    assert.equal(summaryResult['chainValid'], true);
    assert.equal(Number(summaryResult['chainLength']) > 0, true);
    assert.equal(Number(summaryResult['resources']) >= 5, true);
    assert.equal(Number(summaryResult['bindings']) >= 2, true);
    const decisions = await call(first.base, 'GET', '/control/mqs/decisions?replay=1');
    const decisionResult = decisions.json?.['results'] as Record<string, unknown>;
    assert.equal(decisionResult['chainValid'], true);
    assert.equal(decisionResult['replayValid'], true);
    assert.equal(Array.isArray(decisionResult['entries']), true);
    assert.equal(
      (decisionResult['entries'] as unknown[]).length,
      Math.min(20, Number(summaryResult['chainLength'])),
    );
    const forwardFirst = await call(first.base, 'GET', '/control/mqs/decisions?limit=2&after=0');
    assert.equal(forwardFirst.status, 200);
    const forwardResult = forwardFirst.json?.['results'] as {
      entries: { seq: number }[];
      page: Record<string, unknown>;
    };
    assert.deepEqual(forwardResult.entries.map((entry) => entry.seq), [1, 2]);
    assert.deepEqual(forwardResult.page, {
      limit: 2,
      before: null,
      after: 0,
      hasMore: true,
      nextBefore: null,
      nextAfter: 2,
    });
    const forwardNext = await call(first.base, 'GET', '/control/mqs/decisions?limit=2&after=2');
    const forwardNextResult = forwardNext.json?.['results'] as {
      entries: { seq: number }[];
      page: Record<string, unknown>;
    };
    assert.deepEqual(forwardNextResult.entries.map((entry) => entry.seq), [3, 4]);
    assert.equal(forwardNextResult.page['after'], 2);
    assert.equal(forwardNextResult.page['nextAfter'], 4);
    const badForward = await call(first.base, 'GET', '/control/mqs/decisions?after=-1');
    assert.equal(badForward.status, 422);
    assert.equal(badForward.json?.['code'], 'E_MQS_BAD_REQUEST');
    const listedResources = await call(first.base, 'GET', '/control/mqs/resources');
    assert.equal(
      (listedResources.json?.['results'] as { total: number }).total >= 5,
      true,
    );
    const listedBindings = await call(first.base, 'GET', '/control/mqs/bindings');
    assert.equal((listedBindings.json?.['results'] as { total: number }).total, 2);

    await first.close();
    first = await start(dir);
    const restoredSummary = await call(first.base, 'GET', '/control/mqs/summary');
    const restored = restoredSummary.json?.['results'] as Record<string, unknown>;
    assert.equal(restored['chainValid'], true);
    assert.equal(restored['resources'], summaryResult['resources']);
    assert.equal(restored['bindings'], 2);
    const restoredDecision = await call(first.base, 'GET', '/control/mqs/decisions?replay=1');
    assert.equal((restoredDecision.json?.['results'] as Record<string, unknown>)['replayValid'], true);
    const sentAfterRestart = await call(
      first.base,
      'POST',
      '/',
      { QueueUrl: 'orders', MessageBody: 'after-restart' },
      'producer',
      { 'x-amz-target': 'AmazonSQS.SendMessage' },
    );
    assert.equal(sentAfterRestart.status, 200);
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queue policy upload authorizes cross-account IAM principals and denies override bindings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-policy-http-'));
  const server = await start(dir);
  const sqs = (action: string, body: unknown, principal?: string, extra: Record<string, string> = {}) =>
    call(server.base, 'POST', '/', body, principal, {
      'x-amz-target': `AmazonSQS.${action}`,
      ...extra,
    });
  const partner = 'arn:aws:iam::123456789012:user/partner';
  try {
    assert.equal((await sqs('CreateQueue', { QueueName: 'orders' })).status, 200);
    const bound = await call(server.base, 'POST', '/control/mqs/bindings', {
      items: [
        { roleId: 'producer', resourceId: 'mqs.queue:default:orders', operationSet: ['mqs.queue:send'] },
      ],
    });
    assert.equal(bound.status, 201);
    assert.equal(
      (await sqs('SendMessage', { QueueUrl: 'orders', MessageBody: 'bound' }, 'producer')).status,
      200,
    );

    const denyPolicy = JSON.stringify({
      Version: '2012-10-17',
      Statement: {
        Sid: 'deny-send',
        Effect: 'Deny',
        Principal: '*',
        Action: 'SQS:SendMessage',
        Resource: 'arn:aws:sqs:novadb:default:orders',
      },
    });
    const setDeny = await sqs('SetQueueAttributes', {
      QueueUrl: 'orders',
      Attributes: { Policy: denyPolicy },
    });
    assert.equal(setDeny.status, 200);
    const denied = await sqs('SendMessage', { QueueUrl: 'orders', MessageBody: 'blocked' }, 'producer');
    assert.equal(denied.status, 403);
    assert.equal(denied.json?.['__type'], 'com.amazonaws.sqs#AccessDenied');

    const allowPolicy = JSON.stringify({
      Version: '2012-10-17',
      Id: 'partner',
      Statement: {
        Sid: 'partner-io',
        Effect: 'Allow',
        Principal: { AWS: 'arn:aws:iam::123456789012:root' },
        Action: ['SQS:SendMessage', 'SQS:ReceiveMessage', 'SQS:GetQueueAttributes'],
        Resource: ['arn:aws:sqs:novadb:default:orders', 'arn:aws:sqs:novadb:*'],
      },
    });
    assert.equal(
      (
        await sqs('SetQueueAttributes', {
          QueueUrl: 'orders',
          Attributes: { Policy: allowPolicy },
        })
      ).status,
      200,
    );
    const sent = await sqs('SendMessage', { QueueUrl: 'orders', MessageBody: 'partner' }, partner);
    assert.equal(sent.status, 200);
    assert.equal(typeof sent.json?.['MessageId'], 'string');
    const attrs = await sqs('GetQueueAttributes', { QueueUrl: 'orders', AttributeNames: ['Policy'] }, partner);
    assert.equal(attrs.status, 200);
    assert.equal((attrs.json?.['Attributes'] as Record<string, string>)['Policy'], allowPolicy);
    const received = await sqs(
      'ReceiveMessage',
      { QueueUrl: 'orders', MaxNumberOfMessages: 1 },
      partner,
    );
    assert.equal(received.status, 200);
    const messages = received.json?.['Messages'] as { Body: string }[];
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.Body, 'bound');
    const receivedNext = await sqs(
      'ReceiveMessage',
      { QueueUrl: 'orders', MaxNumberOfMessages: 1 },
      partner,
    );
    assert.equal(receivedNext.status, 200);
    assert.equal((receivedNext.json?.['Messages'] as { Body: string }[])[0]?.Body, 'partner');
    const partnerDelete = await sqs(
      'DeleteMessage',
      { QueueUrl: 'orders', ReceiptHandle: '' },
      partner,
    );
    assert.equal(partnerDelete.status, 403);

    const decisions = await call(server.base, 'GET', '/control/mqs/decisions?limit=100');
    assert.equal(decisions.status, 200);
    const entries = (decisions.json?.['results'] as { entries: { code: string; operation: string; allowed: boolean }[] })
      .entries;
    assert.equal(
      entries.some((entry) => entry.code === 'E_RESOURCE_POLICY_DENY' && !entry.allowed),
      true,
    );
    assert.equal(
      entries.some((entry) => entry.code === 'RESOURCE_POLICY_ALLOW' && entry.allowed),
      true,
    );
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queue policy conditions evaluate principal, time and tag context over real HTTP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-mqs-policy-condition-http-'));
  const server = await start(dir);
  const sqs = (action: string, body: unknown, principal?: string, extraHeaders: Record<string, string> = {}) =>
    call(server.base, 'POST', '/', body, principal, {
      'x-amz-target': `AmazonSQS.${action}`,
      ...extraHeaders,
    });
  const partner = 'arn:aws:iam::123456789012:user/partner';
  const other = 'arn:aws:iam::210987654321:user/other';
  try {
    assert.equal(
      (
        await sqs('CreateQueue', {
          QueueName: 'conditioned',
          Tags: { env: 'prod' },
        })
      ).status,
      200,
    );
    const policy = JSON.stringify({
      Version: '2012-10-17',
      Statement: {
        Sid: 'conditioned-partner',
        Effect: 'Allow',
        Principal: { AWS: ['123456789012', '210987654321'] },
        Action: 'SQS:SendMessage',
        Resource: 'arn:aws:sqs:novadb:default:conditioned',
        Condition: {
          StringEquals: {
            'aws:PrincipalAccount': '123456789012',
            'aws:ResourceTag/env': 'prod',
            'aws:SourceIp': '127.0.0.1',
          },
          Bool: { 'aws:SecureTransport': false },
          'ForAnyValue:StringLike': { 'aws:UserAgent': 'node*' },
          NumericGreaterThan: { 'aws:EpochTime': '0' },
          'StringEqualsIfExists': { 'aws:SourceArn': 'arn:aws:sqs:novadb:default:conditioned' },
          Null: { 'aws:SourceArn': 'true' },
        },
      },
    });
    assert.equal(
      (
        await sqs('SetQueueAttributes', {
          QueueUrl: 'conditioned',
          Attributes: { Policy: policy },
        })
      ).status,
      200,
    );
    assert.equal(
      (await sqs('SendMessage', { QueueUrl: 'conditioned', MessageBody: 'allowed' }, partner)).status,
      200,
    );
    assert.equal(
      (
        await sqs(
          'SendMessage',
          { QueueUrl: 'conditioned', MessageBody: 'wrong-agent' },
          partner,
          { 'user-agent': 'other-agent/1.0' },
        )
      ).status,
      403,
    );
    assert.equal(
      (await sqs('SendMessage', { QueueUrl: 'conditioned', MessageBody: 'wrong-account' }, other)).status,
      403,
    );
    assert.equal(
      (
        await sqs('TagQueue', {
          QueueUrl: 'conditioned',
          Tags: { env: 'dev' },
        })
      ).status,
      200,
    );
    assert.equal(
      (await sqs('SendMessage', { QueueUrl: 'conditioned', MessageBody: 'wrong-tag' }, partner)).status,
      403,
    );
    const invalid = await sqs('SetQueueAttributes', {
      QueueUrl: 'conditioned',
      Attributes: {
        Policy: JSON.stringify({
          Statement: {
            Effect: 'Allow',
            Principal: '*',
            Action: 'SQS:SendMessage',
            Resource: 'arn:aws:sqs:novadb:default:conditioned',
            Condition: { UnknownOperator: { k: 'v' } },
          },
        }),
      },
    });
    assert.equal(invalid.status, 400);
    assert.ok(String(invalid.json?.['message']).includes('not supported'));
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
