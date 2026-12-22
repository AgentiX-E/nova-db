import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SQS_PERMISSION_ACTIONS,
  SQS_POLICY_CONDITION_OPERATORS,
  evaluateQueuePolicy,
  parseQueuePolicy,
  type MqsQueuePolicyCondition,
  type MqsQueuePolicyDocument,
  type MqsQueuePolicyStatement,
} from '../src/policy.ts';

const QUEUE_ARN = 'arn:aws:sqs:novadb:acme:orders';
const PRINCIPAL = 'arn:aws:iam::123456789012:user/alice';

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

function statement(overrides: Partial<MqsQueuePolicyStatement>): MqsQueuePolicyStatement {
  return {
    sid: 's1',
    effect: 'Allow',
    principals: ['*'],
    notPrincipal: false,
    actions: ['SQS:SendMessage'],
    notAction: false,
    resources: [QUEUE_ARN],
    conditions: [],
    ...overrides,
  };
}

function condition(operator: string, key: string, values: readonly string[]): MqsQueuePolicyCondition {
  return { operator, setOperator: null, ifExists: false, entries: [{ key, values }] };
}

function modifiedCondition(
  operator: string,
  setOperator: 'ForAnyValue' | 'ForAllValues' | null,
  ifExists: boolean,
  key: string,
  values: readonly string[],
): MqsQueuePolicyCondition {
  return { operator, setOperator, ifExists, entries: [{ key, values }] };
}

function evaluate(
  statements: readonly MqsQueuePolicyStatement[],
  context?: Readonly<Record<string, string | boolean | readonly string[]>>,
): { effect: 'allow' | 'deny' | 'none'; sid: string | null } {
  return evaluateQueuePolicy(statements, {
    principal: PRINCIPAL,
    action: 'SendMessage',
    resourceArn: QUEUE_ARN,
    ...(context === undefined ? {} : { context }),
  });
}

function matching(
  operator: string,
  key: string,
  values: readonly string[],
  context: Readonly<Record<string, string | boolean | readonly string[]>> | undefined,
): 'allow' | 'none' {
  const verdict = evaluate([statement({ conditions: [condition(operator, key, values)] })], context);
  return verdict.effect === 'allow' ? 'allow' : 'none';
}

test('queue policy parser accepts valid documents and defaults optional fields', () => {
  const doc = parse(
    JSON.stringify({
      Statement: {
        Effect: 'Allow',
        Principal: '*',
        Action: 'SQS:SendMessage',
        Resource: QUEUE_ARN,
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
      notPrincipal: false,
      actions: ['SQS:SendMessage'],
      notAction: false,
      resources: [QUEUE_ARN],
      conditions: [],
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
          Resource: QUEUE_ARN,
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
        Resource: QUEUE_ARN,
      },
    }),
  );
  assert.deepEqual(wildcard.statements[0]?.principals, ['*']);
});

test('queue policy parser accepts NotPrincipal, NotAction and all condition operators', () => {
  const allOperators = [...SQS_POLICY_CONDITION_OPERATORS].sort();
  const conditionBody: Record<string, Record<string, unknown>> = {};
  for (const operator of allOperators) {
    if (operator === 'Bool') conditionBody[operator] = { 'aws:SecureTransport': true };
    else if (operator === 'Null') conditionBody[operator] = { 'aws:SourceArn': 'false' };
    else if (operator.startsWith('Numeric')) conditionBody[operator] = { 'aws:EpochTime': 1700000000 };
    else if (operator.startsWith('Date')) conditionBody[operator] = { 'aws:CurrentTime': '2026-12-22T12:00:00Z' };
    else if (operator.startsWith('Arn')) conditionBody[operator] = { 'aws:SourceArn': 'arn:aws:sqs:*:*:*' };
    else conditionBody[operator] = { 'aws:PrincipalAccount': ['123456789012', 123456789012, true] };
  }
  const doc = parse(
    JSON.stringify({
      Statement: {
        Sid: 'conditional',
        Effect: 'Allow',
        NotPrincipal: { AWS: ['arn:aws:iam::210987654321:root'] },
        NotAction: ['SQS:DeleteQueue'],
        Resource: QUEUE_ARN,
        Condition: conditionBody,
      },
    }),
  );
  const parsed = doc.statements[0]!;
  assert.equal(parsed.notPrincipal, true);
  assert.equal(parsed.notAction, true);
  assert.deepEqual(parsed.principals, ['arn:aws:iam::210987654321:root']);
  assert.deepEqual(parsed.actions, ['SQS:DeleteQueue']);
  assert.equal(parsed.conditions.length, SQS_POLICY_CONDITION_OPERATORS.size);
  const byOperator = new Map(parsed.conditions.map((entry) => [entry.operator, entry]));
  assert.deepEqual(byOperator.get('Bool')?.entries, [{ key: 'aws:SecureTransport', values: ['true'] }]);
  assert.deepEqual(byOperator.get('Null')?.entries, [{ key: 'aws:SourceArn', values: ['false'] }]);
  assert.deepEqual(byOperator.get('StringEquals')?.entries, [
    { key: 'aws:PrincipalAccount', values: ['123456789012', '123456789012', 'true'] },
  ]);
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
    Resource: QUEUE_ARN,
  };
  reject(JSON.stringify({ Statement: { ...base, Condition: { BadOperator: { k: 'v' } } } }), 'not supported');
  reject(JSON.stringify({ Statement: { ...base, Extra: 1 } }), 'Statement field Extra is not supported');
  reject(JSON.stringify({ Statement: { ...base, Sid: 'bad sid' } }), 'Sid');
  reject(JSON.stringify({ Statement: { ...base, Sid: '' } }), 'Sid');
  reject(JSON.stringify({ Statement: { ...base, Effect: 'Maybe' } }), 'Effect');
  reject(JSON.stringify({ Statement: { ...base, Effect: undefined } }), 'Effect');
  reject(JSON.stringify({ Statement: { ...base, Principal: undefined } }), 'Principal');
  reject(JSON.stringify({ Statement: { ...base, NotPrincipal: '*' } }), 'only one of Principal or NotPrincipal');
  reject(JSON.stringify({ Statement: { ...base, Principal: '*', NotPrincipal: { AWS: '*' } } }), 'only one of Principal');
  reject(JSON.stringify({ Statement: { ...base, Principal: 'everyone' } }), 'must be *');
  reject(JSON.stringify({ Statement: { ...base, Principal: 7 } }), 'Principal');
  reject(JSON.stringify({ Statement: { ...base, Principal: { Service: 's3.amazonaws.com' } } }), 'AWS key');
  reject(JSON.stringify({ Statement: { ...base, Principal: { AWS: [] } } }), 'Principal AWS');
  reject(JSON.stringify({ Statement: { ...base, Principal: { AWS: [1] } } }), 'Principal AWS');
  reject(JSON.stringify({ Statement: { ...base, Principal: { AWS: 'not-a-principal' } } }), 'not a supported');
  const withoutPrincipal = {
    Effect: 'Allow',
    Action: 'SQS:SendMessage',
    Resource: QUEUE_ARN,
  };
  reject(
    JSON.stringify({ Statement: { ...withoutPrincipal, NotPrincipal: { AWS: 'not-a-principal' } } }),
    'NotPrincipal entry',
  );
  reject(JSON.stringify({ Statement: { ...base, Action: undefined } }), 'Action is required');
  reject(JSON.stringify({ Statement: { ...base, NotAction: 'SQS:SendMessage' } }), 'only one of Action or NotAction');
  reject(JSON.stringify({ Statement: { ...base, Action: 'SQS:SendMessage', NotAction: ['SQS:DeleteQueue'] } }), 'only one of Action');
  reject(JSON.stringify({ Statement: { ...base, Action: '' } }), 'Action must not be empty');
  reject(JSON.stringify({ Statement: { ...base, Action: 1 } }), 'Action must be');
  reject(JSON.stringify({ Statement: { ...base, Action: [1] } }), 'Action entries');
  reject(JSON.stringify({ Statement: { ...base, Action: 'SendMessage' } }), 'SQS action');
  const withoutAction = {
    Effect: 'Allow',
    Principal: '*',
    Resource: QUEUE_ARN,
  };
  reject(
    JSON.stringify({ Statement: { ...withoutAction, NotAction: 'SQS:Explode' } }),
    'supported SQS action',
  );
  reject(JSON.stringify({ Statement: { ...base, Action: 'SQS:123' } }), 'SQS action');
  reject(JSON.stringify({ Statement: { ...base, Resource: undefined } }), 'Resource is required');
  reject(JSON.stringify({ Statement: { ...base, Resource: [] } }), 'Resource');
  reject(JSON.stringify({ Statement: { ...base, Resource: [''] } }), 'non-empty strings');
  reject(JSON.stringify({ Statement: { ...base, Resource: 'arn:aws:s3:::bucket' } }), 'queue ARN');
});

test('queue policy parser rejects malformed Condition blocks and values', () => {
  const withCondition = (conditionValue: unknown): string =>
    JSON.stringify({
      Statement: {
        Effect: 'Allow',
        Principal: '*',
        Action: 'SQS:SendMessage',
        Resource: QUEUE_ARN,
        Condition: conditionValue,
      },
    });
  reject(withCondition('bad'), 'Condition must be an object');
  reject(withCondition({}), 'must contain at least one operator');
  reject(withCondition({ StringEquals: 'bad' }), 'StringEquals must be an object');
  reject(withCondition({ StringEquals: {} }), 'must contain at least one key');
  reject(withCondition({ StringEquals: { '!bad': 'v' } }), 'Condition key !bad is invalid');
  reject(
    JSON.stringify({
      Statement: {
        Effect: 'Allow',
        Principal: '*',
        Action: 'SQS:SendMessage',
        Resource: QUEUE_ARN,
        Condition: { Null: { k: ['true', 'false'] } },
      },
    }),
    'must contain exactly one value',
  );
  reject(withCondition({ StringEquals: { k: [] } }), 'values must not be empty');
  reject(withCondition({ StringEquals: { k: [{}] } }), 'must be a string, number or boolean');
  reject(withCondition({ Bool: { k: 'yes' } }), 'must be true or false');
  reject(withCondition({ Null: { k: 'maybe' } }), 'must be true or false');
  reject(withCondition({ NumericEquals: { k: 'many' } }), 'must be numeric');
  reject(withCondition({ NumericEquals: { k: '9'.repeat(400) } }), 'must be numeric');
  reject(withCondition({ DateEquals: { k: 'yesterday' } }), 'must be a date');
  reject(withCondition({ DateEquals: { k: '2026-13-01T00:00:00Z' } }), 'must be a date');
  reject(withCondition({ DateEquals: { k: '9'.repeat(400) } }), 'must be a date');
  reject(withCondition({ ArnEquals: { k: 'not-an-arn' } }), 'must be an ARN');
  reject(withCondition({ ArnLike: { k: 'not-an-arn' } }), 'must be an ARN pattern');
});

test('queue policy evaluation resolves principal, action and resource matches with deny precedence', () => {
  const input = { principal: PRINCIPAL, action: 'SendMessage', resourceArn: QUEUE_ARN };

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
      [statement({ principals: ['arn:aws:iam::210987654321:root'] }), statement({ principals: ['210987654321'] })],
      { ...input, principal: '210987654321' },
    ),
    { effect: 'allow', sid: 's1' },
  );
  assert.deepEqual(
    evaluateQueuePolicy(
      [statement({ sid: 'allow-first' }), statement({ sid: 'deny-second', effect: 'Deny' })],
      input,
    ),
    { effect: 'deny', sid: 'deny-second' },
  );
  assert.deepEqual(
    evaluateQueuePolicy(
      [statement({ sid: 'deny-first', effect: 'Deny' }), statement({ sid: 'allow-second' })],
      input,
    ),
    { effect: 'deny', sid: 'deny-first' },
  );
  assert.deepEqual(
    evaluateQueuePolicy([statement({ effect: 'Deny', actions: ['SQS:ReceiveMessage'] })], input),
    { effect: 'none', sid: null },
  );
});

test('queue policy evaluation supports NotPrincipal and NotAction negation', () => {
  assert.equal(evaluate([statement({ notPrincipal: true, principals: ['*'] })]).effect, 'none');
  assert.equal(evaluate([statement({ notPrincipal: true, principals: ['arn:aws:iam::210987654321:root'] })]).effect, 'allow');
  assert.equal(evaluate([statement({ notPrincipal: true, principals: [PRINCIPAL] })]).effect, 'none');
  assert.equal(evaluate([statement({ notAction: true, actions: ['*'] })]).effect, 'none');
  assert.equal(evaluate([statement({ notAction: true, actions: ['SQS:DeleteQueue'] })]).effect, 'allow');
  assert.equal(evaluate([statement({ notAction: true, actions: ['SQS:SendMessage'] })]).effect, 'none');
});

test('queue policy string, ARN and Bool conditions match per IAM semantics', () => {
  const eq = condition('StringEquals', 'k', ['Prod']);
  const stmt = statement({ conditions: [eq] });
  assert.equal(evaluate([stmt], { k: 'Prod' }).effect, 'allow');
  assert.equal(evaluate([stmt], { k: 'prod' }).effect, 'none');
  assert.equal(evaluate([stmt], {}).effect, 'none');
  assert.equal(evaluate([stmt]).effect, 'none');

  assert.equal(matching('StringNotEquals', 'k', ['Prod'], { k: 'prod' }), 'allow');
  assert.equal(matching('StringNotEquals', 'k', ['Prod'], { k: 'Prod' }), 'none');
  assert.equal(matching('StringNotEquals', 'k', ['Prod'], {}), 'allow');
  assert.equal(matching('StringEqualsIgnoreCase', 'k', ['prod'], { k: 'PROD' }), 'allow');
  assert.equal(matching('StringEqualsIgnoreCase', 'k', ['prod'], { k: 'other' }), 'none');
  assert.equal(matching('StringNotEqualsIgnoreCase', 'k', ['prod'], { k: 'other' }), 'allow');
  assert.equal(matching('StringNotEqualsIgnoreCase', 'k', ['prod'], { k: 'PROD' }), 'none');
  assert.equal(matching('StringLike', 'k', ['prod-*'], { k: 'prod-eu' }), 'allow');
  assert.equal(matching('StringLike', 'k', ['prod-?'], { k: 'prod-eu' }), 'none');
  assert.equal(matching('StringLike', 'k', ['prod-**.[a-z]+'], { k: 'prod-x.[a-z]+' }), 'allow');
  assert.equal(matching('StringLike', 'k', ['a.b'], { k: 'axb' }), 'none');
  assert.equal(matching('StringLike', 'k', ['a*b*c'], { k: 'axxbxc' }), 'allow');
  assert.equal(matching('StringLike', 'k', ['*'], { k: '' }), 'allow');
  assert.equal(matching('StringLike', 'k', ['a*b'], { k: 'ac' }), 'none');
  assert.equal(matching('StringNotLike', 'k', ['prod-*'], { k: 'dev-eu' }), 'allow');
  assert.equal(matching('StringNotLike', 'k', ['prod-*'], { k: 'prod-eu' }), 'none');
  assert.equal(matching('StringEquals', 'k', ['a', 'b'], { k: 'b' }), 'allow');
  assert.equal(matching('StringNotEquals', 'k', ['a', 'b'], { k: 'c' }), 'allow');
  assert.equal(matching('StringNotEquals', 'k', ['a', 'b'], { k: 'b' }), 'none');
  assert.equal(matching('StringEquals', 'k', ['a'], { k: ['x', 'a'] }), 'allow');
  assert.equal(matching('StringEquals', 'k', ['a'], { k: [] }), 'none');

  assert.equal(matching('Bool', 'flag', ['true'], { flag: true }), 'allow');
  assert.equal(matching('Bool', 'flag', ['false'], { flag: false }), 'allow');
  assert.equal(matching('Bool', 'flag', ['true'], { flag: 'TRUE' }), 'allow');
  assert.equal(matching('Bool', 'flag', ['true'], { flag: 'false' }), 'none');
  assert.equal(matching('Bool', 'flag', ['true'], {}), 'none');

  assert.equal(matching('ArnEquals', 'arn', [QUEUE_ARN], { arn: QUEUE_ARN }), 'allow');
  assert.equal(matching('ArnNotEquals', 'arn', [QUEUE_ARN], { arn: 'arn:aws:sqs:novadb:acme:other' }), 'allow');
  assert.equal(matching('ArnNotEquals', 'arn', [QUEUE_ARN], { arn: QUEUE_ARN }), 'none');
  assert.equal(matching('ArnLike', 'arn', ['arn:aws:sqs:novadb:acme:*'], { arn: QUEUE_ARN }), 'allow');
  assert.equal(matching('ArnLike', 'arn', ['arn:aws:sqs:other:*'], { arn: QUEUE_ARN }), 'none');
  assert.equal(matching('ArnNotLike', 'arn', ['arn:aws:sqs:other:*'], { arn: QUEUE_ARN }), 'allow');
  assert.equal(matching('ArnNotLike', 'arn', ['arn:aws:sqs:novadb:acme:*'], { arn: QUEUE_ARN }), 'none');
});

test('queue policy numeric and date conditions support every comparison operator', () => {
  const numeric: ReadonlyArray<readonly [string, string, string, string]> = [
    ['NumericEquals', '10', '10', '11'],
    ['NumericNotEquals', '10', '11', '10'],
    ['NumericLessThan', '10', '9', '10'],
    ['NumericLessThanEquals', '10', '10', '11'],
    ['NumericGreaterThan', '10', '11', '10'],
    ['NumericGreaterThanEquals', '10', '10', '9'],
  ];
  for (const [operator, expected, allowActual, denyActual] of numeric) {
    assert.equal(matching(operator, 'n', [expected], { n: allowActual }), 'allow', operator);
    assert.equal(matching(operator, 'n', [expected], { n: denyActual }), 'none', operator);
  }
  assert.equal(matching('NumericEquals', 'n', ['10'], { n: '10.5' }), 'none');
  assert.equal(matching('NumericNotEquals', 'n', ['10'], { n: 'abc' }), 'none');
  assert.equal(matching('NumericEquals', 'n', ['10'], { n: 'abc' }), 'none');
  assert.equal(matching('NumericEquals', 'n', ['10'], {}), 'none');
  assert.equal(matching('NumericNotEquals', 'n', ['10'], {}), 'allow');
  assert.equal(matching('NumericEquals', 'n', ['10'], { n: ['20', '10'] }), 'allow');
  assert.equal(matching('NumericNotEquals', 'n', ['10'], { n: ['20', '10'] }), 'none');
  assert.equal(matching('NumericNotEquals', 'n', ['10'], { n: ['20', 'abc'] }), 'none');

  const dates: ReadonlyArray<readonly [string, string, string, string]> = [
    ['DateEquals', '2026-12-22T12:00:00Z', '2026-12-22T12:00:00.000Z', '2026-12-22T13:00:00Z'],
    ['DateNotEquals', '2026-12-22T12:00:00Z', '2026-12-22T13:00:00Z', '2026-12-22T12:00:00Z'],
    ['DateLessThan', '2026-12-22T12:00:00Z', '2026-12-22T11:00:00Z', '2026-12-22T12:00:00Z'],
    ['DateLessThanEquals', '2026-12-22T12:00:00Z', '2026-12-22T12:00:00Z', '2026-12-22T13:00:00Z'],
    ['DateGreaterThan', '2026-12-22T12:00:00Z', '2026-12-22T13:00:00Z', '2026-12-22T12:00:00Z'],
    ['DateGreaterThanEquals', '2026-12-22T12:00:00Z', '2026-12-22T12:00:00Z', '2026-12-22T11:00:00Z'],
  ];
  for (const [operator, expected, allowActual, denyActual] of dates) {
    assert.equal(matching(operator, 'd', [expected], { d: allowActual }), 'allow', operator);
    assert.equal(matching(operator, 'd', [expected], { d: denyActual }), 'none', operator);
  }
  assert.equal(matching('DateEquals', 'd', ['1700000000'], { d: '1700000000' }), 'allow');
  assert.equal(matching('DateEquals', 'd', ['1700000000'], { d: 'not-a-date' }), 'none');
  assert.equal(matching('DateNotEquals', 'd', ['1700000000'], { d: 'not-a-date' }), 'none');
  assert.equal(matching('DateEquals', 'd', ['1700000000'], {}), 'none');
  assert.equal(matching('DateNotEquals', 'd', ['1700000000'], {}), 'allow');
});

test('queue policy Null, multi-key and multi-operator conditions combine with AND', () => {
  assert.equal(matching('Null', 'k', ['true'], {}), 'allow');
  assert.equal(matching('Null', 'k', ['true'], { k: '' }), 'none');
  assert.equal(matching('Null', 'k', ['false'], { k: true }), 'allow');
  assert.equal(matching('Null', 'k', ['false'], {}), 'none');

  const twoKeys: MqsQueuePolicyCondition = {
    operator: 'StringEquals',
    setOperator: null,
    ifExists: false,
    entries: [
      { key: 'a', values: ['1'] },
      { key: 'b', values: ['2'] },
    ],
  };
  assert.equal(evaluate([statement({ conditions: [twoKeys] })], { a: '1', b: '2' }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [twoKeys] })], { a: '1', b: '3' }).effect, 'none');

  const twoOperators = [
    condition('StringEquals', 'a', ['1']),
    condition('NumericGreaterThan', 'n', ['5']),
  ];
  assert.equal(evaluate([statement({ conditions: twoOperators })], { a: '1', n: '6' }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: twoOperators })], { a: '1', n: '4' }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: twoOperators })], { a: '2', n: '6' }).effect, 'none');
  assert.equal(
    evaluate([statement({ effect: 'Deny', conditions: [condition('StringEquals', 'a', ['1'])] })], { a: '1' }).effect,
    'deny',
  );
});

test('queue policy parser accepts ForAnyValue, ForAllValues and IfExists modifiers', () => {
  const doc = parse(
    JSON.stringify({
      Statement: {
        Effect: 'Allow',
        Principal: '*',
        Action: 'SQS:SendMessage',
        Resource: QUEUE_ARN,
        Condition: {
          'ForAnyValue:StringEquals': { 'aws:TagKeys': ['a', 'b'] },
          'ForAllValues:StringLikeIfExists': { 'aws:TagKeys': 'p-*' },
          'NumericLessThanIfExists': { 'aws:EpochTime': 10 },
        },
      },
    }),
  );
  const conditions = doc.statements[0]!.conditions;
  assert.equal(conditions.length, 3);
  const any = conditions.find((entry) => entry.setOperator === 'ForAnyValue')!;
  assert.equal(any.operator, 'StringEquals');
  assert.equal(any.ifExists, false);
  assert.deepEqual(any.entries, [{ key: 'aws:TagKeys', values: ['a', 'b'] }]);
  const all = conditions.find((entry) => entry.setOperator === 'ForAllValues')!;
  assert.equal(all.operator, 'StringLike');
  assert.equal(all.ifExists, true);
  assert.deepEqual(all.entries, [{ key: 'aws:TagKeys', values: ['p-*'] }]);
  const numeric = conditions.find((entry) => entry.operator === 'NumericLessThan')!;
  assert.equal(numeric.setOperator, null);
  assert.equal(numeric.ifExists, true);
  assert.deepEqual(numeric.entries, [{ key: 'aws:EpochTime', values: ['10'] }]);
});

test('queue policy parser rejects malformed and unsupported condition modifiers', () => {
  const withCondition = (conditionValue: unknown): string =>
    JSON.stringify({
      Statement: {
        Effect: 'Allow',
        Principal: '*',
        Action: 'SQS:SendMessage',
        Resource: QUEUE_ARN,
        Condition: conditionValue,
      },
    });
  reject(withCondition({ 'ForAnyValue:Null': { k: 'true' } }), 'not supported');
  reject(withCondition({ 'ForAllValues:Null': { k: 'true' } }), 'not supported');
  reject(withCondition({ NullIfExists: { k: 'true' } }), 'not supported');
  reject(withCondition({ 'ForAllValues:Bogus': { k: 'v' } }), 'not supported');
  reject(withCondition({ 'ForAllValues:StringEqualsIfExistsIfExists': { k: 'v' } }), 'not supported');
  reject(withCondition({ 'foranyvalue:StringEquals': { k: 'v' } }), 'not supported');
  reject(withCondition({ 'ForAllValues:ForAnyValue:StringEquals': { k: 'v' } }), 'not supported');
  reject(withCondition({ 'StringEqualsifexists': { k: 'v' } }), 'not supported');
});

test('queue policy set modifiers quantify context values and IfExists skips absent keys', () => {
  const anyMatch = modifiedCondition('StringEquals', 'ForAnyValue', false, 'k', ['a', 'b']);
  assert.equal(evaluate([statement({ conditions: [anyMatch] })], { k: ['x', 'a'] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [anyMatch] })], { k: ['a', 'b'] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [anyMatch] })], { k: ['x', 'y', 'z'] }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [anyMatch] })], { k: 'b' }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [anyMatch] })], { k: [] }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [anyMatch] })], {}).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [anyMatch] })]).effect, 'none');

  const allMatch = modifiedCondition('StringEquals', 'ForAllValues', false, 'k', ['a', 'b']);
  assert.equal(evaluate([statement({ conditions: [allMatch] })], { k: ['a', 'b'] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [allMatch] })], { k: ['a', 'x'] }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [allMatch] })], { k: 'b' }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [allMatch] })], { k: 'x' }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [allMatch] })], { k: [] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [allMatch] })], {}).effect, 'allow');

  const anyNegated = modifiedCondition('NumericNotEquals', 'ForAnyValue', false, 'n', ['10']);
  assert.equal(evaluate([statement({ conditions: [anyNegated] })], { n: ['11', '10'] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [anyNegated] })], { n: ['10', '10'] }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [anyNegated] })], { n: ['abc', '11'] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [anyNegated] })], {}).effect, 'none');

  const allNegated = modifiedCondition('NumericNotEquals', 'ForAllValues', false, 'n', ['10']);
  assert.equal(evaluate([statement({ conditions: [allNegated] })], { n: ['11', '12'] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [allNegated] })], { n: ['11', '10'] }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [allNegated] })], { n: ['11', 'abc'] }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [allNegated] })], {}).effect, 'allow');

  const ifExists = modifiedCondition('StringEquals', null, true, 'k', ['a']);
  assert.equal(evaluate([statement({ conditions: [ifExists] })], {}).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [ifExists] })], { k: 'a' }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [ifExists] })], { k: 'b' }).effect, 'none');
  const negatedIfExists = modifiedCondition('StringNotEquals', null, true, 'k', ['a']);
  assert.equal(evaluate([statement({ conditions: [negatedIfExists] })], {}).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [negatedIfExists] })], { k: 'a' }).effect, 'none');
  assert.equal(evaluate([statement({ conditions: [negatedIfExists] })], { k: 'b' }).effect, 'allow');
  const anyIfExists = modifiedCondition('StringEquals', 'ForAnyValue', true, 'k', ['a']);
  assert.equal(evaluate([statement({ conditions: [anyIfExists] })], {}).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [anyIfExists] })], { k: 'b' }).effect, 'none');
  const allIfExists = modifiedCondition('StringEquals', 'ForAllValues', true, 'k', ['a']);
  assert.equal(evaluate([statement({ conditions: [allIfExists] })], {}).effect, 'allow');
  assert.equal(evaluate([statement({ conditions: [allIfExists] })], { k: ['a', 'x'] }).effect, 'none');
});

test('queue policy modifiers combine across operators and keys with AND', () => {
  const conditions = [
    modifiedCondition('StringEquals', 'ForAnyValue', false, 'a', ['1', '2']),
    modifiedCondition('StringEquals', 'ForAllValues', true, 'b', ['x']),
  ];
  assert.equal(evaluate([statement({ conditions })], { a: ['3', '2'], b: ['x', 'x'] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions })], { a: ['3', '2'] }).effect, 'allow');
  assert.equal(evaluate([statement({ conditions })], { a: ['3'], b: ['x'] }).effect, 'none');
  assert.equal(evaluate([statement({ conditions })], { a: ['2'], b: ['x', 'y'] }).effect, 'none');
});
