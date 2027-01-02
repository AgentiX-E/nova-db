import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import {
  AWS_CONNECTOR_APPROVAL_FILE,
  AwsConnectorPushApprovalStore,
} from '../src/http/aws-connector-approvals.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  base: string;
  server: NovaServer;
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
        const md5 = createHash('md5').update(body).digest('hex');
        res.end(JSON.stringify({ MD5OfMessageBody: md5, MessageId: 'e2e-sent' }));
        return;
      }
      if (req.method === 'PUT') {
        res.writeHead(200, { etag: '"etag-put"' });
        res.end();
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

async function startServerAt(dir: string, config: Record<string, unknown>): Promise<TestServer> {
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
    close: async (): Promise<void> => {
      await server.close();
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

test('aws connector push approval store persists transitions and tolerates bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-approval-store-'));
  try {
    const filePath = join(dir, 'state', AWS_CONNECTOR_APPROVAL_FILE);
    let now = 1000;
    const store = new AwsConnectorPushApprovalStore({ filePath, now: () => now });
    const created = store.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'alice@platform',
      reason: 'sync',
      items: [{ key: 'k1', body: 'v1' }],
    });
    assert.equal(created.approvalId, 'awspush-1');
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), store.snapshot());

    now = 2000;
    const claimed = store.claim('awspush-1', 'bob@platform', 'checked');
    assert.equal(claimed.state, 'approved');
    assert.equal(claimed.items.length, 1);

    const interrupted = new AwsConnectorPushApprovalStore({ filePath, now: () => 3000 });
    const failed = interrupted.get('awspush-1');
    assert.equal(failed?.state, 'failed');
    assert.equal(failed?.decidedBy, 'bob@platform');
    assert.deepEqual(failed?.error, {
      code: 'E_AWS_CONNECTOR_FAILED',
      detail: 'approved push did not complete before the process stopped',
    });
    assert.equal(interrupted.list().length, 1);

    now = 3000;
    const second = interrupted.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'alice@platform',
      reason: null,
      items: [{ key: 'k2', body: 'v2' }],
    });
    assert.equal(second.approvalId, 'awspush-2');
    const rejected = interrupted.reject('awspush-2', 'carol@platform', 'no');
    assert.equal(rejected.state, 'rejected');
    const reloaded = new AwsConnectorPushApprovalStore({ filePath });
    assert.deepEqual(
      reloaded.list().map((entry) => [entry.approvalId, entry.state]),
      [
        ['awspush-2', 'rejected'],
        ['awspush-1', 'failed'],
      ],
    );
    assert.equal(reloaded.get('awspush-404'), null);
    const third = reloaded.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'dave@platform',
      reason: null,
      items: [{ key: 'k3', body: 'v3' }],
    });
    assert.equal(third.approvalId, 'awspush-3');
    reloaded.claim('awspush-3', 'erin@platform', null);
    const completed = reloaded.complete('awspush-3', { applied: 1, degraded: false });
    assert.equal(completed.state, 'completed');
    assert.deepEqual(completed.result, { applied: 1, degraded: false });
    const failedRecord = reloaded.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'dave@platform',
      reason: null,
      items: [{ key: 'k4', body: 'v4' }],
    });
    reloaded.claim(failedRecord.approvalId, 'erin@platform', null);
    assert.equal(
      reloaded.fail(failedRecord.approvalId, { code: 'E_AWS_CONNECTOR_FAILED', detail: 'down' })
        .state,
      'failed',
    );
    assert.deepEqual(reloaded.snapshot(), new AwsConnectorPushApprovalStore({ filePath }).snapshot());

    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    const corrupt = new AwsConnectorPushApprovalStore({ filePath: corruptPath });
    assert.deepEqual(corrupt.list(), []);
    assert.equal(
      corrupt.request({
        connectorId: 'bucket',
        connectorKind: 's3',
        requestedBy: 'alice@platform',
        reason: null,
        items: [{ key: 'k', body: 'v' }],
      }).approvalId,
      'awspush-1',
    );

    const skippedPath = join(dir, 'skipped.json');
    writeFileSync(
      skippedPath,
      JSON.stringify({ schema: 1, nextSeq: 5, approvals: [{ approvalId: 'bad' }] }),
      'utf8',
    );
    const skipped = new AwsConnectorPushApprovalStore({ filePath: skippedPath });
    assert.deepEqual(skipped.list(), []);
    assert.equal(
      skipped.request({
        connectorId: 'bucket',
        connectorKind: 's3',
        requestedBy: 'alice@platform',
        reason: null,
        items: [{ key: 'k', body: 'v' }],
      }).approvalId,
      'awspush-5',
    );

    let ttlNow = 1000;
    const ttlPath = join(dir, 'ttl.json');
    const ttlStore = new AwsConnectorPushApprovalStore({
      filePath: ttlPath,
      now: () => ttlNow,
      ttlMs: 1000,
    });
    const expiring = ttlStore.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'alice@platform',
      reason: 'lease',
      items: [{ key: 'k', body: 'v' }],
    });
    assert.equal(expiring.expiresAt, 2000);
    ttlNow = 2000;
    const expired = ttlStore.get(expiring.approvalId);
    assert.equal(expired?.state, 'expired');
    assert.deepEqual(
      JSON.parse(readFileSync(ttlPath, 'utf8')),
      ttlStore.snapshot(),
    );
    assert.equal(JSON.parse(readFileSync(ttlPath, 'utf8')).approvals[0].state, 'expired');

    const policy = new AwsConnectorPushApprovalStore({
      filePath: join(dir, 'policy.json'),
      quorum: 2,
      approvers: ['alice@platform', 'bob@platform'],
    });
    const policyRecord = policy.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'carol@platform',
      reason: null,
      items: [{ key: 'k', body: 'v' }],
    });
    assert.equal(policyRecord.quorum, 2);
    assert.deepEqual(policyRecord.approvals, []);
    assert.throws(() => policy.claim(policyRecord.approvalId, 'mallory@platform', null), (error: unknown) => {
      return error instanceof Error && /allowlist/.test(error.message);
    });
    const firstGrant = policy.claim(policyRecord.approvalId, 'alice@platform', 'first');
    assert.equal(firstGrant.state, 'pending');
    assert.equal(firstGrant.approvals.length, 1);
    assert.throws(() => policy.claim(policyRecord.approvalId, 'alice@platform', 'again'), (error: unknown) => {
      return error instanceof Error && /already approved/.test(error.message);
    });
    const reached = policy.claim(policyRecord.approvalId, 'bob@platform', 'second');
    assert.equal(reached.state, 'approved');
    assert.equal(reached.approvals.length, 2);
    assert.equal(reached.decidedBy, 'bob@platform');

    const memory = new AwsConnectorPushApprovalStore();
    assert.equal(
      memory.request({
        connectorId: 'bucket',
        connectorKind: 's3',
        requestedBy: 'alice@platform',
        reason: null,
        items: [{ key: 'k', body: 'v' }],
      }).approvalId,
      'awspush-1',
    );

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const unwritable = new AwsConnectorPushApprovalStore({
      filePath: join(blocker, AWS_CONNECTOR_APPROVAL_FILE),
    });
    assert.equal(
      unwritable.request({
        connectorId: 'bucket',
        connectorKind: 's3',
        requestedBy: 'alice@platform',
        reason: null,
        items: [{ key: 'k', body: 'v' }],
      }).approvalId,
      'awspush-1',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('aws connector push approvals gate real HTTP pushes and survive a restart', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAAPPROVAL';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'approval-secret';
  const protocol = await startProtocolServer();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-approval-http-'));
  const config = { aws: { region: 'us-east-1', endpoint: protocol.base, requestTimeoutMs: 3000 } };
  let app = await startServerAt(dir, config);
  try {
    const created = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-gated',
      kind: 's3',
      location: 's3://connector-bucket',
      approval: 'required',
    });
    assert.equal(created.status, 200);
    assert.equal(
      (created.json?.['results'] as { connector: Record<string, unknown> }).connector['approval'],
      'required',
    );

    const requested = await call(
      app.base,
      'POST',
      '/connectors/s3-gated/push',
      { items: [{ key: 'kv/gated', body: 'approved-body' }], reason: 'nightly sync' },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(requested.status, 202, requested.text);
    const pending = (requested.json?.['results'] as { approval: Record<string, unknown> }).approval;
    assert.equal(pending['state'], 'pending');
    assert.equal(pending['requestedBy'], 'alice@platform');
    assert.equal(pending['itemCount'], 1);
    assert.equal('items' in pending, false);
    assert.equal(protocol.requests.length, 0);

    const selfApprove = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${String(pending['approvalId'])}/approve`,
      {},
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(selfApprove.status, 403);
    assert.equal(selfApprove.json?.['code'], 'E_AWS_APPROVAL_FORBIDDEN');

    const wrongApprover = await call(
      app.base,
      'POST',
      '/aws/push-approvals/awspush-999/approve',
      {},
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(wrongApprover.status, 404);
    assert.equal(wrongApprover.json?.['code'], 'E_AWS_APPROVAL_NOT_FOUND');

    const approved = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${String(pending['approvalId'])}/approve`,
      { reason: 'looks good' },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(approved.status, 200, approved.text);
    const completed = (approved.json?.['results'] as { approval: Record<string, unknown> })
      .approval;
    assert.equal(completed['state'], 'completed');
    assert.equal(completed['decidedBy'], 'bob@platform');
    assert.equal(completed['decisionReason'], 'looks good');
    assert.deepEqual(completed['result'], { applied: 1, degraded: false });
    assert.equal(protocol.requests.length, 1);
    const put = protocol.requests[0]!;
    assert.equal(put.method, 'PUT');
    assert.ok(put.url.startsWith('/connector-bucket/kv/gated'), put.url);
    assert.match(put.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAAPPROVAL\//);
    assert.match(put.body, /approved-body/);

    const duplicate = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${String(pending['approvalId'])}/approve`,
      {},
      { 'x-novadb-principal': 'carol@platform' },
    );
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json?.['code'], 'E_AWS_APPROVAL_CONFLICT');

    const second = await call(
      app.base,
      'POST',
      '/connectors/s3-gated/push',
      { items: [{ key: 'kv/reject', body: 'nope' }] },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(second.status, 202, second.text);
    const secondId = (second.json?.['results'] as { approval: { approvalId: string } }).approval
      .approvalId;
    assert.equal(secondId, 'awspush-2');

    const stored = JSON.parse(readFileSync(join(dir, AWS_CONNECTOR_APPROVAL_FILE), 'utf8')) as {
      schema: number;
      approvals: Array<Record<string, unknown>>;
    };
    assert.equal(stored.schema, 3);
    assert.equal(stored.approvals.length, 2);
    assert.equal(stored.approvals[1]?.['state'], 'pending');

    await app.close();
    app = await startServerAt(dir, config);

    const listed = await call(app.base, 'GET', '/aws/push-approvals');
    const approvals = (listed.json?.['results'] as { approvals: Record<string, unknown>[] })
      .approvals;
    assert.deepEqual(
      approvals.map((entry) => [entry['approvalId'], entry['state']]),
      [
        ['awspush-2', 'pending'],
        ['awspush-1', 'completed'],
      ],
    );
    assert.equal(protocol.requests.length, 1);

    const rejected = await call(
      app.base,
      'POST',
      '/aws/push-approvals/awspush-2/reject',
      { reason: 'not now' },
      { 'x-novadb-principal': 'carol@platform' },
    );
    assert.equal(rejected.status, 200, rejected.text);
    assert.equal(
      (rejected.json?.['results'] as { approval: Record<string, unknown> }).approval['state'],
      'rejected',
    );
    assert.equal(protocol.requests.length, 1);
    const failedApprove = await call(
      app.base,
      'POST',
      '/aws/push-approvals/awspush-2/approve',
      {},
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(failedApprove.status, 409);
    assert.equal(failedApprove.json?.['code'], 'E_AWS_APPROVAL_CONFLICT');

    // Connector registrations live in the per-process registry, so re-register after restart.
    const reRegistered = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-gated',
      kind: 's3',
      location: 's3://connector-bucket',
      approval: 'required',
    });
    assert.equal(reRegistered.status, 200, reRegistered.text);

    const direct = await call(
      app.base,
      'POST',
      '/connectors/s3-gated/push',
      { items: [{ key: 'kv/empty' }] },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(direct.status, 202, direct.text);
    assert.equal(
      (direct.json?.['results'] as { approval: { approvalId: string } }).approval.approvalId,
      'awspush-3',
    );
    const badItems = await call(
      app.base,
      'POST',
      '/connectors/s3-gated/push',
      { items: [] },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(badItems.status, 422);
    assert.equal(badItems.json?.['code'], 'E_AWS_BAD_QUERY');

    const badQuery = await call(app.base, 'GET', '/aws/push-approvals?limit=500');
    assert.equal(badQuery.status, 422);
    assert.equal(badQuery.json?.['code'], 'E_AWS_BAD_APPROVAL');

    const missingConnector = await call(
      app.base,
      'POST',
      '/aws/push-approvals/awspush-404/approve',
      {},
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(missingConnector.status, 404);
  } finally {
    await app.close();
    await protocol.close();
    rmSync(dir, { recursive: true, force: true });
    if (savedId === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = savedId;
    if (savedSecret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = savedSecret;
  }
});

test('aws connector push approvals enforce quorum and approver allowlists over HTTP', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAQUORUM';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'quorum-secret';
  const protocol = await startProtocolServer();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-quorum-http-'));
  const config = {
    aws: {
      region: 'us-east-1',
      endpoint: protocol.base,
      requestTimeoutMs: 3000,
      pushApprovalQuorum: 2,
      pushApprovers: ['alice@platform', 'bob@platform', 'carol@platform'],
    },
  };
  let app = await startServerAt(dir, config);
  try {
    const created = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-quorum',
      kind: 's3',
      location: 's3://quorum-bucket',
      approval: 'required',
    });
    assert.equal(created.status, 200, created.text);
    const requested = await call(
      app.base,
      'POST',
      '/connectors/s3-quorum/push',
      { items: [{ key: 'kv/q', body: 'quorum-body' }], reason: 'quorum test' },
      { 'x-novadb-principal': 'dave@platform' },
    );
    assert.equal(requested.status, 202, requested.text);
    const pending = (requested.json?.['results'] as { approval: Record<string, unknown> }).approval;
    assert.equal(pending['quorum'], 2);
    assert.deepEqual(pending['approvals'], []);
    const approvalId = String(pending['approvalId']);

    const outsider = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${approvalId}/approve`,
      {},
      { 'x-novadb-principal': 'mallory@platform' },
    );
    assert.equal(outsider.status, 403, outsider.text);
    assert.equal(outsider.json?.['code'], 'E_AWS_APPROVAL_FORBIDDEN');
    const outsiderReject = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${approvalId}/reject`,
      {},
      { 'x-novadb-principal': 'mallory@platform' },
    );
    assert.equal(outsiderReject.status, 403, outsiderReject.text);
    assert.equal(outsiderReject.json?.['code'], 'E_AWS_APPROVAL_FORBIDDEN');

    const first = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${approvalId}/approve`,
      { reason: 'first' },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(first.status, 200, first.text);
    const afterFirst = (first.json?.['results'] as { approval: Record<string, unknown> }).approval;
    assert.equal(afterFirst['state'], 'pending');
    assert.equal(afterFirst['decidedBy'], null);
    assert.equal(afterFirst['decidedAt'], null);
    assert.equal(afterFirst['quorum'], 2);
    const firstGrants = afterFirst['approvals'] as Array<{
      actor: string;
      at: number;
      reason: string | null;
    }>;
    assert.equal(firstGrants.length, 1);
    assert.equal(firstGrants[0]?.actor, 'alice@platform');
    assert.equal(firstGrants[0]?.reason, 'first');
    assert.equal(typeof firstGrants[0]?.at, 'number');
    assert.deepEqual(
      (afterFirst['history'] as Array<{ event: string; actor: string | null }>).map((entry) => [
        entry.event,
        entry.actor,
      ]),
      [
        ['requested', 'dave@platform'],
        ['approved', 'alice@platform'],
      ],
    );
    assert.equal(protocol.requests.length, 0);

    const duplicate = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${approvalId}/approve`,
      {},
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(duplicate.status, 409, duplicate.text);
    assert.equal(duplicate.json?.['code'], 'E_AWS_APPROVAL_CONFLICT');

    await app.close();
    app = await startServerAt(dir, config);
    const reRegistered = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-quorum',
      kind: 's3',
      location: 's3://quorum-bucket',
      approval: 'required',
    });
    assert.equal(reRegistered.status, 200, reRegistered.text);
    const listed = await call(app.base, 'GET', '/aws/push-approvals');
    const storedPending = (listed.json?.['results'] as { approvals: Record<string, unknown>[] })
      .approvals[0]!;
    assert.equal(storedPending['state'], 'pending');
    assert.equal((storedPending['approvals'] as unknown[]).length, 1);
    assert.equal(storedPending['quorum'], 2);

    const second = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${approvalId}/approve`,
      { reason: 'second' },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(second.status, 200, second.text);
    const completed = (second.json?.['results'] as { approval: Record<string, unknown> }).approval;
    assert.equal(completed['state'], 'completed');
    assert.equal(completed['decidedBy'], 'bob@platform');
    assert.equal(completed['decisionReason'], 'second');
    assert.deepEqual(completed['result'], { applied: 1, degraded: false });
    assert.deepEqual(
      (completed['approvals'] as Array<{ actor: string }>).map((grant) => grant.actor),
      ['alice@platform', 'bob@platform'],
    );
    assert.equal(protocol.requests.length, 1);
    const put = protocol.requests[0]!;
    assert.equal(put.method, 'PUT');
    assert.ok(put.url.startsWith('/quorum-bucket/kv/q'), put.url);
    assert.match(put.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAQUORUM\//);
    assert.match(put.body, /quorum-body/);

    const late = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${approvalId}/approve`,
      {},
      { 'x-novadb-principal': 'carol@platform' },
    );
    assert.equal(late.status, 409, late.text);
    assert.equal(late.json?.['code'], 'E_AWS_APPROVAL_CONFLICT');

    const stored = JSON.parse(readFileSync(join(dir, AWS_CONNECTOR_APPROVAL_FILE), 'utf8')) as {
      schema: number;
      approvals: Array<{ quorum: number; approvals: unknown[] }>;
    };
    assert.equal(stored.schema, 3);
    assert.equal(stored.approvals[0]?.quorum, 2);
    assert.equal(stored.approvals[0]?.approvals.length, 2);
  } finally {
    await app.close();
    await protocol.close();
    rmSync(dir, { recursive: true, force: true });
    if (savedId === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = savedId;
    if (savedSecret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = savedSecret;
  }
});
