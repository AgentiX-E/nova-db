import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createAwsConnectorRegistry } from '@agentix-e/novadb-extension-aws';
import {
  AWS_CONNECTOR_AUDIT_ANCHOR_FILE,
  AWS_CONNECTOR_AUDIT_ARCHIVE_FILE,
  AWS_CONNECTOR_REGISTRY_FILE,
  AwsConnectorRegistryStore,
} from '../src/http/aws-connector-registry.ts';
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
      requests.push({
        method: req.method ?? '',
        url,
        authorization: String(req.headers['authorization'] ?? ''),
        body,
      });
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

test('aws connector registry store persists snapshots atomically and tolerates bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-registry-store-'));
  try {
    const memory = new AwsConnectorRegistryStore();
    assert.equal(memory.load(), null);
    memory.save({ schema: 3, connectors: [], audit: { anchor: null, entries: [], intact: true } });

    const filePath = join(dir, 'nested', 'state', AWS_CONNECTOR_REGISTRY_FILE);
    const store = new AwsConnectorRegistryStore({ filePath });
    assert.equal(store.load(), null);
    const snapshot = {
      schema: 3 as const,
      connectors: [
        {
          id: 's3-main',
          kind: 's3' as const,
          location: 's3://bucket',
          credentialsRef: 'aws://default',
          priority: 100,
          approval: 'required' as const,
          approvalQuorum: 2,
          approvalApprovers: ['ops@platform', 'sre@platform'],
          approvalGroups: ['release-approvers'],
          approvalTtlMs: 60000,
        },
      ],
      audit: { anchor: null, entries: [], intact: true },
    };
    store.save(snapshot);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    assert.equal(readFileSync(filePath, 'utf8').endsWith('\n'), true);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), snapshot);
    assert.deepEqual(store.load(), snapshot);

    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.equal(new AwsConnectorRegistryStore({ filePath: corruptPath }).load(), null);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new AwsConnectorRegistryStore({
      filePath: join(blocker, AWS_CONNECTOR_REGISTRY_FILE),
    });
    blocked.save(snapshot);
    assert.equal(blocked.load(), null);

    const directoryTarget = join(dir, AWS_CONNECTOR_REGISTRY_FILE);
    mkdirSync(directoryTarget, { recursive: true });
    const directoryStore = new AwsConnectorRegistryStore({ filePath: directoryTarget });
    directoryStore.save(snapshot);
    assert.equal(directoryStore.load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('aws connector registrations persist across restarts over real HTTP', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAREGISTRY';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'registry-secret';
  const protocol = await startProtocolServer();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-registry-http-'));
  const config = {
    aws: {
      region: 'us-east-1',
      endpoint: protocol.base,
      requestTimeoutMs: 3000,
    },
  };
  const registryFile = join(dir, AWS_CONNECTOR_REGISTRY_FILE);
  let app = await startServerAt(dir, config);
  try {
    const initial = await call(app.base, 'GET', '/admin/connectors');
    assert.equal(initial.status, 200, initial.text);
    assert.deepEqual((initial.json?.['results'] as { connectors: unknown[] }).connectors, []);
    assert.equal(existsSync(registryFile), false);

    const gated = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-persisted',
      kind: 's3',
      location: 's3://persisted-bucket',
      priority: 50,
      approval: 'required',
      approvalQuorum: 1,
      approvalApprovers: ['ops@platform'],
      approvalTtlMs: 60000,
    });
    assert.equal(gated.status, 200, gated.text);
    const plain = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-plain',
      kind: 's3',
      location: 's3://plain-bucket',
      priority: 200,
    });
    assert.equal(plain.status, 200, plain.text);

    assert.equal(existsSync(registryFile), true);
    assert.equal(statSync(registryFile).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(registryFile, 'utf8')) as {
      schema: number;
      connectors: Array<Record<string, unknown>>;
    };
    assert.equal(stored.schema, 3);
    assert.deepEqual(
      stored.connectors.map((entry) => [
        entry['id'],
        entry['kind'],
        entry['priority'],
        entry['approval'],
        entry['approvalQuorum'],
        entry['approvalApprovers'],
        entry['approvalGroups'],
        entry['approvalTtlMs'],
      ]),
      [
        ['s3-plain', 's3', 200, 'none', null, null, null, null],
        ['s3-persisted', 's3', 50, 'required', 1, ['ops@platform'], null, 60000],
      ],
    );

    const pendingBeforeRestart = await call(
      app.base,
      'POST',
      '/connectors/s3-persisted/push',
      { items: [{ key: 'kv/before-restart', body: 'before-body' }], reason: 'requested before restart' },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(pendingBeforeRestart.status, 202, pendingBeforeRestart.text);
    const pendingApproval = (
      pendingBeforeRestart.json?.['results'] as {
        approval: { approvalId: string; quorum: number; state: string; expiresAt: number; requestedAt: number };
      }
    ).approval;
    assert.equal(pendingApproval.quorum, 1);
    assert.equal(pendingApproval.expiresAt - pendingApproval.requestedAt, 60000);
    assert.equal(protocol.requests.length, 0);

    await app.close();
    app = await startServerAt(dir, config);
    const listed = await call(app.base, 'GET', '/admin/connectors');
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(
      (listed.json?.['results'] as { connectors: unknown[] }).connectors,
      [
        {
          id: 's3-plain',
          kind: 's3',
          location: 's3://plain-bucket',
          credentialsRef: 'aws://default',
          priority: 200,
          approval: 'none',
          approvalQuorum: null,
          approvalApprovers: null,
          approvalGroups: null,
          approvalTtlMs: null,
          capabilities: ['batch-read', 'batch-write'],
        },
        {
          id: 's3-persisted',
          kind: 's3',
          location: 's3://persisted-bucket',
          credentialsRef: 'aws://default',
          priority: 50,
          approval: 'required',
          approvalQuorum: 1,
          approvalApprovers: ['ops@platform'],
          approvalGroups: null,
          approvalTtlMs: 60000,
          capabilities: ['batch-read', 'batch-write'],
        },
      ],
    );
    const duplicate = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-persisted',
      kind: 's3',
      location: 's3://duplicate-bucket',
    });
    assert.equal(duplicate.status, 409, duplicate.text);
    assert.equal(duplicate.json?.['code'], 'E_AWS_CONNECTOR_CONFLICT');

    const resumedDenied = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${pendingApproval.approvalId}/approve`,
      {},
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(resumedDenied.status, 403, resumedDenied.text);
    const resumed = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${pendingApproval.approvalId}/approve`,
      { reason: 'approved after restart' },
      { 'x-novadb-principal': 'ops@platform' },
    );
    assert.equal(resumed.status, 200, resumed.text);
    assert.equal(
      (resumed.json?.['results'] as { approval: { state: string } }).approval.state,
      'completed',
    );
    assert.equal(protocol.requests.length, 1);
    assert.equal(protocol.requests[0]?.method, 'PUT');
    assert.equal(protocol.requests[0]?.url, '/persisted-bucket/kv/before-restart');
    assert.equal(protocol.requests[0]?.body, 'before-body');
    assert.match(protocol.requests[0]?.authorization ?? '', /^AWS4-HMAC-SHA256/);

    const requested = await call(
      app.base,
      'POST',
      '/connectors/s3-persisted/push',
      { items: [{ key: 'kv/restored', body: 'restored-body' }], reason: 'after restart' },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(requested.status, 202, requested.text);
    const approval = (
      requested.json?.['results'] as { approval: { approvalId: string; quorum: number; state: string } }
    ).approval;
    assert.equal(approval.quorum, 1);
    assert.equal(approval.state, 'pending');
    const approved = await call(
      app.base,
      'POST',
      `/aws/push-approvals/${approval.approvalId}/approve`,
      { reason: 'restored policy' },
      { 'x-novadb-principal': 'ops@platform' },
    );
    assert.equal(approved.status, 200, approved.text);
    assert.equal(
      (approved.json?.['results'] as { approval: { state: string } }).approval.state,
      'completed',
    );
    assert.equal(protocol.requests.length, 2);
    assert.equal(protocol.requests[1]?.url, '/persisted-bucket/kv/restored');
    assert.equal(protocol.requests[1]?.body, 'restored-body');

    const plainPull = await call(
      app.base,
      'POST',
      '/connectors/s3-plain/pull',
      { query: { key: 'kv/any' } },
    );
    assert.equal(plainPull.status, 200, plainPull.text);
    assert.equal(protocol.requests.length, 3);
    const verify = await call(app.base, 'GET', '/aws/push-approvals/audit/verify');
    assert.equal(verify.status, 200, verify.text);
    assert.equal(
      (verify.json?.['results'] as { verification: { valid: boolean } }).verification.valid,
      true,
    );

    await app.close();
    writeFileSync(registryFile, '{broken', 'utf8');
    app = await startServerAt(dir, config);
    const cleared = await call(app.base, 'GET', '/admin/connectors');
    assert.equal(cleared.status, 200, cleared.text);
    assert.deepEqual((cleared.json?.['results'] as { connectors: unknown[] }).connectors, []);
    const orphanPush = await call(
      app.base,
      'POST',
      '/connectors/s3-persisted/push',
      { items: [{ key: 'kv/orphan', body: 'orphan' }] },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(orphanPush.status, 404, orphanPush.text);
    assert.equal(orphanPush.json?.['code'], 'E_AWS_CONNECTOR_NOT_FOUND');
    const reRegistered = await call(app.base, 'POST', '/admin/connectors', {
      id: 's3-fresh',
      kind: 's3',
      location: 's3://fresh-bucket',
    });
    assert.equal(reRegistered.status, 200, reRegistered.text);
    assert.deepEqual(
      (JSON.parse(readFileSync(registryFile, 'utf8')) as { connectors: Array<{ id: string }> }).connectors.map(
        (entry) => entry.id,
      ),
      ['s3-fresh'],
    );

    await app.close();
    writeFileSync(
      registryFile,
      JSON.stringify({
        schema: 1,
        connectors: [
          {
            id: 's3-kept',
            kind: 's3',
            location: 's3://kept-bucket',
            credentialsRef: 'aws://default',
            priority: 100,
            approval: 'none',
            approvalQuorum: null,
            approvalApprovers: null,
            approvalTtlMs: null,
          },
          { id: 'broken', kind: 's3', location: 'nope' },
          {
            id: 's3-kept',
            kind: 's3',
            location: 's3://duplicate-bucket',
            credentialsRef: 'aws://default',
            priority: 100,
            approval: 'none',
            approvalQuorum: null,
            approvalApprovers: null,
            approvalTtlMs: null,
          },
        ],
      }),
      'utf8',
    );
    app = await startServerAt(dir, config);
    const partial = await call(app.base, 'GET', '/admin/connectors');
    assert.equal(partial.status, 200, partial.text);
    assert.deepEqual(
      (partial.json?.['results'] as { connectors: Array<{ id: string; location: string }> }).connectors.map(
        (entry) => [entry.id, entry.location],
      ),
      [['s3-kept', 's3://kept-bucket']],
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

test('aws connector registry store appends the immutable audit archive and anchor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-store-archive-'));
  try {
    const filePath = join(dir, 'state', AWS_CONNECTOR_REGISTRY_FILE);
    const store = new AwsConnectorRegistryStore({ filePath });
    const registry = createAwsConnectorRegistry({ now: () => 1000 });
    registry.register({ id: 'lake', kind: 's3', location: 's3://acme-lake' });
    const first = registry.snapshot();
    assert.equal(first.audit.entries.length, 1);
    store.save(first);
    const archivePath = join(dir, 'state', AWS_CONNECTOR_AUDIT_ARCHIVE_FILE);
    const anchorPath = join(dir, 'state', AWS_CONNECTOR_AUDIT_ANCHOR_FILE);
    assert.equal(statSync(archivePath).mode & 0o777, 0o600);
    assert.equal(statSync(anchorPath).mode & 0o777, 0o600);
    const firstLines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(firstLines.length, 1);
    assert.deepEqual(JSON.parse(firstLines[0]!), first.audit.entries[0]);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 1,
      hash: first.audit.entries[0]!.hash,
    });

    registry.update('lake', { id: 'lake', kind: 's3', location: 's3://acme-lake-next' });
    const second = registry.snapshot();
    store.save(second);
    const secondLines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(secondLines.length, 2);
    assert.deepEqual(JSON.parse(secondLines[1]!), second.audit.entries[1]);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 2,
      hash: second.audit.entries[1]!.hash,
    });

    const restarted = new AwsConnectorRegistryStore({ filePath });
    restarted.save(second);
    assert.equal(readFileSync(archivePath, 'utf8').trimEnd().split('\n').length, 2);

    const customStore = new AwsConnectorRegistryStore({
      filePath: join(dir, 'other.json'),
      archiveFilePath: join(dir, 'custom', 'audit.jsonl'),
      anchorFilePath: join(dir, 'custom', 'audit.anchor.json'),
    });
    customStore.save(second);
    assert.equal(existsSync(join(dir, 'custom', 'audit.jsonl')), true);
    assert.equal(existsSync(join(dir, 'custom', 'audit.anchor.json')), true);

    const noArchive = new AwsConnectorRegistryStore({
      filePath: join(dir, 'plain.json'),
      archiveFilePath: null,
    });
    noArchive.save(second);
    assert.equal(existsSync(join(dir, AWS_CONNECTOR_AUDIT_ARCHIVE_FILE)), false);
    const noAnchor = new AwsConnectorRegistryStore({
      filePath: join(dir, 'plain-anchor.json'),
      anchorFilePath: null,
    });
    noAnchor.save(second);
    assert.equal(existsSync(join(dir, AWS_CONNECTOR_AUDIT_ANCHOR_FILE)), false);

    const directoryTarget = join(dir, 'target-dir');
    mkdirSync(directoryTarget, { recursive: true });
    const failedSave = new AwsConnectorRegistryStore({
      filePath: directoryTarget,
      archiveFilePath: join(dir, 'failed', 'audit.jsonl'),
      anchorFilePath: join(dir, 'failed', 'audit.anchor.json'),
    });
    failedSave.save(second);
    assert.equal(existsSync(join(dir, 'failed', 'audit.jsonl')), false);

    const memory = new AwsConnectorRegistryStore();
    memory.save(second);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('aws connectors audit route and archive continue across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-aws-http-audit-'));
  let first: TestServer | null = null;
  let second: TestServer | null = null;
  try {
    first = await startServerAt(dir, { aws: { region: 'us-east-1' } });
    const created = await call(first.base, 'POST', '/admin/connectors', {
      id: 'lake',
      kind: 's3',
      location: 's3://acme-lake',
    });
    assert.equal(created.status, 200, created.text);
    const updated = await call(first.base, 'PUT', '/admin/connectors/lake', {
      kind: 's3',
      location: 's3://acme-lake-next',
    });
    assert.equal(updated.status, 200, updated.text);
    const added = await call(first.base, 'POST', '/admin/connectors', {
      id: 'events',
      kind: 'sqs',
      location: 'https://sqs.us-east-1.amazonaws.com/123456789012/events',
    });
    assert.equal(added.status, 200, added.text);
    assert.equal((await call(first.base, 'DELETE', '/admin/connectors/events')).status, 200);

    const listed = await call(first.base, 'GET', '/admin/connectors/audit?action=update');
    const audit = (listed.json?.['results'] as { audit: { entries: Array<Record<string, unknown>>; matched: number } }).audit;
    assert.equal(audit.matched, 1);
    assert.equal(audit.entries[0]!['action'], 'update');
    assert.equal(audit.entries[0]!['connectorId'], 'lake');

    const jsonl = await call(first.base, 'GET', '/admin/connectors/audit?format=jsonl');
    assert.equal(jsonl.status, 200);
    assert.equal(jsonl.json, null);
    assert.equal(jsonl.text.trimEnd().split('\n').length, 4);
    assert.match(jsonl.text.trimEnd().split('\n')[0] ?? '', /"seq":1/);
    const verified = await call(first.base, 'GET', '/admin/connectors/audit/verify');
    const verification = (verified.json?.['results'] as { verification: { valid: boolean; checked: number } }).verification;
    assert.equal(verification.valid, true);
    assert.equal(verification.checked, 4);
    await first.close();
    first = null;

    second = await startServerAt(dir, { aws: { region: 'us-east-1' } });
    const restored = await call(second.base, 'GET', '/admin/connectors/audit');
    const restoredAudit = (restored.json?.['results'] as { audit: { matched: number; head: { seq: number } } }).audit;
    assert.equal(restoredAudit.matched, 4);
    assert.equal(restoredAudit.head.seq, 4);
    const recreated = await call(second.base, 'POST', '/admin/connectors', {
      id: 'events',
      kind: 'sqs',
      location: 'https://sqs.us-east-1.amazonaws.com/123456789012/events',
    });
    assert.equal(recreated.status, 200, recreated.text);
    const continued = await call(second.base, 'GET', '/admin/connectors/audit');
    const continuedAudit = (
      continued.json?.['results'] as {
        audit: { matched: number; head: { seq: number; hash: string } };
      }
    ).audit;
    assert.equal(continuedAudit.matched, 5);
    assert.equal(continuedAudit.head.seq, 5);
    const archiveLines = readFileSync(join(dir, AWS_CONNECTOR_AUDIT_ARCHIVE_FILE), 'utf8')
      .trimEnd()
      .split('\n');
    assert.equal(archiveLines.length, 5);
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, AWS_CONNECTOR_AUDIT_ANCHOR_FILE), 'utf8')),
      { schema: 1, seq: 5, hash: continuedAudit.head.hash },
    );
    const verifiedAgain = await call(second.base, 'GET', '/admin/connectors/audit/verify');
    assert.equal(
      (verifiedAgain.json?.['results'] as { verification: { valid: boolean } }).verification.valid,
      true,
    );
    await second.close();
    second = null;
  } finally {
    if (first !== null) await first.close();
    if (second !== null) await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
