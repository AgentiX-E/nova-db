import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

interface ProtocolServer {
  base: string;
  requests: Array<{ method: string; url: string; authorization: string; body: string }>;
  close(): Promise<void>;
}

async function startProtocolServer(): Promise<ProtocolServer> {
  const requests: ProtocolServer['requests'] = [];
  const md5 = (value: string): string => createHash('md5').update(value).digest('hex');
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = (req.url ?? '/').split('?')[0] ?? '/';
      const target = String(req.headers['x-amz-target'] ?? '');
      requests.push({
        method: req.method ?? '',
        url,
        authorization: String(req.headers['authorization'] ?? ''),
        body,
      });
      if (target.startsWith('AmazonSQS.')) {
        res.writeHead(200, { 'content-type': 'application/x-amz-json-1.0' });
        if (target.endsWith('ReceiveMessage')) {
          res.end(
            JSON.stringify({
              Messages: [{ MessageId: 'e2e-msg', Body: 'hello', MD5OfBody: md5('hello'), ReceiptHandle: 'rh' }],
            }),
          );
        } else {
          const parsed = JSON.parse(body) as { MessageBody?: string };
          res.end(JSON.stringify({ MD5OfMessageBody: md5(parsed.MessageBody ?? ''), MessageId: 'e2e-sent' }));
        }
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        res.writeHead(200, { etag: '"etag-put"' });
        res.end();
        return;
      }
      if (url.endsWith('/boom')) {
        res.writeHead(500, { 'content-type': 'application/xml' });
        res.end('<Error><Code>InternalError</Code><Message>boom</Message></Error>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain', etag: '"etag-e2e"' });
      res.end('e2e-body');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

async function startServer(config: Record<string, unknown>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-awsconn-'));
  const parsed = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...config,
  });
  const server = createNovaServer(parsed);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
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
  return { status: response.status, json, text };
}

test('aws configuration parses defaults, environment region and strict validation', () => {
  const saved = process.env['AWS_REGION'];
  try {
    delete process.env['AWS_REGION'];
    const defaults = parseUserConfig({ dataDir: '/tmp/novadb-aws-config' });
    assert.deepEqual(defaults.aws, {
      region: 'us-east-1',
      endpoint: null,
      requestTimeoutMs: 5000,
      pushApprovalTtlMs: 86_400_000,
      pushApprovalQuorum: 1,
      pushApprovers: [],
      pushApprovalGroups: [],
    });
    const explicit = parseUserConfig({
      dataDir: '/tmp/novadb-aws-config',
      aws: {
        region: 'eu-west-1',
        endpoint: 'http://127.0.0.1:4566',
        requestTimeoutMs: 1500,
        pushApprovalTtlMs: 60000,
        pushApprovalQuorum: 3,
        pushApprovers: ['alice@platform', 'bob@platform'],
        pushApprovalGroups: [
          { name: 'release-approvers', members: ['alice@platform', 'bob@platform'] },
          { name: 'security-reviewers', members: ['carol@platform'] },
        ],
      },
    });
    assert.deepEqual(explicit.aws, {
      region: 'eu-west-1',
      endpoint: 'http://127.0.0.1:4566',
      requestTimeoutMs: 1500,
      pushApprovalTtlMs: 60000,
      pushApprovalQuorum: 3,
      pushApprovers: ['alice@platform', 'bob@platform'],
      pushApprovalGroups: [
        { name: 'release-approvers', members: ['alice@platform', 'bob@platform'] },
        { name: 'security-reviewers', members: ['carol@platform'] },
      ],
    });
    process.env['AWS_REGION'] = 'ap-southeast-2';
    assert.equal(parseUserConfig({ dataDir: '/tmp/novadb-aws-config' }).aws.region, 'ap-southeast-2');
    process.env['AWS_REGION'] = 'not-a-region';
    assert.equal(parseUserConfig({ dataDir: '/tmp/novadb-aws-config' }).aws.region, 'us-east-1');

    const invalid: unknown[] = [
      { aws: { extra: true } },
      { aws: 5 },
      { aws: { region: 'US-EAST-1' } },
      { aws: { region: 'us-east' } },
      { aws: { region: 7 } },
      { aws: { endpoint: 'ftp://example.com' } },
      { aws: { endpoint: 'http://user:pass@example.com' } },
      { aws: { endpoint: 'http://example.com/?a=1' } },
      { aws: { endpoint: 'http://example.com/#frag' } },
      { aws: { endpoint: 'not a url' } },
      { aws: { endpoint: 5 } },
      { aws: { requestTimeoutMs: 99 } },
      { aws: { requestTimeoutMs: 60001 } },
      { aws: { requestTimeoutMs: 1.5 } },
      { aws: { requestTimeoutMs: '1000' } },
      { aws: { pushApprovalTtlMs: 999 } },
      { aws: { pushApprovalTtlMs: 2_592_000_001 } },
      { aws: { pushApprovalTtlMs: 1.5 } },
      { aws: { pushApprovalTtlMs: '1000' } },
      { aws: { pushApprovalQuorum: 0 } },
      { aws: { pushApprovalQuorum: 6 } },
      { aws: { pushApprovalQuorum: 1.5 } },
      { aws: { pushApprovalQuorum: '2' } },
      { aws: { pushApprovers: 'alice@platform' } },
      { aws: { pushApprovers: [7] } },
      { aws: { pushApprovers: [''] } },
      { aws: { pushApprovers: ['   '] } },
      { aws: { pushApprovers: ['a'.repeat(257)] } },
      { aws: { pushApprovers: ['alice@platform', 'alice@platform'] } },
      { aws: { pushApprovers: Array.from({ length: 65 }, (_, index) => `user-${index}`) } },
      { aws: { pushApprovalGroups: 'release-approvers' } },
      { aws: { pushApprovalGroups: {} } },
      { aws: { pushApprovalGroups: [7] } },
      { aws: { pushApprovalGroups: [{ name: 'Release', members: ['alice@platform'] }] } },
      { aws: { pushApprovalGroups: [{ name: 'release-approvers', members: [] }] } },
      { aws: { pushApprovalGroups: [{ name: 'release-approvers', members: [' '] }] } },
      { aws: { pushApprovalGroups: [{ name: 'release-approvers', members: [7] }] } },
      { aws: { pushApprovalGroups: [{ name: 'release-approvers', members: ['a'.repeat(257)] }] } },
      {
        aws: {
          pushApprovalGroups: [
            { name: 'release-approvers', members: ['alice@platform', 'alice@platform'] },
          ],
        },
      },
      { aws: { pushApprovalGroups: [{ name: 'release-approvers' }] } },
      { aws: { pushApprovalGroups: [{ members: ['alice@platform'] }] } },
      { aws: { pushApprovalGroups: [{ name: 'release-approvers', members: 'alice@platform' }] } },
      {
        aws: {
          pushApprovalGroups: [
            { name: 'release-approvers', members: ['alice@platform'], extra: true },
          ],
        },
      },
      {
        aws: {
          pushApprovalGroups: [
            {
              name: 'release-approvers',
              members: Array.from({ length: 65 }, (_, index) => `user-${index}`),
            },
          ],
        },
      },
      {
        aws: {
          pushApprovalGroups: [
            { name: 'release-approvers', members: ['alice@platform'] },
            { name: 'release-approvers', members: ['bob@platform'] },
          ],
        },
      },
      {
        aws: {
          pushApprovalGroups: Array.from({ length: 17 }, (_, index) => ({
            name: `group-${index}`,
            members: ['alice@platform'],
          })),
        },
      },
    ];
    for (const entry of invalid) {
      assert.throws(
        () => parseUserConfig({ dataDir: '/tmp/novadb-aws-config', ...(entry as Record<string, unknown>) }),
        ConfigError,
        `must reject ${JSON.stringify(entry)}`,
      );
    }
  } finally {
    if (saved === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = saved;
  }
});

test('aws connector plane serves admin, pull, push and health routes over real HTTP', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAE2E';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'e2e-secret';
  const protocol = await startProtocolServer();
  const app = await startServer({
    aws: { region: 'us-east-1', endpoint: protocol.base, requestTimeoutMs: 3000 },
  });
  try {
    const created = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-main',
      kind: 's3',
      location: 's3://connector-bucket',
    });
    assert.equal(created.status, 200);
    assert.deepEqual(created.json?.['results'], {
      connector: {
        id: 's3-main',
        kind: 's3',
        location: 's3://connector-bucket',
        credentialsRef: 'aws://default',
        priority: 100,
        approval: 'none',
        approvalQuorum: null,
        approvalApprovers: null,
        approvalGroups: null,
        approvalTtlMs: null,
      },
    });
    const duplicate = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-main',
      kind: 's3',
      location: 's3://connector-bucket',
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json?.['code'], 'E_AWS_CONNECTOR_CONFLICT');
    const malformed = await call(app.base, 'POST', '/admin/connectors', {
      id: 'bad',
      kind: 'oracle',
      location: 'oracle://db',
    });
    assert.equal(malformed.status, 422);
    assert.equal(malformed.json?.['code'], 'E_AWS_BAD_CONNECTORS');
    const sqs = await call(app.base, 'POST', '/admin/connectors', {
      id: 'sqs-main',
      kind: 'sqs',
      location: `${protocol.base}/123456789012/orders`,
    });
    assert.equal(sqs.status, 200);
    const sns = await call(app.base, 'POST', '/admin/connectors', {
      id: 'sns-main',
      kind: 'sns',
      location: 'arn:aws:sns:us-east-1:123456789012:orders',
    });
    assert.equal(sns.status, 200);

    const listed = await call(app.base, 'GET', '/admin/connectors');
    const connectors = (listed.json?.['results'] as { connectors: Array<Record<string, unknown>> }).connectors;
    assert.deepEqual(
      connectors.map((entry) => entry['id']),
      ['s3-main', 'sns-main', 'sqs-main'],
    );
    assert.deepEqual(connectors[0]?.['capabilities'], ['batch-read', 'batch-write']);
    assert.deepEqual(connectors[1]?.['capabilities'], ['batch-write']);

    const pushed = await call(app.base, 'POST', '/connectors/s3-main/push', {
      items: [{ key: 'kv/e2e', body: 'hello' }],
    });
    assert.equal(pushed.status, 200);
    assert.deepEqual(pushed.json?.['results'], { applied: 1, degraded: false });
    const putRequest = protocol.requests.find(
      (request) => request.method === 'PUT' && request.url.startsWith('/connector-bucket/kv/e2e'),
    );
    assert.ok(putRequest);
    assert.equal(putRequest.authorization.startsWith('AWS4-HMAC-SHA256'), true);
    assert.match(putRequest.body, /hello/);

    const pulled = await call(app.base, 'POST', '/connectors/s3-main/pull', { query: { key: 'kv/e2e' } });
    assert.equal(pulled.status, 200);
    assert.deepEqual(pulled.json?.['results'], {
      rows: [{ key: 'kv/e2e', body: 'e2e-body', contentType: 'text/plain', etag: '"etag-e2e"' }],
      nextCursor: null,
      degraded: false,
    });
    const health = await call(app.base, 'GET', '/connectors/s3-main/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.json?.['results'], { ok: true, message: null });

    const sqsPull = await call(app.base, 'POST', '/connectors/sqs-main/pull', {});
    assert.equal(sqsPull.status, 200);
    assert.deepEqual(sqsPull.json?.['results'], {
      rows: [{ messageId: 'e2e-msg', body: 'hello', receiptHandle: 'rh' }],
      nextCursor: null,
      degraded: false,
    });

    const refused = await call(app.base, 'POST', '/connectors/sns-main/pull', {});
    assert.equal(refused.status, 403);
    assert.equal(refused.json?.['code'], 'E_CAPABILITY_UNSUPPORTED');
    const missing = await call(app.base, 'POST', '/connectors/ghost/pull', {});
    assert.equal(missing.status, 404);
    assert.equal(missing.json?.['code'], 'E_AWS_CONNECTOR_NOT_FOUND');
    const badQuery = await call(app.base, 'POST', '/connectors/s3-main/push', { items: [] });
    assert.equal(badQuery.status, 422);
    assert.equal(badQuery.json?.['code'], 'E_AWS_BAD_QUERY');
    const failed = await call(app.base, 'POST', '/connectors/s3-main/pull', { query: { key: 'boom' } });
    assert.equal(failed.status, 502);
    assert.equal(failed.json?.['code'], 'E_AWS_CONNECTOR_FAILED');
    assert.equal(failed.json?.['retryable'], true);

    const rotated = await call(app.base, 'POST', '/admin/aws/credentials', {
      provider: 'env',
      expireAfterMs: 60000,
    });
    assert.equal(rotated.status, 200);
    const afterRotate = await call(app.base, 'POST', '/connectors/s3-main/push', {
      items: [{ key: 'kv/e2e-2', body: 'after-rotate' }],
    });
    assert.equal(afterRotate.status, 200);
    assert.deepEqual(afterRotate.json?.['results'], { applied: 1, degraded: false });

    const updated = await call(app.base, 'PUT', '/admin/connectors/sqs-main', {
      kind: 'sqs',
      location: `${protocol.base}/123456789012/orders`,
      priority: 250,
    });
    assert.equal(updated.status, 200);
    assert.equal(
      (updated.json?.['results'] as { connector: { priority: number } }).connector.priority,
      250,
    );
    const removed = await call(app.base, 'DELETE', '/admin/connectors/sns-main');
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.json?.['results'], { id: 'sns-main', removed: true });
    const missingDelete = await call(app.base, 'DELETE', '/admin/connectors/sns-main');
    assert.equal(missingDelete.status, 404);
    assert.equal(missingDelete.json?.['code'], 'E_AWS_CONNECTOR_NOT_FOUND');
    const listedAfter = await call(app.base, 'GET', '/admin/connectors');
    const afterRemoval = (listedAfter.json?.['results'] as { connectors: Array<{ id: string }> }).connectors;
    assert.deepEqual(afterRemoval.map((entry) => entry.id), ['s3-main', 'sqs-main']);
  } finally {
    await app.close();
    await protocol.close();
    if (savedId === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = savedId;
    if (savedSecret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = savedSecret;
  }
});

test('aws connector routes disappear when the extension is disabled', async () => {
  const app = await startServer({ extensions: { aws: false } });
  try {
    const admin = await call(app.base, 'GET', '/admin/connectors');
    assert.equal(admin.status, 404);
    const dataPlane = await call(app.base, 'POST', '/connectors/any/pull', {});
    assert.equal(dataPlane.status, 404);
  } finally {
    await app.close();
  }
});
