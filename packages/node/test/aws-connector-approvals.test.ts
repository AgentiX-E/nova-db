import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import {
  AWS_CONNECTOR_APPROVAL_FILE,
  AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE,
  AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE,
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
    const storeAudit = reloaded.audit({ limit: 2 });
    assert.equal(storeAudit.entries.length, 2);
    assert.equal(storeAudit.intact, true);
    assert.ok(storeAudit.matched > 2);
    const storeVerification = reloaded.verifyAudit();
    assert.equal(storeVerification.valid, true);
    assert.equal(storeVerification.checked, storeAudit.matched);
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

test('aws connector push approval store appends an immutable audit archive anchored at the head', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-approval-archive-'));
  try {
    const filePath = join(dir, 'nested', AWS_CONNECTOR_APPROVAL_FILE);
    let now = 1000;
    const store = new AwsConnectorPushApprovalStore({ filePath, now: () => now });
    const first = store.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'alice@platform',
      reason: 'sync',
      items: [{ key: 'k1', body: 'v1' }],
    });
    const archivePath = join(dir, 'nested', AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE);
    const anchorPath = join(dir, 'nested', AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE);
    assert.equal(statSync(archivePath).mode & 0o777, 0o600);
    assert.equal(statSync(anchorPath).mode & 0o777, 0o600);
    const firstLines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(firstLines.length, 1);
    const firstSnapshot = store.snapshot();
    assert.deepEqual(JSON.parse(firstLines[0]!), firstSnapshot.audit.entries[0]);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 1,
      hash: firstSnapshot.audit.entries[0]!.digest,
    });

    now = 2000;
    store.claim(first.approvalId, 'bob@platform', 'ok');
    const second = store.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'carol@platform',
      reason: null,
      items: [{ key: 'k2', body: 'v2' }],
    });
    store.reject(second.approvalId, 'carol@platform', 'no');
    const snapshot = store.snapshot();
    const lines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 4);
    assert.equal(lines.length, snapshot.audit.entries.length);
    assert.deepEqual(JSON.parse(lines[3]!), snapshot.audit.entries[3]);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 4,
      hash: snapshot.audit.entries[3]!.digest,
    });

    now = 3000;
    const restarted = new AwsConnectorPushApprovalStore({ filePath, now: () => now });
    restarted.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'dave@platform',
      reason: null,
      items: [{ key: 'k3', body: 'v3' }],
    });
    const grown = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(grown.length, 5);
    assert.equal(new Set(grown).size, 5);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 5,
      hash: restarted.snapshot().audit.entries[4]!.digest,
    });

    const custom = new AwsConnectorPushApprovalStore({
      filePath: join(dir, 'custom', AWS_CONNECTOR_APPROVAL_FILE),
      archiveFilePath: join(dir, 'archive', 'custom.jsonl'),
      anchorFilePath: join(dir, 'archive', 'custom.anchor.json'),
    });
    custom.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'alice@platform',
      reason: null,
      items: [{ key: 'k', body: 'v' }],
    });
    assert.equal(existsSync(join(dir, 'archive', 'custom.jsonl')), true);
    assert.equal(existsSync(join(dir, 'archive', 'custom.anchor.json')), true);
    assert.equal(existsSync(join(dir, 'custom', AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE)), false);

    const plain = new AwsConnectorPushApprovalStore({
      filePath: join(dir, 'plain.json'),
      archiveFilePath: null,
    });
    plain.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'alice@platform',
      reason: null,
      items: [{ key: 'k', body: 'v' }],
    });
    assert.equal(existsSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE)), false);

    const noAnchor = new AwsConnectorPushApprovalStore({
      filePath: join(dir, 'no-anchor.json'),
      anchorFilePath: null,
    });
    noAnchor.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'alice@platform',
      reason: null,
      items: [{ key: 'k', body: 'v' }],
    });
    assert.equal(existsSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE)), false);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const failing = new AwsConnectorPushApprovalStore({
      filePath: join(blocker, AWS_CONNECTOR_APPROVAL_FILE),
    });
    failing.request({
      connectorId: 'bucket',
      connectorKind: 's3',
      requestedBy: 'alice@platform',
      reason: null,
      items: [{ key: 'k', body: 'v' }],
    });
    assert.equal(existsSync(join(blocker, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE)), false);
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
    assert.equal(stored.schema, 6);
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

    // Connector registrations persist, so the gated connector is usable immediately after restart.
    const restoredConnectors = await call(app.base, 'GET', '/admin/connectors');
    assert.equal(restoredConnectors.status, 200, restoredConnectors.text);
    const restoredList = (
      restoredConnectors.json?.['results'] as { connectors: Array<Record<string, unknown>> }
    ).connectors;
    assert.deepEqual(
      restoredList.map((entry) => [entry['id'], entry['location'], entry['approval'], entry['approvalQuorum']]),
      [['s3-gated', 's3://connector-bucket', 'required', null]],
    );

    const direct = await call(
      app.base,
      'POST',
      '/connectors/s3-gated/push',
      { items: [{ key: 'kv/empty', body: 'empty-payload' }] },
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

    const cli = spawnSync(
      process.execPath,
      ['packages/node/bin/novadb.ts', 'verify-audit', '--data-dir', dir],
      { cwd: new URL('../../..', import.meta.url).pathname, encoding: 'utf8' },
    );
    assert.equal(cli.status, 0, cli.stderr);
    const report = JSON.parse(cli.stdout) as {
      ok: boolean;
      verified: number;
      invalid: number;
      archives: Array<{ chain: string; valid: boolean; checked: number; reason: string | null }>;
    };
    assert.equal(report.ok, true);
    assert.equal(report.invalid, 0);
    assert.equal(report.verified, 2);
    const pushAudit = report.archives.find((item) => item.chain === 'aws-push-approval-audit');
    assert.equal(pushAudit?.valid, true, String(pushAudit?.reason));
    assert.equal(pushAudit?.checked, 6);
    const connectorAudit = report.archives.find((item) => item.chain === 'aws-connector-audit');
    assert.equal(connectorAudit?.valid, true, String(connectorAudit?.reason));
    assert.equal(connectorAudit?.checked, 1);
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
    const restoredConnectors = await call(app.base, 'GET', '/admin/connectors');
    assert.equal(restoredConnectors.status, 200, restoredConnectors.text);
    assert.deepEqual(
      (
        restoredConnectors.json?.['results'] as { connectors: Array<Record<string, unknown>> }
      ).connectors.map((entry) => [entry['id'], entry['approval']]),
      [['s3-quorum', 'required']],
    );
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
    assert.equal(stored.schema, 6);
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

test('aws connector push approvals resolve grouped approvers over HTTP and across restarts', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAGROUP';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'group-secret';
  const protocol = await startProtocolServer();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-group-http-'));
  const config = {
    aws: {
      region: 'us-east-1',
      endpoint: protocol.base,
      requestTimeoutMs: 3000,
      pushApprovalQuorum: 2,
      pushApprovalGroups: [
        { name: 'release-approvers', members: ['alice@platform', 'bob@platform'] },
        { name: 'security-reviewers', members: ['carol@platform'] },
      ],
    },
  };
  let app = await startServerAt(dir, config);
  try {
    const created = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-grouped',
      kind: 's3',
      location: 's3://grouped-bucket',
      approval: 'required',
      approvalGroups: ['release-approvers'],
    });
    assert.equal(created.status, 200, created.text);
    const connector = (created.json?.['results'] as { connector: Record<string, unknown> }).connector;
    assert.deepEqual(connector['approvalGroups'], ['release-approvers']);

    const unknown = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-unknown-group',
      kind: 's3',
      location: 's3://unknown-group-bucket',
      approval: 'required',
      approvalGroups: ['missing-group'],
    });
    assert.equal(unknown.status, 200, unknown.text);
    const unknownPush = await call(
      app.base,
      'POST',
      '/connectors/s3-unknown-group/push',
      { items: [{ key: 'kv/u', body: 'unknown' }] },
      { 'x-novadb-principal': 'dave@platform' },
    );
    assert.equal(unknownPush.status, 422, unknownPush.text);
    assert.equal(unknownPush.json?.['code'], 'E_AWS_BAD_APPROVAL');

    const requested = await call(
      app.base,
      'POST',
      '/connectors/s3-grouped/push',
      { items: [{ key: 'kv/g', body: 'group-body' }], reason: 'group test' },
      { 'x-novadb-principal': 'dave@platform' },
    );
    assert.equal(requested.status, 202, requested.text);
    const pending = (requested.json?.['results'] as { approval: Record<string, unknown> }).approval;
    assert.equal(pending['quorum'], 2);
    assert.deepEqual(pending['groups'], ['release-approvers']);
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
      { reason: 'release' },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(first.status, 200, first.text);
    const afterFirst = (first.json?.['results'] as { approval: Record<string, unknown> }).approval;
    assert.equal(afterFirst['state'], 'pending');
    assert.equal((afterFirst['approvals'] as unknown[]).length, 1);
    assert.equal(protocol.requests.length, 0);

    await app.close();
    app = await startServerAt(dir, config);
    const listed = await call(app.base, 'GET', '/aws/push-approvals');
    const storedPending = (listed.json?.['results'] as { approvals: Record<string, unknown>[] })
      .approvals[0]!;
    assert.equal(storedPending['state'], 'pending');
    assert.deepEqual(storedPending['groups'], ['release-approvers']);
    assert.equal((storedPending['approvals'] as unknown[]).length, 1);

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
    assert.deepEqual(completed['groups'], ['release-approvers']);
    assert.deepEqual(completed['result'], { applied: 1, degraded: false });
    assert.equal(protocol.requests.length, 1);
    const put = protocol.requests[0]!;
    assert.equal(put.method, 'PUT');
    assert.ok(put.url.startsWith('/grouped-bucket/kv/g'), put.url);
    assert.match(put.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAGROUP\//);

    const stored = JSON.parse(readFileSync(join(dir, AWS_CONNECTOR_APPROVAL_FILE), 'utf8')) as {
      schema: number;
      approvals: Array<{ groups: string[] | null }>;
    };
    assert.equal(stored.schema, 6);
    assert.deepEqual(stored.approvals[0]?.groups, ['release-approvers']);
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

test('aws connector push approval audit exports and detects persisted tampering over HTTP', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAAUDIT';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'audit-secret';
  const protocol = await startProtocolServer();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-audit-http-'));
  const config = {
    aws: { region: 'us-east-1', endpoint: protocol.base, requestTimeoutMs: 3000 },
  };
  let app = await startServerAt(dir, config);
  try {
    const created = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-audit',
      kind: 's3',
      location: 's3://audit-bucket',
      approval: 'required',
    });
    assert.equal(created.status, 200, created.text);
    const requested = await call(
      app.base,
      'POST',
      '/connectors/s3-audit/push',
      { items: [{ key: 'kv/audit', body: 'audit-body' }], reason: 'nightly audit' },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(requested.status, 202, requested.text);
    const pendingId = (requested.json?.['results'] as { approval: { approvalId: string } }).approval
      .approvalId;
    const approved = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${pendingId}/approve`,
      { reason: 'looks good' },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(approved.status, 200, approved.text);
    assert.equal(protocol.requests.length, 1);

    const rejectedRequest = await call(
      app.base,
      'POST',
      '/connectors/s3-audit/push',
      { items: [{ key: 'kv/reject', body: 'nope' }] },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(rejectedRequest.status, 202, rejectedRequest.text);
    const rejectedId = (rejectedRequest.json?.['results'] as { approval: { approvalId: string } })
      .approval.approvalId;
    const rejected = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${rejectedId}/reject`,
      { reason: 'not now' },
      { 'x-novadb-principal': 'carol@platform' },
    );
    assert.equal(rejected.status, 200, rejected.text);

    // The JSON route exposes the page envelope with the chain head.
    const audit = await call(app.base, 'GET', '/aws/push-approvals/audit');
    assert.equal(audit.status, 200, audit.text);
    const page = (audit.json?.['results'] as { audit: Record<string, unknown> }).audit;
    assert.equal(page['matched'], 5);
    assert.equal(page['intact'], true);
    assert.equal(page['anchor'], null);
    const entries = page['entries'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      entries.map((entry) => [entry['seq'], entry['approvalId'], entry['event'], entry['state']]),
      [
        [1, 'awspush-1', 'requested', 'pending'],
        [2, 'awspush-1', 'approved', 'approved'],
        [3, 'awspush-1', 'completed', 'completed'],
        [4, 'awspush-2', 'requested', 'pending'],
        [5, 'awspush-2', 'rejected', 'rejected'],
      ],
    );
    const head = page['head'] as { seq: number; digest: string };
    assert.equal(head.seq, 5);
    assert.match(head.digest, /^[0-9a-f]{64}$/);
    assert.equal(entries[4]?.['digest'], head.digest);
    assert.equal(entries[0]?.['prev'], '0'.repeat(64));
    assert.equal(entries[1]?.['prev'], entries[0]?.['digest']);

    const paged = await call(app.base, 'GET', '/aws/push-approvals/audit?limit=2&after=1');
    const pagedPage = (paged.json?.['results'] as { audit: Record<string, unknown> }).audit;
    assert.deepEqual(
      (pagedPage['entries'] as Array<{ seq: number }>).map((entry) => entry.seq),
      [2, 3],
    );
    assert.equal(pagedPage['nextAfter'], 3);
    assert.equal(pagedPage['matched'], 4);
    const byEvent = await call(app.base, 'GET', '/aws/push-approvals/audit?event=approved');
    assert.deepEqual(
      (
        (byEvent.json?.['results'] as { audit: { entries: Array<{ seq: number }> } }).audit
          .entries
      ).map((entry) => entry.seq),
      [2],
    );
    const byApproval = await call(app.base, 'GET', '/aws/push-approvals/audit?approvalId=awspush-2');
    assert.equal(
      (byApproval.json?.['results'] as { audit: { matched: number } }).audit.matched,
      2,
    );

    for (const query of [
      'extra=1',
      'approvalId=bad',
      'event=withdrawn',
      'after=-1',
      'limit=0',
      'limit=201',
      'format=pdf',
    ]) {
      const bad = await call(app.base, 'GET', `/aws/push-approvals/audit?${query}`);
      assert.equal(bad.status, 422, `${query} -> ${bad.status} ${bad.text}`);
      assert.equal(bad.json?.['code'], 'E_AWS_BAD_APPROVAL');
    }

    // jsonl and csv exports stream raw bodies with download headers.
    const jsonlResponse = await fetch(`${app.base}/aws/push-approvals/audit?format=jsonl`);
    assert.equal(jsonlResponse.status, 200);
    assert.equal(jsonlResponse.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
    assert.equal(
      jsonlResponse.headers.get('content-disposition'),
      'attachment; filename="aws-push-approval-audit.jsonl"',
    );
    assert.match(jsonlResponse.headers.get('x-nova-applied') ?? '', /^[0-9]+$/);
    const jsonlLines = (await jsonlResponse.text()).trimEnd().split('\n');
    assert.equal(jsonlLines.length, 5);
    assert.equal((JSON.parse(jsonlLines[1]!) as { event: string }).event, 'approved');

    const csvResponse = await fetch(`${app.base}/aws/push-approvals/audit?format=csv`);
    assert.equal(csvResponse.status, 200);
    assert.equal(csvResponse.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(
      csvResponse.headers.get('content-disposition'),
      'attachment; filename="aws-push-approval-audit.csv"',
    );
    const csvLines = (await csvResponse.text()).trimEnd().split('\n');
    assert.equal(csvLines.length, 6);
    assert.equal(
      csvLines[0],
      'seq,at,approvalId,connectorId,connectorKind,event,state,actor,reason,prev,digest',
    );
    assert.match(
      csvLines[1]!,
      /^1,[0-9]+,awspush-1,s3-audit,s3,requested,pending,alice@platform,nightly audit,/,
    );

    const verified = await call(app.base, 'GET', '/aws/push-approvals/audit/verify');
    assert.equal(verified.status, 200, verified.text);
    const verification = (verified.json?.['results'] as { verification: Record<string, unknown> })
      .verification;
    assert.equal(verification['valid'], true);
    assert.equal(verification['checked'], 5);
    assert.deepEqual(verification['head'], head);
    assert.equal(verification['anchor'], null);
    assert.equal(verification['brokenAt'], null);
    assert.equal(verification['reason'], null);
    const badVerify = await call(app.base, 'GET', '/aws/push-approvals/audit/verify?x=1');
    assert.equal(badVerify.status, 422);
    assert.equal(badVerify.json?.['code'], 'E_AWS_BAD_APPROVAL');

    const storedFile = join(dir, AWS_CONNECTOR_APPROVAL_FILE);
    const stored = JSON.parse(readFileSync(storedFile, 'utf8')) as {
      schema: number;
      audit: { anchor: unknown; entries: Array<Record<string, unknown>>; intact: boolean };
    };
    assert.equal(stored.schema, 6);
    assert.equal(stored.audit.intact, true);
    assert.equal(stored.audit.entries.length, 5);

    // Edit one persisted audit entry: the next boot reports a digest mismatch.
    const tampered = JSON.parse(readFileSync(storedFile, 'utf8')) as typeof stored;
    tampered.audit.entries[1] = { ...tampered.audit.entries[1]!, reason: 'edited in place' };
    writeFileSync(storedFile, JSON.stringify(tampered), 'utf8');
    await app.close();
    app = await startServerAt(dir, config);
    const tamperedVerify = await call(app.base, 'GET', '/aws/push-approvals/audit/verify');
    assert.equal(tamperedVerify.status, 200, tamperedVerify.text);
    const tamperedVerification = (
      tamperedVerify.json?.['results'] as { verification: Record<string, unknown> }
    ).verification;
    assert.equal(tamperedVerification['valid'], false);
    assert.equal(tamperedVerification['brokenAt'], 2);
    assert.equal(tamperedVerification['reason'], 'digest mismatch');
    assert.equal(tamperedVerification['checked'], 1);
    const tamperedList = await call(app.base, 'GET', '/aws/push-approvals/audit');
    const tamperedPage = (tamperedList.json?.['results'] as { audit: Record<string, unknown> })
      .audit;
    assert.equal(tamperedPage['intact'], true);
    assert.equal(tamperedPage['matched'], 5);

    // Removing the audit log entirely is reported as not intact.
    const missing = JSON.parse(readFileSync(storedFile, 'utf8')) as Record<string, unknown>;
    delete missing['audit'];
    writeFileSync(storedFile, JSON.stringify(missing), 'utf8');
    await app.close();
    app = await startServerAt(dir, config);
    const missingVerify = await call(app.base, 'GET', '/aws/push-approvals/audit/verify');
    assert.equal(missingVerify.status, 200, missingVerify.text);
    const missingVerification = (
      missingVerify.json?.['results'] as { verification: Record<string, unknown> }
    ).verification;
    assert.equal(missingVerification['valid'], false);
    assert.equal(
      missingVerification['reason'],
      'audit log was missing or malformed in the stored snapshot',
    );
    const missingList = await call(app.base, 'GET', '/aws/push-approvals/audit');
    const missingPage = (missingList.json?.['results'] as { audit: Record<string, unknown> }).audit;
    assert.equal(missingPage['intact'], false);
    assert.equal(missingPage['matched'], 0);
    const missingCsv = await fetch(`${app.base}/aws/push-approvals/audit?format=csv`);
    assert.equal(missingCsv.status, 200);
    assert.equal((await missingCsv.text()).trimEnd().split('\n').length, 1);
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

test('aws connector push approval policies override node quorum, allowlist and TTL over HTTP', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAPOLICY';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'policy-secret';
  const protocol = await startProtocolServer();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-policy-http-'));
  const config = {
    aws: {
      region: 'us-east-1',
      endpoint: protocol.base,
      requestTimeoutMs: 3000,
      pushApprovalTtlMs: 120000,
      pushApprovalQuorum: 1,
      pushApprovers: ['node-ops@platform'],
    },
  };
  let app = await startServerAt(dir, config);
  try {
    for (const connector of [
      {
        id: 's3-policy',
        kind: 's3',
        location: 's3://policy-bucket',
        approval: 'required',
        approvalQuorum: 2,
        approvalApprovers: ['ops@platform', 'sre@platform'],
        approvalTtlMs: 30000,
      },
      {
        id: 's3-default',
        kind: 's3',
        location: 's3://default-bucket',
        approval: 'required',
      },
      {
        id: 's3-wide',
        kind: 's3',
        location: 's3://wide-bucket',
        approval: 'required',
        approvalQuorum: 2,
      },
    ]) {
      const registered = await call(app.base, 'POST', '/admin/connectors', connector);
      assert.equal(registered.status, 200, registered.text);
    }
    const badPolicy = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-bad',
      kind: 's3',
      location: 's3://bad-bucket',
      approvalQuorum: 2,
    });
    assert.equal(badPolicy.status, 422, badPolicy.text);
    assert.equal(badPolicy.json?.['code'], 'E_AWS_BAD_CONNECTORS');

    const requested = await call(
      app.base,
      'POST',
      '/connectors/s3-policy/push',
      { items: [{ key: 'kv/policy', body: 'policy-body' }], reason: 'policy change' },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(requested.status, 202, requested.text);
    const policyApproval = (
      requested.json?.['results'] as {
        approval: { approvalId: string; quorum: number; expiresAt: number; requestedAt: number };
      }
    ).approval;
    assert.equal(policyApproval.quorum, 2);
    assert.equal(policyApproval.expiresAt - policyApproval.requestedAt, 30000);

    for (const outsider of ['node-ops@platform', 'bob@platform']) {
      const denied = await call(
        app.base,
        'POST',
        `/aws/push-approvals/${policyApproval.approvalId}/approve`,
        { reason: 'not allowed' },
        { 'x-novadb-principal': outsider },
      );
      assert.equal(denied.status, 403, denied.text);
      assert.equal(denied.json?.['code'], 'E_AWS_APPROVAL_FORBIDDEN');
    }
    const firstGrant = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${policyApproval.approvalId}/approve`,
      { reason: 'first grant' },
      { 'x-novadb-principal': 'ops@platform' },
    );
    assert.equal(firstGrant.status, 200, firstGrant.text);
    const pendingView = (
      firstGrant.json?.['results'] as {
        approval: { state: string; approvals: Array<{ actor: string }> };
      }
    ).approval;
    assert.equal(pendingView.state, 'pending');
    assert.deepEqual(
      pendingView.approvals.map((grant) => grant.actor),
      ['ops@platform'],
    );
    assert.equal(protocol.requests.length, 0);
    const secondGrant = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${policyApproval.approvalId}/approve`,
      { reason: 'second grant' },
      { 'x-novadb-principal': 'sre@platform' },
    );
    assert.equal(secondGrant.status, 200, secondGrant.text);
    const completedView = (
      secondGrant.json?.['results'] as {
        approval: { state: string; result: { applied: number; degraded: boolean } };
      }
    ).approval;
    assert.equal(completedView.state, 'completed');
    assert.equal(completedView.result.applied, 1);
    assert.equal(protocol.requests.length, 1);
    assert.equal(protocol.requests[0]?.method, 'PUT');
    assert.equal(protocol.requests[0]?.url, '/policy-bucket/kv/policy');
    assert.equal(protocol.requests[0]?.body, 'policy-body');
    assert.match(protocol.requests[0]?.authorization ?? '', /^AWS4-HMAC-SHA256/);

    const rejectedRequest = await call(
      app.base,
      'POST',
      '/connectors/s3-policy/push',
      { items: [{ key: 'kv/reject', body: 'no' }] },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(rejectedRequest.status, 202, rejectedRequest.text);
    const rejectedId = (
      rejectedRequest.json?.['results'] as { approval: { approvalId: string } }
    ).approval.approvalId;
    const rejectedByNodeOps = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${rejectedId}/reject`,
      { reason: 'node ops cannot decide here' },
      { 'x-novadb-principal': 'node-ops@platform' },
    );
    assert.equal(rejectedByNodeOps.status, 403, rejectedByNodeOps.text);
    const rejectedBySre = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${rejectedId}/reject`,
      { reason: 'not now' },
      { 'x-novadb-principal': 'sre@platform' },
    );
    assert.equal(rejectedBySre.status, 200, rejectedBySre.text);
    assert.equal(
      (rejectedBySre.json?.['results'] as { approval: { state: string } }).approval.state,
      'rejected',
    );
    assert.equal(protocol.requests.length, 1);

    const defaultRequest = await call(
      app.base,
      'POST',
      '/connectors/s3-default/push',
      { items: [{ key: 'kv/default', body: 'default-body' }] },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(defaultRequest.status, 202, defaultRequest.text);
    const defaultApproval = (
      defaultRequest.json?.['results'] as {
        approval: { approvalId: string; quorum: number; expiresAt: number; requestedAt: number };
      }
    ).approval;
    assert.equal(defaultApproval.quorum, 1);
    assert.equal(defaultApproval.expiresAt - defaultApproval.requestedAt, 120000);
    const defaultDenied = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${defaultApproval.approvalId}/approve`,
      {},
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(defaultDenied.status, 403, defaultDenied.text);
    const defaultApproved = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${defaultApproval.approvalId}/approve`,
      { reason: 'node ops approves' },
      { 'x-novadb-principal': 'node-ops@platform' },
    );
    assert.equal(defaultApproved.status, 200, defaultApproved.text);
    assert.equal(
      (defaultApproved.json?.['results'] as { approval: { state: string } }).approval.state,
      'completed',
    );
    assert.equal(protocol.requests.length, 2);
    assert.equal(protocol.requests[1]?.url, '/default-bucket/kv/default');

    const widePush = await call(
      app.base,
      'POST',
      '/connectors/s3-wide/push',
      { items: [{ key: 'kv/wide', body: 'wide' }] },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(widePush.status, 422, widePush.text);
    assert.equal(widePush.json?.['code'], 'E_AWS_BAD_APPROVAL');

    const stored = JSON.parse(readFileSync(join(dir, AWS_CONNECTOR_APPROVAL_FILE), 'utf8')) as {
      schema: number;
      approvals: Array<{ connectorId: string; approvers: string[] | null }>;
    };
    assert.equal(stored.schema, 6);
    assert.deepEqual(
      stored.approvals.map((entry) => [entry.connectorId, entry.approvers]),
      [
        ['s3-policy', ['ops@platform', 'sre@platform']],
        ['s3-policy', ['ops@platform', 'sre@platform']],
        ['s3-default', null],
      ],
    );

    await app.close();
    app = await startServerAt(dir, config);
    const restarted = await call(app.base, 'GET', '/aws/push-approvals?limit=10');
    assert.equal(restarted.status, 200, restarted.text);
    const approvals = (
      restarted.json?.['results'] as {
        approvals: Array<{ approvalId: string; connectorId: string; state: string }>;
      }
    ).approvals;
    assert.deepEqual(
      approvals.map((entry) => [entry.approvalId, entry.connectorId, entry.state]),
      [
        ['awspush-3', 's3-default', 'completed'],
        ['awspush-2', 's3-policy', 'rejected'],
        ['awspush-1', 's3-policy', 'completed'],
      ],
    );
    const verify = await call(app.base, 'GET', '/aws/push-approvals/audit/verify');
    assert.equal(verify.status, 200, verify.text);
    assert.equal(
      (verify.json?.['results'] as { verification: { valid: boolean } }).verification.valid,
      true,
    );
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
