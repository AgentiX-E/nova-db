import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SQS_PERMISSION_ACTIONS,
  evaluateQueuePolicy,
  parseQueuePolicy,
  type MqsQueuePolicyDocument,
  type MqsQueuePolicyStatement,
} from '../src/policy.ts';

function parse(raw: string): MqsQueuePolicyDocument {
  const parsed = parseQueuePolicy(raw);
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.message);
  if (!parsed.ok) throw new Error('unreachable');
  return parsed.document;
}

function reject(raw: string, fragment: string): void {
  const parsed = parseQueuePolicy(raw);
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.equal(parsed.message.includes(fragment), true, `${parsed.message} lacks ${fragment}`);
}

test('queue policy parser accepts valid documents and defaults optional fields', () => {
  const doc = parse(
    JSON.stringify({
      Statement: {
        Effect: 'Allow',
        Principal: '*',
        Action: 'SQS:SendMessage',
        Resource: 'arn:aws:sqs:novadb:acme:orders',
      },
    }),
  );
  assert.equal(doc.version, '2012-10-17');
  assert.equal(doc.id, null);
  assert.deepEqual(doc.statements, [
    {
      sid: null,
      effect: 'Allow',
      principals: ['*'],
      actions: ['SQS:SendMessage'],
      resources: ['arn:aws:sqs:novadb:acme:orders'],
    },
  ]);

  const versioned = parse(
    JSON.stringify({
      Version: '2008-10-17',
      Id: 'partner-policy',
      Statement: [
        {
          Sid: 'partner-send',
          Effect: 'Allow',
          Principal: {
            AWS: [
              '123456789012',
              'arn:aws:iam::123456789012:root',
              'arn:aws:iam::123456789012:user/alice',
              'arn:aws:iam::123456789012:role/team/reader',
            ],
          },
          Action: ['SQS:*', 'sqs:sendmessage', '*'],
          Resource: ['*', 'arn:aws:sqs:novadb:acme:*'],
        },
        {
          Sid: 'partner-deny',
          Effect: 'Deny',
          Principal: { AWS: 'arn:aws:iam::123456789012:root' },
          Action: '*',
          Resource: 'arn:aws:sqs:novadb:acme:orders',
        },
      ],
    }),
  );
  assert.equal(versioned.version, '2008-10-17');
  assert.equal(versioned.id, 'partner-policy');
  assert.equal(versioned.statements.length, 2);
  assert.deepEqual(versioned.statements[0]?.principals, [
    '123456789012',
    'arn:aws:iam::123456789012:root',
    'arn:aws:iam::123456789012:user/alice',
    'arn:aws:iam::123456789012:role/team/reader',
  ]);
  assert.equal(versioned.statements[1]?.effect, 'Deny');
  assert.equal(SQS_PERMISSION_ACTIONS.has('SendMessage'), true);
  const wildcard = parse(
    JSON.stringify({
      Statement: {
        Effect: 'Allow',
        Principal: { AWS: '*' },
        Action: 'SQS:SendMessage',
        Resource: 'arn:aws:sqs:novadb:acme:orders',
      },
    }),
  );
  assert.deepEqual(wildcard.statements[0]?.principals, ['*']);
});

test('queue policy parser rejects malformed and unsupported documents', () => {
  reject('{', 'JSON document');
  reject('[]', 'JSON object');
  reject(JSON.stringify({ Version: '2012-10-17', Statement: [] }), 'Statement');
  reject(JSON.stringify({ Version: '2012-10-17', Statement: {} }), 'Effect');
  reject(JSON.stringify({ Statement: [], Extra: 1 }), 'Extra');
  reject(JSON.stringify({ Version: 2012, Statement: {} }), 'Version');
  reject(JSON.stringify({ Version: '1999-01-01', Statement: {} }), 'Version');
  reject(JSON.stringify({ Id: '', Statement: {} }), 'Id');
  reject(JSON.stringify({ Id: 7, Statement: {} }), 'Id');
  reject(JSON.stringify({ Statement: { Effect: 'Allow', Principal: '*', Action: 'SQS:SendMessage' } }), 'Resource');
  reject(JSON.stringify({ Statement: [42] }), 'Statement 0 must be an object');
  reject(JSON.stringify({ Version: '2012-10-17' }), 'Statement must be an object or a non-empty array');
});

test('queue policy parser rejects unsupported statement fields and malformed members', () => {
  const base = {
    Effect: 'Allow',
    Principal: '*',
    Action: 'SQS:SendMessage',
    Resource: 'arn:aws:sqs:novadb:acme:orders',
  };
  reject(JSON.stringify({ Statement: { ...base, Condition: {} } }), 'Condition');
  reject(JSON.stringify({ Statement: { ...base, Sid: 'bad sid' } }), 'Sid');
  reject(JSON.stringify({ Statement: { ...base, Sid: '' } }), 'Sid');
  reject(JSON.stringify({ Statement: { ...base, Effect: 'Maybe' } }), 'Effect');
  reject(JSON.stringify({ Statement: { ...base, Effect: undefined } }), 'Effect');
  reject(JSON.stringify({ Statement: { ...base, Principal: undefined } }), 'Principal');
  reject(JSON.stringify({ Statement: { ...base, Principal: 'everyone' } }), 'must be *');
  reject(JSON.stringify({ Statement: { ...base, Principal: 7 } }), 'Principal');
  reject(JSON.stringify({ Statement: { ...base, Principal: { Service: 's3.amazonaws.com' } } }), 'AWS key');
  reject(JSON.stringify({ Statement: { ...base, Principal: { AWS: [] } } }), 'Principal AWS');
  reject(JSON.stringify({ Statement: { ...base, Principal: { AWS: [1] } } }), 'Principal AWS');
  reject(JSON.stringify({ Statement: { ...base, Principal: { AWS: 'not-a-principal' } } }), 'not a supported');
  reject(JSON.stringify({ Statement: { ...base, Action: undefined } }), 'Action is required');
  reject(JSON.stringify({ Statement: { ...base, Action: '' } }), 'Action must not be empty');
  reject(JSON.stringify({ Statement: { ...base, Action: 1 } }), 'Action must be');
  reject(JSON.stringify({ Statement: { ...base, Action: [1] } }), 'Action entries');
  reject(JSON.stringify({ Statement: { ...base, Action: 'SendMessage' } }), 'SQS action');
  reject(JSON.stringify({ Statement: { ...base, Action: 'SQS:Explode' } }), 'supported SQS action');
  reject(JSON.stringify({ Statement: { ...base, Action: 'SQS:123' } }), 'SQS action');
  reject(JSON.stringify({ Statement: { ...base, Resource: undefined } }), 'Resource is required');
  reject(JSON.stringify({ Statement: { ...base, Resource: [] } }), 'Resource');
  reject(JSON.stringify({ Statement: { ...base, Resource: [''] } }), 'non-empty strings');
  reject(JSON.stringify({ Statement: { ...base, Resource: 'arn:aws:s3:::bucket' } }), 'queue ARN');
});

test('queue policy evaluation resolves principal, action and resource matches with deny precedence', () => {
  const arn = 'arn:aws:sqs:novadb:acme:orders';
  const statement = (overrides: Partial<MqsQueuePolicyStatement>): MqsQueuePolicyStatement => ({
    sid: 's1',
    effect: 'Allow',
    principals: ['*'],
    actions: ['SQS:SendMessage'],
    resources: [arn],
    ...overrides,
  });
  const input = { principal: 'arn:aws:iam::123456789012:user/alice', action: 'SendMessage', resourceArn: arn };

  assert.deepEqual(evaluateQueuePolicy([], input), { effect: 'none', sid: null });
  assert.deepEqual(evaluateQueuePolicy([statement({ resources: ['arn:aws:sqs:novadb:other:*'] })], input), {
    effect: 'none',
    sid: null,
  });
  assert.deepEqual(evaluateQueuePolicy([statement({ actions: ['SQS:ReceiveMessage'] })], input), {
    effect: 'none',
    sid: null,
  });
  assert.deepEqual(evaluateQueuePolicy([statement({ resources: ['arn:aws:sqs:novadb:other:orders'] })], input), {
    effect: 'none',
    sid: null,
  });
  assert.deepEqual(evaluateQueuePolicy([statement({ principals: ['arn:aws:iam::210987654321:root'] })], input), {
    effect: 'none',
    sid: null,
  });
  assert.deepEqual(evaluateQueuePolicy([statement({ sid: null })], input), { effect: 'allow', sid: null });
  assert.deepEqual(
    evaluateQueuePolicy(
      [statement({ actions: ['sqs:*'] }), statement({ sid: 's2', principals: ['*'] })],
      input,
    ),
    { effect: 'allow', sid: 's1' },
  );
  assert.deepEqual(evaluateQueuePolicy([statement({ actions: ['*'], resources: ['*'] })], input), {
    effect: 'allow',
    sid: 's1',
  });
  assert.deepEqual(
    evaluateQueuePolicy([statement({ resources: ['arn:aws:sqs:novadb:acme:*'] })], input),
    { effect: 'allow', sid: 's1' },
  );
  assert.deepEqual(
    evaluateQueuePolicy([statement({ principals: ['123456789012'] })], input),
    { effect: 'allow', sid: 's1' },
  );
  assert.deepEqual(
    evaluateQueuePolicy([statement({ principals: ['arn:aws:iam::123456789012:root'] })], input),
    { effect: 'allow', sid: 's1' },
  );
  assert.deepEqual(
    evaluateQueuePolicy([statement({ principals: ['arn:aws:iam::123456789012:root'] })], {
      ...input,
      principal: '123456789012',
    }),
    { effect: 'allow', sid: 's1' },
  );
  assert.deepEqual(
    evaluateQueuePolicy([statement({ principals: ['arn:aws:iam::123456789012:user/alice'] })], input),
    { effect: 'allow', sid: 's1' },
  );
  assert.deepEqual(
    evaluateQueuePolicy([statement({ principals: ['123456789012'] })], { ...input, principal: 'alice@example.com' }),
    { effect: 'none', sid: null },
  );
  assert.deepEqual(
    evaluateQueuePolicy(
      [
        statement({ sid: 'allow-first' }),
        statement({ sid: 'deny-second', effect: 'Deny' }),
      ],
      input,
    ),
    { effect: 'deny', sid: 'deny-second' },
  );
  assert.deepEqual(
    evaluateQueuePolicy(
      [
        statement({ sid: 'deny-first', effect: 'Deny' }),
        statement({ sid: 'allow-second' }),
      ],
      input,
    ),
    { effect: 'deny', sid: 'deny-first' },
  );
  assert.deepEqual(
    evaluateQueuePolicy([statement({ effect: 'Deny', actions: ['SQS:ReceiveMessage'] })], input),
    { effect: 'none', sid: null },
  );
});
