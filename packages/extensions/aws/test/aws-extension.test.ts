import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_AWS_CHAIN,
  DEFAULT_AWS_CREDENTIALS,
  NovaError,
  awsCredentialDescriptor,
  connectorCapabilities,
  createAwsGateway,
  isAWSErrorCode,
  parseAwsCredentialsUpdate,
} from '../src/index.ts';
import type { AwsCredentialsConfig, AwsHttpContext, AwsGatewayHost, AwsHttpReply } from '../src/index.ts';

test('aws extension manifest and credential chain defaults', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest['name'], '@agentix-e/novadb-extension-aws');
  assert.deepEqual(Object.keys(manifest['dependencies'] as Record<string, string>).sort(), [
    '@aws-sdk/client-cloudwatch',
    '@aws-sdk/client-cloudwatch-logs',
    '@aws-sdk/client-dynamodb',
    '@aws-sdk/client-kinesis',
    '@aws-sdk/client-rds-data',
    '@aws-sdk/client-s3',
    '@aws-sdk/client-sns',
    '@aws-sdk/client-sqs',
    '@aws-sdk/credential-providers',
    '@opensearch-project/opensearch',
    '@smithy/node-http-handler',
  ]);
  assert.equal(manifest['bin'], undefined);
  assert.deepEqual(Object.keys(manifest['exports'] as Record<string, unknown>), ['.']);
  assert.equal(isAWSErrorCode('E_AWS_BAD_CREDENTIALS'), true);
  assert.equal(isAWSErrorCode('E_UNKNOWN'), false);
  assert.deepEqual([...DEFAULT_AWS_CHAIN], ['env', 'ini', 'instance-metadata']);
  assert.equal(DEFAULT_AWS_CREDENTIALS.provider, 'default');
  assert.equal(DEFAULT_AWS_CREDENTIALS.expireAfterMs, 900000);
});

test('aws credential updates validate providers, expiry and refuse embedded secrets', () => {
  const defaults = parseAwsCredentialsUpdate({});
  assert.deepEqual(defaults, { provider: 'default', expireAfterMs: 900000 });
  const configured = parseAwsCredentialsUpdate({ provider: 'env', expireAfterMs: 60000 });
  assert.equal(configured.provider, 'env');
  assert.equal(configured.expireAfterMs, 60000);
  assert.deepEqual(awsCredentialDescriptor(defaults), {
    chain: [...DEFAULT_AWS_CHAIN],
    provider: 'default',
    source: 'default-chain',
    expireAfterMs: 900000,
    secretsInConfig: false,
  });
  const descriptor = awsCredentialDescriptor(configured);
  assert.equal(descriptor.source, 'configured');
  assert.equal(descriptor.secretsInConfig, false);

  assert.throws(() => parseAwsCredentialsUpdate(null), NovaError);
  assert.throws(() => parseAwsCredentialsUpdate([]), NovaError);
  assert.throws(
    () => parseAwsCredentialsUpdate({ accessKeyId: 'secret' }),
    NovaError,
  );
  assert.throws(() => parseAwsCredentialsUpdate({ provider: 5 }), NovaError);
  assert.throws(() => parseAwsCredentialsUpdate({ provider: 'nope' }), NovaError);
  assert.throws(() => parseAwsCredentialsUpdate({ expireAfterMs: '60000' }), NovaError);
  assert.throws(() => parseAwsCredentialsUpdate({ expireAfterMs: 1.5 }), NovaError);
  assert.throws(() => parseAwsCredentialsUpdate({ expireAfterMs: 500 }), NovaError);
  assert.throws(() => parseAwsCredentialsUpdate({ expireAfterMs: 90000000 }), NovaError);
});

test('aws connector capabilities follow the official direction matrix', () => {
  assert.deepEqual([...connectorCapabilities('sns')], ['batch-write']);
  assert.deepEqual([...connectorCapabilities('kinesis')], [
    'stream', 'batch-read', 'batch-write',
  ]);
  assert.deepEqual([...connectorCapabilities('dynamodb')], [
    'batch-read', 'batch-write', 'cdc',
  ]);
  assert.deepEqual([...connectorCapabilities('opensearch')], [
    'batch-read', 'batch-write', 'cdc',
  ]);
  assert.deepEqual([...connectorCapabilities('sqs')], ['batch-read', 'batch-write']);
  assert.deepEqual([...connectorCapabilities('s3')], ['batch-read', 'batch-write']);
});

test('aws error catalogue and gateway credential endpoints', async () => {
  const problem = new NovaError('E_AWS_BAD_CREDENTIALS').toProblem();
  assert.equal(problem.status, 422);
  assert.equal(problem.code, 'E_AWS_BAD_CREDENTIALS');
  assert.equal(problem.retryable, false);
  const detailed = new NovaError('E_CAPABILITY_UNSUPPORTED', 'write only', { kind: 'sns' }).toProblem();
  assert.equal(detailed.detail, 'write only');
  assert.deepEqual(detailed.context, { kind: 'sns' });
  const fallback = new NovaError('E_UNDECLARED');
  assert.equal(fallback.status, 500);
  assert.equal(fallback.retryable, true);

  const gateway = createAwsGateway();
  assert.equal(gateway.capability, 'aws');
  assert.equal(gateway.connectors.length, 9);
  const routes = new Map<string, (ctx: AwsHttpContext) => AwsHttpReply | Promise<AwsHttpReply>>();
  const host: AwsGatewayHost = {
    lsn: () => 9,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  assert.deepEqual([...routes.keys()], [
    'GET /admin/aws/credentials',
    'POST /admin/aws/credentials',
    'GET /admin/connectors',
    'POST /admin/connectors',
    'PUT /admin/connectors/:id',
    'DELETE /admin/connectors/:id',
    'GET /admin/connectors/audit',
    'GET /admin/connectors/audit/verify',
    'POST /connectors/:id/pull',
    'POST /connectors/:id/push',
    'GET /aws/push-approvals',
    'GET /aws/push-approvals/audit',
    'GET /aws/push-approvals/audit/verify',
    'POST /aws/push-approvals/:approvalId/approve',
    'POST /aws/push-approvals/:approvalId/reject',
    'GET /connectors/:id/health',
  ]);
  await (async () => {
    const ctx = (body: unknown): AwsHttpContext => ({
      tenant: 'acme',
      body,
      params: {},
      principal: 'root@platform',
      url: new URL('http://127.0.0.1/'),
    });
    const initial = await routes.get('GET /admin/aws/credentials')!(ctx(undefined));
    assert.equal(initial.applied, 9);
    assert.deepEqual(initial.results, awsCredentialDescriptor(DEFAULT_AWS_CREDENTIALS));
    const updated = await routes.get('POST /admin/aws/credentials')!(ctx({ provider: 'env', expireAfterMs: 30000 }));
    const updatedDescriptor = updated.results as Record<string, unknown>;
    assert.equal(updatedDescriptor['provider'], 'env');
    assert.equal(updatedDescriptor['expireAfterMs'], 30000);
    const after = await routes.get('GET /admin/aws/credentials')!(ctx(undefined));
    assert.equal((after.results as Record<string, unknown>)['source'], 'configured');
  })();
});
