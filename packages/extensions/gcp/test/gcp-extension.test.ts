import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_GCP_CHAIN,
  DEFAULT_GCP_CREDENTIALS,
  NovaError,
  gcpCredentialDescriptor,
  connectorCapabilities,
  createGcpGateway,
  isGCPErrorCode,
  parseGcpCredentialsUpdate,
  parseStoredGcpCredentials,
} from '../src/index.ts';
import type { GcpCredentialsConfig, GcpHttpContext, GcpGatewayHost, GcpHttpReply } from '../src/index.ts';

test('gcp extension manifest and credential chain defaults', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest['name'], '@agentix-e/novadb-extension-gcp');
  assert.deepEqual(manifest['dependencies'], {});
  assert.equal(manifest['bin'], undefined);
  assert.deepEqual(Object.keys(manifest['exports'] as Record<string, unknown>), ['.']);
  assert.equal(isGCPErrorCode('E_GCP_BAD_CREDENTIALS'), true);
  assert.equal(isGCPErrorCode('E_UNKNOWN'), false);
  assert.deepEqual([...DEFAULT_GCP_CHAIN], ['environment', 'service-account', 'metadata']);
  assert.equal(DEFAULT_GCP_CREDENTIALS.provider, 'default');
  assert.equal(DEFAULT_GCP_CREDENTIALS.expireAfterMs, 900000);
});

test('gcp credential updates validate providers, expiry and refuse embedded secrets', () => {
  const defaults = parseGcpCredentialsUpdate({});
  assert.deepEqual(defaults, { provider: 'default', expireAfterMs: 900000 });
  const configured = parseGcpCredentialsUpdate({ provider: 'environment', expireAfterMs: 60000 });
  assert.equal(configured.provider, 'environment');
  assert.equal(configured.expireAfterMs, 60000);
  assert.deepEqual(gcpCredentialDescriptor(defaults), {
    chain: [...DEFAULT_GCP_CHAIN],
    provider: 'default',
    source: 'default-chain',
    expireAfterMs: 900000,
    secretsInConfig: false,
  });
  const descriptor = gcpCredentialDescriptor(configured);
  assert.equal(descriptor.source, 'configured');
  assert.equal(descriptor.secretsInConfig, false);

  assert.throws(() => parseGcpCredentialsUpdate(null), NovaError);
  assert.throws(() => parseGcpCredentialsUpdate([]), NovaError);
  assert.throws(
    () => parseGcpCredentialsUpdate({ privateKey: 'secret' }),
    NovaError,
  );
  assert.throws(() => parseGcpCredentialsUpdate({ provider: 5 }), NovaError);
  assert.throws(() => parseGcpCredentialsUpdate({ provider: 'nope' }), NovaError);
  assert.throws(() => parseGcpCredentialsUpdate({ expireAfterMs: '60000' }), NovaError);
  assert.throws(() => parseGcpCredentialsUpdate({ expireAfterMs: 1.5 }), NovaError);
  assert.throws(() => parseGcpCredentialsUpdate({ expireAfterMs: 500 }), NovaError);
  assert.throws(() => parseGcpCredentialsUpdate({ expireAfterMs: 90000000 }), NovaError);
});

test('gcp connector capabilities follow the official direction matrix', () => {
  assert.deepEqual([...connectorCapabilities('pubsub')], [
    'stream',
    'batch-read', 'batch-write',
  ]);
  assert.deepEqual([...connectorCapabilities('bigquery')], [
    'batch-read', 'batch-write',
  ]);
  assert.deepEqual([...connectorCapabilities('gcs')], [
    'batch-read', 'batch-write',
  ]);
  assert.deepEqual([...connectorCapabilities('gcs')], [
    'batch-read', 'batch-write',
  ]);
});

test('gcp error catalogue and gateway credential endpoints', async () => {
  const problem = new NovaError('E_GCP_BAD_CREDENTIALS').toProblem();
  assert.equal(problem.status, 422);
  assert.equal(problem.code, 'E_GCP_BAD_CREDENTIALS');
  assert.equal(problem.retryable, false);
  const detailed = new NovaError('E_CAPABILITY_UNSUPPORTED', 'write only', { kind: 'sns' }).toProblem();
  assert.equal(detailed.detail, 'write only');
  assert.deepEqual(detailed.context, { kind: 'sns' });
  const fallback = new NovaError('E_UNDECLARED');
  assert.equal(fallback.status, 500);
  assert.equal(fallback.retryable, true);

  const gateway = createGcpGateway();
  assert.equal(gateway.capability, 'gcp');
  assert.equal(gateway.connectors.length, 3);
  const routes = new Map<
    string,
    (ctx: GcpHttpContext) => GcpHttpReply | Promise<GcpHttpReply>
  >();
  const host: GcpGatewayHost = {
    lsn: () => 9,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  assert.deepEqual([...routes.keys()], [
    'GET /admin/gcp/credentials',
    'POST /admin/gcp/credentials',
    'GET /admin/gcp/connectors',
    'POST /admin/gcp/connectors',
    'PUT /admin/gcp/connectors/:id',
    'DELETE /admin/gcp/connectors/:id',
    'POST /admin/gcp/connectors/resolve',
    'GET /admin/gcp/connectors/audit',
    'GET /admin/gcp/connectors/audit/verify',
    'POST /gcp/connectors/:id/pull',
    'POST /gcp/connectors/:id/push',
    'GET /gcp/connectors/:id/health',
    'GET /admin/gcp/connectors/health-history',
  ]);
  const ctx = (body: unknown): GcpHttpContext => ({
    tenant: 'acme',
    body,
    params: {},
    url: new URL('http://localhost/'),
  });
  const initial = await routes.get('GET /admin/gcp/credentials')!(ctx(undefined));
  assert.equal(initial.applied, 9);
  assert.deepEqual(initial.results, gcpCredentialDescriptor(DEFAULT_GCP_CREDENTIALS));
  const updated = await routes.get('POST /admin/gcp/credentials')!(
    ctx({ provider: 'environment', expireAfterMs: 30000 }),
  );
  const updatedDescriptor = updated.results as Record<string, unknown>;
  assert.equal(updatedDescriptor['provider'], 'environment');
  assert.equal(updatedDescriptor['expireAfterMs'], 30000);
  const after = await routes.get('GET /admin/gcp/credentials')!(ctx(undefined));
  assert.equal((after.results as Record<string, unknown>)['source'], 'configured');
});

test('gcp stored credentials restore accepts closed configs and rejects anything else', () => {
  assert.deepEqual(parseStoredGcpCredentials(undefined), DEFAULT_GCP_CREDENTIALS);
  assert.deepEqual(parseStoredGcpCredentials(null), DEFAULT_GCP_CREDENTIALS);
  assert.deepEqual(parseStoredGcpCredentials('config'), DEFAULT_GCP_CREDENTIALS);
  assert.deepEqual(parseStoredGcpCredentials([]), DEFAULT_GCP_CREDENTIALS);
  assert.deepEqual(
    parseStoredGcpCredentials({ provider: 'environment', expireAfterMs: 60000 }),
    { provider: 'environment', expireAfterMs: 60000 },
  );
  assert.deepEqual(parseStoredGcpCredentials({ provider: 'service-account' }), {
    provider: 'service-account',
    expireAfterMs: 900000,
  });
  assert.deepEqual(parseStoredGcpCredentials({}), DEFAULT_GCP_CREDENTIALS);
  assert.deepEqual(parseStoredGcpCredentials({ provider: 'nope' }), DEFAULT_GCP_CREDENTIALS);
  assert.deepEqual(
    parseStoredGcpCredentials({ provider: 'environment', expireAfterMs: 10 }),
    DEFAULT_GCP_CREDENTIALS,
  );
  assert.deepEqual(
    parseStoredGcpCredentials({ provider: 'environment', privateKey: 'secret' }),
    DEFAULT_GCP_CREDENTIALS,
  );
  assert.deepEqual(
    parseStoredGcpCredentials({ provider: 'environment', extra: true }),
    DEFAULT_GCP_CREDENTIALS,
  );
});
