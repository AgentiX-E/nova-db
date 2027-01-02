import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import {
  createNovaServer,
  type NovaServer,
  type NovaServerOptions,
} from '../src/http/server.ts';
import {
  observeAwsConnectorPlane,
  observeAwsConnectorPlaneFiles,
} from '../src/http/workbench-aws-connectors.ts';
import { AwsConnectorRegistryStore } from '../src/http/aws-connector-registry.ts';
import { AwsConnectorPushApprovalStore } from '../src/http/aws-connector-approvals.ts';
import {
  createAwsConnectorRegistry,
  createAwsPushApprovals,
} from '@agentix-e/novadb-extension-aws';

interface RunningServer {
  readonly base: string;
  readonly server: NovaServer;
  close(): Promise<void>;
}

async function startServer(
  dataDir: string,
  options: NovaServerOptions = {},
  extra: Record<string, unknown> = {},
): Promise<RunningServer> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...extra,
  });
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

interface S3ProtocolServer {
  readonly base: string;
  readonly requests: Array<{ method: string; url: string; authorization: string; body: string }>;
  close(): Promise<void>;
}

async function startS3ProtocolServer(): Promise<S3ProtocolServer> {
  const requests: S3ProtocolServer['requests'] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method ?? '',
        url: (req.url ?? '/').split('?')[0] ?? '/',
        authorization: String(req.headers['authorization'] ?? ''),
        body,
      });
      res.writeHead(200, { etag: '"etag-quorum"' });
      res.end();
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

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
    text,
  };
}

test('observeAwsConnectorPlane projects live registry and ledger state', () => {
  assert.equal(observeAwsConnectorPlane({ registry: null, approvals: null }), null);

  const registry = createAwsConnectorRegistry();
  registry.register({
    id: 'orders-bucket',
    kind: 's3',
    location: 's3://orders-bucket',
    credentialsRef: 'aws://default',
    priority: 100,
    approval: 'required',
    approvalQuorum: 2,
    approvalApprovers: ['ops@platform', 'sre@platform'],
    approvalTtlMs: 60000,
  });
  const registryOnly = observeAwsConnectorPlane({ registry, approvals: null });
  assert.ok(registryOnly !== null);
  assert.deepEqual(registryOnly.connectors, [
    {
      id: 'orders-bucket',
      kind: 's3',
      location: 's3://orders-bucket',
      credentialsRef: 'aws://default',
      priority: 100,
      approval: 'required',
      approvalQuorum: 2,
      approvalApprovers: ['ops@platform', 'sre@platform'],
      approvalGroups: null,
      approvalTtlMs: 60000,
      capabilities: ['batch-read', 'batch-write'],
    },
  ]);
  assert.deepEqual(registryOnly.approvals, []);
  assert.equal(registryOnly.connectorAudit.entries, 1);
  assert.equal(registryOnly.connectorAudit.head?.seq, 1);
  assert.match(registryOnly.connectorAudit.head?.hash ?? '', /^[0-9a-f]{64}$/);
  assert.equal(registryOnly.connectorAudit.anchor, null);
  assert.equal(registryOnly.connectorAudit.valid, true);
  assert.equal(registryOnly.connectorEntries.length, 1);
  assert.deepEqual(
    {
      seq: registryOnly.connectorEntries[0]!.seq,
      action: registryOnly.connectorEntries[0]!.action,
      connectorId: registryOnly.connectorEntries[0]!.connectorId,
      connectorKind: registryOnly.connectorEntries[0]!.connectorKind,
    },
    { seq: 1, action: 'register', connectorId: 'orders-bucket', connectorKind: 's3' },
  );
  assert.match(registryOnly.connectorEntries[0]!.digest, /^[0-9a-f]{64}$/);
  assert.match(registryOnly.connectorEntries[0]!.hash, /^[0-9a-f]{64}$/);
  assert.equal('prev' in registryOnly.connectorEntries[0]!, false);

  // A trimmed audit log keeps a non-null prefix anchor.
  const trimmed = createAwsConnectorRegistry({ auditCapacity: 1 });
  trimmed.register({ id: 'one', kind: 's3', location: 's3://one' });
  trimmed.register({ id: 'two', kind: 's3', location: 's3://two' });
  const trimmedPlane = observeAwsConnectorPlane({ registry: trimmed, approvals: null });
  assert.ok(trimmedPlane !== null);
  assert.equal(trimmedPlane.connectorAudit.entries, 1);
  assert.equal(trimmedPlane.connectorAudit.anchor?.seq, 1);
  assert.match(trimmedPlane.connectorAudit.anchor?.hash ?? '', /^[0-9a-f]{64}$/);
  assert.equal(trimmedPlane.connectorAudit.head?.seq, 2);
  assert.deepEqual(
    trimmedPlane.connectorEntries.map((entry) => entry.seq),
    [2],
  );

  let clock = 1000;
  const ledger = createAwsPushApprovals({ now: () => clock });
  const request = (connectorId: string, connectorKind: 's3' | 'sqs', reason: string | null) => {
    clock += 10;
    return ledger.request({
      connectorId,
      connectorKind,
      requestedBy: 'bob@platform',
      reason,
      items: [{ key: 'a' }, { key: 'b' }],
    });
  };
  const completed = request('orders-bucket', 's3', 'rotate values');
  ledger.claim(completed.approvalId, 'alice@platform', 'looks good');
  ledger.complete(completed.approvalId, { applied: 2, degraded: true });
  const failed = request('orders-bucket', 's3', null);
  ledger.claim(failed.approvalId, 'alice@platform', null);
  ledger.fail(failed.approvalId, { code: 'E_AWS_CONNECTOR_FAILED', detail: 'service unavailable' });
  const rejected = request('orders-bucket', 's3', 'rollback');
  ledger.reject(rejected.approvalId, 'bob@platform', 'not needed');
  clock += 10;
  ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: null,
    items: [{ key: 'c' }],
  });

  const projected = observeAwsConnectorPlane({ registry: null, approvals: ledger });
  assert.ok(projected !== null);
  assert.deepEqual(projected.connectors, []);
  assert.deepEqual(projected.connectorAudit, {
    entries: 0,
    head: null,
    anchor: null,
    valid: true,
  });
  assert.deepEqual(projected.connectorEntries, []);
  assert.deepEqual(projected.approvals, [
    {
      approvalId: 'awspush-4',
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      state: 'pending',
      requestedBy: 'bob@platform',
      requestedAt: 1040,
      expiresAt: 86_401_040,
      quorum: 1,
      reason: null,
      decisionReason: null,
      groups: null,
      itemCount: 1,
      approvals: [],
      decidedBy: null,
      decidedAt: null,
      result: null,
      error: null,
      history: [{ event: 'requested', at: 1040, actor: 'bob@platform', reason: null }],
    },
    {
      approvalId: 'awspush-3',
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      state: 'rejected',
      requestedBy: 'bob@platform',
      requestedAt: 1030,
      expiresAt: 86_401_030,
      quorum: 1,
      reason: 'rollback',
      decisionReason: 'not needed',
      groups: null,
      itemCount: 2,
      approvals: [],
      decidedBy: 'bob@platform',
      decidedAt: 1030,
      result: null,
      error: null,
      history: [
        { event: 'requested', at: 1030, actor: 'bob@platform', reason: 'rollback' },
        { event: 'rejected', at: 1030, actor: 'bob@platform', reason: 'not needed' },
      ],
    },
    {
      approvalId: 'awspush-2',
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      state: 'failed',
      requestedBy: 'bob@platform',
      requestedAt: 1020,
      expiresAt: 86_401_020,
      quorum: 1,
      reason: null,
      decisionReason: null,
      groups: null,
      itemCount: 2,
      approvals: [{ actor: 'alice@platform', at: 1020, reason: null }],
      decidedBy: 'alice@platform',
      decidedAt: 1020,
      result: null,
      error: { code: 'E_AWS_CONNECTOR_FAILED', detail: 'service unavailable' },
      history: [
        { event: 'requested', at: 1020, actor: 'bob@platform', reason: null },
        { event: 'approved', at: 1020, actor: 'alice@platform', reason: null },
        {
          event: 'failed',
          at: 1020,
          actor: 'alice@platform',
          reason: 'E_AWS_CONNECTOR_FAILED',
        },
      ],
    },
    {
      approvalId: 'awspush-1',
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      state: 'completed',
      requestedBy: 'bob@platform',
      requestedAt: 1010,
      expiresAt: 86_401_010,
      quorum: 1,
      reason: 'rotate values',
      decisionReason: 'looks good',
      groups: null,
      itemCount: 2,
      approvals: [{ actor: 'alice@platform', at: 1010, reason: 'looks good' }],
      decidedBy: 'alice@platform',
      decidedAt: 1010,
      result: { applied: 2, degraded: true },
      error: null,
      history: [
        { event: 'requested', at: 1010, actor: 'bob@platform', reason: 'rotate values' },
        { event: 'approved', at: 1010, actor: 'alice@platform', reason: 'looks good' },
        { event: 'completed', at: 1010, actor: 'alice@platform', reason: null },
      ],
    },
  ]);
  for (const approval of projected.approvals) {
    assert.equal('items' in approval, false);
  }
  assert.deepEqual(registryOnly.audit, { entries: 0, head: null, anchor: null, valid: true });
  assert.deepEqual(projected.audit, {
    entries: 9,
    head: ledger.audit().head,
    anchor: null,
    valid: true,
  });
  assert.equal(projected.audit.head?.seq, 9);
  assert.match(projected.audit.head?.digest ?? '', /^[0-9a-f]{64}$/);
});

test('workbench observes real AWS connectors and push approvals across a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-http-'));
  let running = await startServer(dataDir);
  try {
    for (const connector of [
      {
        id: 'orders-bucket',
        kind: 's3',
        location: 's3://orders-bucket',
        approval: 'required',
      },
      {
        id: 'events-bucket',
        kind: 's3',
        location: 's3://events-bucket',
        priority: 250,
      },
    ]) {
      const registered = await call(running.base, 'POST', '/admin/connectors', connector);
      assert.equal(registered.status, 200, registered.text);
    }

    const pending = await call(
      running.base,
      'POST',
      '/connectors/orders-bucket/push',
      { items: [{ key: 'kv/a', body: 'a-payload' }], reason: 'rotate values' },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(pending.status, 202, pending.text);
    const pendingApproval = (
      pending.body.results as { approval: { approvalId: string; state: string } }
    ).approval;
    assert.equal(pendingApproval.state, 'pending');

    const second = await call(
      running.base,
      'POST',
      '/connectors/orders-bucket/push',
      { items: [{ key: 'kv/b', body: 'b-payload' }, { key: 'kv/c', body: 'c-payload' }] },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(second.status, 202, second.text);
    const secondApproval = (
      second.body.results as { approval: { approvalId: string } }
    ).approval;
    const rejected = await call(
      running.base,
      'POST',
      `/aws/push-approvals/${secondApproval.approvalId}/reject`,
      { reason: 'not needed' },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(rejected.status, 200, rejected.text);

    const connectors = await call(running.base, 'GET', '/workbench/aws/connectors');
    assert.equal(connectors.status, 200, connectors.text);
    const connectorResults = connectors.body.results as {
      available: boolean;
      connectors: Record<string, unknown>[];
      audit: {
        entries: number;
        head: { seq: number; digest: string } | null;
        anchor: { seq: number; digest: string } | null;
        valid: boolean;
      };
      connectorAudit: {
        entries: number;
        head: { seq: number; hash: string } | null;
        anchor: { seq: number; hash: string } | null;
        valid: boolean;
      };
    };
    assert.equal(connectorResults.available, true);
    assert.equal(connectorResults.audit.valid, true);
    assert.equal(connectorResults.audit.entries, 3);
    assert.equal(connectorResults.audit.head?.seq, 3);
    assert.match(connectorResults.audit.head?.digest ?? '', /^[0-9a-f]{64}$/);
    assert.equal(connectorResults.audit.anchor, null);
    const connectorAudit = connectorResults.connectorAudit;
    assert.equal(connectorAudit.entries, 2);
    assert.equal(connectorAudit.head?.seq, 2);
    assert.match(connectorAudit.head?.hash ?? '', /^[0-9a-f]{64}$/);
    assert.equal(connectorAudit.anchor, null);
    assert.equal(connectorAudit.valid, true);
    assert.deepEqual(
      connectorResults.connectors.map((entry) => [
        entry.id,
        entry.kind,
        entry.location,
        entry.approval,
        entry.capabilities,
      ]),
      [
        ['events-bucket', 's3', 's3://events-bucket', 'none', ['batch-read', 'batch-write']],
        ['orders-bucket', 's3', 's3://orders-bucket', 'required', ['batch-read', 'batch-write']],
      ],
    );

    const auditHistory = await call(running.base, 'GET', '/workbench/aws/connector-audit');
    assert.equal(auditHistory.status, 200, auditHistory.text);
    const auditResults = auditHistory.body.results as {
      available: boolean;
      entries: Record<string, unknown>[];
      matched: number;
      nextAfter: number | null;
    };
    assert.equal(auditResults.available, true);
    assert.equal(auditResults.matched, 2);
    assert.equal(auditResults.nextAfter, null);
    assert.deepEqual(
      auditResults.entries.map((entry) => [
        entry['seq'],
        entry['action'],
        entry['connectorId'],
        entry['connectorKind'],
      ]),
      [
        [1, 'register', 'orders-bucket', 's3'],
        [2, 'register', 'events-bucket', 's3'],
      ],
    );
    assert.match(String(auditResults.entries[0]?.['digest'] ?? ''), /^[0-9a-f]{64}$/);
    assert.match(String(auditResults.entries[0]?.['hash'] ?? ''), /^[0-9a-f]{64}$/);
    assert.equal('prev' in (auditResults.entries[0] ?? {}), false);
    const pagedAudit = await call(
      running.base,
      'GET',
      '/workbench/aws/connector-audit?after=1&limit=1',
    );
    assert.equal(pagedAudit.status, 200, pagedAudit.text);
    const pagedResults = pagedAudit.body.results as {
      entries: Record<string, unknown>[];
      matched: number;
      nextAfter: number | null;
    };
    assert.deepEqual(
      pagedResults.entries.map((entry) => entry['seq']),
      [2],
    );
    assert.equal(pagedResults.matched, 1);
    assert.equal(pagedResults.nextAfter, null);
    const filteredAudit = await call(
      running.base,
      'GET',
      '/workbench/aws/connector-audit?action=register&connectorId=events-bucket',
    );
    assert.equal(filteredAudit.status, 200, filteredAudit.text);
    assert.deepEqual(
      (filteredAudit.body.results as { entries: Record<string, unknown>[] }).entries.map(
        (entry) => entry['connectorId'],
      ),
      ['events-bucket'],
    );
    const badAuditQuery = await call(
      running.base,
      'GET',
      '/workbench/aws/connector-audit?action=delete',
    );
    assert.equal(badAuditQuery.status, 422, badAuditQuery.text);
    const unknownAuditQuery = await call(
      running.base,
      'GET',
      '/workbench/aws/connector-audit?extra=1',
    );
    assert.equal(unknownAuditQuery.status, 400, unknownAuditQuery.text);

    const approvals = await call(running.base, 'GET', '/workbench/aws/push-approvals');
    assert.equal(approvals.status, 200, approvals.text);
    const approvalResults = approvals.body.results as {
      available: boolean;
      approvals: Record<string, unknown>[];
      counts: Record<string, number>;
    };
    assert.equal(approvalResults.available, true);
    assert.deepEqual(
      approvalResults.approvals.map((entry) => [
        entry.approvalId,
        entry.state,
        entry.itemCount,
        entry.requestedBy,
        entry.reason,
      ]),
      [
        [secondApproval.approvalId, 'rejected', 2, 'bob@platform', null],
        [pendingApproval.approvalId, 'pending', 1, 'bob@platform', 'rotate values'],
      ],
    );
    assert.equal('items' in approvalResults.approvals[0]!, false);
    assert.deepEqual(approvalResults.counts, {
      pending: 1,
      approved: 0,
      completed: 0,
      failed: 0,
      rejected: 1,
      expired: 0,
      total: 2,
    });

    const pendingOnly = await call(
      running.base,
      'GET',
      '/workbench/aws/push-approvals?state=pending',
    );
    assert.deepEqual(
      (
        pendingOnly.body.results as { approvals: { approvalId: string }[] }
      ).approvals.map((entry) => entry.approvalId),
      [pendingApproval.approvalId],
    );
    const limited = await call(
      running.base,
      'GET',
      '/workbench/aws/push-approvals?connectorId=orders-bucket&limit=1',
    );
    const limitedResults = limited.body.results as {
      approvals: { approvalId: string }[];
      counts: Record<string, number>;
    };
    assert.deepEqual(
      limitedResults.approvals.map((entry) => entry.approvalId),
      [secondApproval.approvalId],
    );
    assert.deepEqual(limitedResults.counts, {
      pending: 1,
      approved: 0,
      completed: 0,
      failed: 0,
      rejected: 1,
      expired: 0,
      total: 2,
    });
    const otherConnector = await call(
      running.base,
      'GET',
      '/workbench/aws/push-approvals?connectorId=events-bucket',
    );
    const otherResults = otherConnector.body.results as {
      approvals: unknown[];
      counts: Record<string, number>;
    };
    assert.deepEqual(otherResults.approvals, []);
    assert.deepEqual(otherResults.counts, {
      pending: 0,
      approved: 0,
      completed: 0,
      failed: 0,
      rejected: 0,
      expired: 0,
      total: 0,
    });

    const badState = await call(
      running.base,
      'GET',
      '/workbench/aws/push-approvals?state=withdrawn',
    );
    assert.equal(badState.status, 422, badState.text);
    assert.equal(badState.body.code, 'E_VIEW_BAD_INPUT');
    const badLimit = await call(running.base, 'GET', '/workbench/aws/push-approvals?limit=0');
    assert.equal(badLimit.status, 422, badLimit.text);
    assert.equal(badLimit.body.code, 'E_VIEW_BAD_INPUT');
    const badKey = await call(running.base, 'GET', '/workbench/aws/push-approvals?extra=1');
    assert.equal(badKey.status, 400, badKey.text);
    assert.equal(badKey.body.code, 'E_VALIDATION_FAILED');
    const badConnectorQuery = await call(running.base, 'GET', '/workbench/aws/connectors?limit=1');
    assert.equal(badConnectorQuery.status, 400, badConnectorQuery.text);
    assert.equal(badConnectorQuery.body.code, 'E_VALIDATION_FAILED');

    const badDecisionBody = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${pendingApproval.approvalId}/approve`,
      { nope: true },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(badDecisionBody.status, 422, badDecisionBody.text);
    assert.equal(badDecisionBody.body.code, 'E_VIEW_BAD_INPUT');
    const decisionQuery = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${pendingApproval.approvalId}/approve?force=1`,
      {},
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(decisionQuery.status, 400, decisionQuery.text);
    assert.equal(decisionQuery.body.code, 'E_VALIDATION_FAILED');
    const selfDecision = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${pendingApproval.approvalId}/approve`,
      { reason: 'self' },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(selfDecision.status, 403, selfDecision.text);
    assert.equal(selfDecision.body.code, 'E_AWS_APPROVAL_FORBIDDEN');
    const missingDecision = await call(
      running.base,
      'POST',
      '/workbench/aws/push-approvals/awspush-999/reject',
      {},
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(missingDecision.status, 404, missingDecision.text);
    assert.equal(missingDecision.body.code, 'E_AWS_APPROVAL_NOT_FOUND');

    await running.close();
    running = await startServer(dataDir);

    const restarted = await call(running.base, 'GET', '/workbench/aws/push-approvals');
    assert.equal(restarted.status, 200, restarted.text);
    const restartedResults = restarted.body.results as {
      available: boolean;
      approvals: { approvalId: string; state: string }[];
      counts: Record<string, number>;
    };
    assert.equal(restartedResults.available, true);
    assert.deepEqual(
      restartedResults.approvals.map((entry) => [entry.approvalId, entry.state]),
      [
        [secondApproval.approvalId, 'rejected'],
        [pendingApproval.approvalId, 'pending'],
      ],
    );
    assert.equal(restartedResults.counts.pending, 1);
    assert.equal(restartedResults.counts.rejected, 1);

    const restartedConnectors = await call(running.base, 'GET', '/workbench/aws/connectors');
    assert.equal(restartedConnectors.status, 200, restartedConnectors.text);
    const restartedConnectorResults = restartedConnectors.body.results as {
      available: boolean;
      connectors: unknown[];
      audit: { entries: number; valid: boolean };
    };
    assert.equal(restartedConnectorResults.available, true);
    assert.deepEqual(restartedConnectorResults.connectors, connectorResults.connectors);
    assert.equal(restartedConnectorResults.audit.entries, 3);
    assert.equal(restartedConnectorResults.audit.valid, true);
  } finally {
    await running.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench aws decision routes enforce optional role gates and reject invalid roles', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-roles-'));
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  assert.throws(
    () => createNovaServer(config, { awsPushApprovalRoles: ['ops', 'ops'] }),
    (error: unknown) => error instanceof ConfigError && /duplicates/.test(error.message),
  );
  assert.throws(
    () => createNovaServer(config, { awsPushApprovalRoles: ['bad role'] }),
    (error: unknown) => error instanceof ConfigError && /printable/.test(error.message),
  );

  let running = await startServer(dataDir, { awsPushApprovalRoles: ['ops'] });
  try {
    const registered = await call(running.base, 'POST', '/admin/connectors', {
      id: 'gated-bucket',
      kind: 's3',
      location: 's3://gated-bucket',
      approval: 'required',
    });
    assert.equal(registered.status, 200, registered.text);
    const pending = await call(
      running.base,
      'POST',
      '/connectors/gated-bucket/push',
      { items: [{ key: 'gated/a', body: 'a' }] },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(pending.status, 202, pending.text);
    const approvalId = (pending.body.results as { approval: { approvalId: string } }).approval
      .approvalId;

    for (const decision of ['approve', 'reject']) {
      const denied = await call(
        running.base,
        'POST',
        `/workbench/aws/push-approvals/${approvalId}/${decision}`,
        {},
        { 'x-novadb-principal': 'alice@platform' },
      );
      assert.equal(denied.status, 403, denied.text);
      assert.equal(denied.body.code, 'E_VIEW_FORBIDDEN');
      const wrongRole = await call(
        running.base,
        'POST',
        `/workbench/aws/push-approvals/${approvalId}/${decision}`,
        {},
        { 'x-novadb-principal': 'alice@platform', 'x-novadb-roles': 'viewer' },
      );
      assert.equal(wrongRole.status, 403, wrongRole.text);
      assert.equal(wrongRole.body.code, 'E_VIEW_FORBIDDEN');
    }

    const selfWithRole = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${approvalId}/approve`,
      {},
      { 'x-novadb-principal': 'bob@platform', 'x-novadb-roles': 'ops' },
    );
    assert.equal(selfWithRole.status, 403, selfWithRole.text);
    assert.equal(selfWithRole.body.code, 'E_AWS_APPROVAL_FORBIDDEN');

    await running.close();
    running = await startServer(dataDir);
    const restarted = await call(running.base, 'GET', '/workbench/aws/push-approvals');
    const approvals = (
      restarted.body.results as { approvals: Array<{ approvalId: string; state: string }> }
    ).approvals;
    assert.deepEqual(
      approvals.map((entry) => [entry.approvalId, entry.state]),
      [[approvalId, 'pending']],
    );
  } finally {
    await running.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('aws push approvals expire after the configured ttl and the stream reports changes', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-ttl-'));
  let running = await startServer(dataDir, {}, { aws: { pushApprovalTtlMs: 1000 } });
  try {
    const registered = await call(running.base, 'POST', '/admin/connectors', {
      id: 'ttl-bucket',
      kind: 's3',
      location: 's3://ttl-bucket',
      approval: 'required',
    });
    assert.equal(registered.status, 200, registered.text);

    const controller = new AbortController();
    const streamResponse = await fetch(
      `${running.base}/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=10000&maxEvents=20`,
      { headers: { accept: 'text/event-stream' }, signal: controller.signal },
    );
    assert.equal(streamResponse.status, 200);
    assert.match(streamResponse.headers.get('content-type') ?? '', /^text\/event-stream/);
    const reader = streamResponse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const nextEvent = async (): Promise<{ event: string; data: string }> => {
      for (;;) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let event = 'message';
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
          }
          if (dataLines.length === 0) continue;
          return { event, data: dataLines.join('\n') };
        }
        const chunk = await reader.read();
        assert.equal(chunk.done, false, 'stream ended before the expected event');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };
    const ready = await nextEvent();
    assert.equal(ready.event, 'ready');
    const readyDigest = (JSON.parse(ready.data) as { digest: string }).digest;
    assert.match(readyDigest, /^[0-9a-f]{16}$/);

    const pending = await call(
      running.base,
      'POST',
      '/connectors/ttl-bucket/push',
      { items: [{ key: 'kv/a', body: 'a' }] },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(pending.status, 202, pending.text);
    const approval = (
      pending.body.results as {
        approval: {
          approvalId: string;
          expiresAt: number;
          requestedAt: number;
          history: Array<{ event: string }>;
        };
      }
    ).approval;
    assert.equal(approval.expiresAt, approval.requestedAt + 1000);
    assert.deepEqual(approval.history.map((entry) => entry.event), ['requested']);

    const change = await nextEvent();
    assert.equal(change.event, 'change');
    const changeDigest = (JSON.parse(change.data) as { digest: string }).digest;
    assert.notEqual(changeDigest, readyDigest);

    const early = await call(running.base, 'GET', '/workbench/aws/push-approvals');
    assert.equal(
      (early.body.results as { approvals: Array<{ state: string }> }).approvals[0]?.state,
      'pending',
    );

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1100);
    });
    const expired = await call(running.base, 'GET', '/workbench/aws/push-approvals');
    const expiredResults = expired.body.results as {
      approvals: Array<Record<string, unknown>>;
      counts: Record<string, number>;
    };
    const expiredApproval = expiredResults.approvals[0]!;
    assert.equal(expiredApproval['state'], 'expired');
    assert.equal(expiredApproval['decidedBy'], null);
    assert.equal(expiredApproval['decidedAt'], approval.expiresAt);
    assert.deepEqual(
      (expiredApproval['history'] as Array<{ event: string; actor: string | null }>).map(
        (entry) => [entry.event, entry.actor],
      ),
      [
        ['requested', 'bob@platform'],
        ['expired', null],
      ],
    );
    assert.equal(expiredResults.counts['expired'], 1);
    assert.equal(expiredResults.counts['pending'], 0);

    const expiredChange = await nextEvent();
    assert.equal(expiredChange.event, 'change');
    assert.notEqual((JSON.parse(expiredChange.data) as { digest: string }).digest, changeDigest);
    controller.abort();

    for (const decision of ['approve', 'reject']) {
      const denied = await call(
        running.base,
        'POST',
        `/workbench/aws/push-approvals/${approval.approvalId}/${decision}`,
        {},
        { 'x-novadb-principal': 'alice@platform' },
      );
      assert.equal(denied.status, 410, denied.text);
      assert.equal(denied.body.code, 'E_AWS_APPROVAL_EXPIRED');
    }

    await running.close();
    running = await startServer(dataDir, {}, { aws: { pushApprovalTtlMs: 1000 } });
    const restarted = await call(running.base, 'GET', '/workbench/aws/push-approvals');
    assert.deepEqual(
      (
        restarted.body.results as { approvals: Array<{ approvalId: string; state: string }> }
      ).approvals.map((entry) => [entry.approvalId, entry.state]),
      [[approval.approvalId, 'expired']],
    );
  } finally {
    await running.close();
    rmSync(dataDir, { recursive: true, force: true });
  }

  const disabledDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-disabled-'));
  const disabled = await startServer(disabledDir, {}, { extensions: { aws: false } });
  try {
    const stream = await fetch(`${disabled.base}/workbench/aws/connectors/stream`);
    const streamBody = (await stream.json()) as { code: string };
    assert.equal(stream.status, 503, JSON.stringify(streamBody));
    assert.equal(streamBody.code, 'E_VIEW_BACKEND_UNAVAILABLE');
    const approvals = await call(disabled.base, 'GET', '/workbench/aws/push-approvals');
    assert.equal((approvals.body.results as { available: boolean }).available, false);
  } finally {
    await disabled.close();
    rmSync(disabledDir, { recursive: true, force: true });
  }
});

test('workbench aws decisions require a quorum of allowlisted approvers', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIAQUORUM';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'quorum-secret';
  const protocol = await startS3ProtocolServer();
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-quorum-'));
  const aws = {
    region: 'us-east-1',
    endpoint: protocol.base,
    requestTimeoutMs: 3000,
    pushApprovalQuorum: 2,
    pushApprovers: ['alice@platform', 'bob@platform', 'carol@platform'],
  };
  let running = await startServer(dataDir, {}, { aws });
  try {
    const registered = await call(running.base, 'POST', '/admin/connectors', {
      id: 'quorum-bucket',
      kind: 's3',
      location: 's3://quorum-bucket',
      approval: 'required',
    });
    assert.equal(registered.status, 200, registered.text);
    const pushed = await call(
      running.base,
      'POST',
      '/connectors/quorum-bucket/push',
      { items: [{ key: 'kv/wb', body: 'wb-body' }], reason: 'quorum push' },
      { 'x-novadb-principal': 'dave@platform' },
    );
    assert.equal(pushed.status, 202, pushed.text);
    const approvalId = String(
      (pushed.body.results as { approval: { approvalId: string } }).approval.approvalId,
    );
    assert.equal(approvalId, 'awspush-1');

    const outsider = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${approvalId}/approve`,
      {},
      { 'x-novadb-principal': 'mallory@platform' },
    );
    assert.equal(outsider.status, 403, outsider.text);
    assert.equal(outsider.body.code, 'E_AWS_APPROVAL_FORBIDDEN');

    const first = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${approvalId}/approve`,
      { reason: 'first' },
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(first.status, 200, first.text);
    const firstApproval = (first.body.results as { approval: Record<string, unknown> }).approval;
    assert.equal(firstApproval['state'], 'pending');
    assert.equal(firstApproval['quorum'], 2);
    assert.equal(firstApproval['decidedBy'], null);
    assert.deepEqual(
      (firstApproval['approvals'] as Array<{ actor: string }>).map((grant) => grant.actor),
      ['alice@platform'],
    );
    assert.equal(protocol.requests.length, 0);

    const projected = await call(running.base, 'GET', '/workbench/aws/push-approvals');
    const projection = projected.body.results as {
      approvals: Array<Record<string, unknown>>;
      counts: Record<string, number>;
    };
    assert.equal(projection.approvals[0]?.['quorum'], 2);
    assert.equal((projection.approvals[0]?.['approvals'] as unknown[]).length, 1);
    assert.equal(projection.counts['pending'], 1);

    const duplicate = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${approvalId}/approve`,
      {},
      { 'x-novadb-principal': 'alice@platform' },
    );
    assert.equal(duplicate.status, 409, duplicate.text);
    assert.equal(duplicate.body.code, 'E_AWS_APPROVAL_CONFLICT');

    await running.close();
    running = await startServer(dataDir, {}, { aws });
    const restoredConnector = await call(running.base, 'GET', '/workbench/aws/connectors');
    assert.equal(restoredConnector.status, 200, restoredConnector.text);
    const restoredProjects = (
      restoredConnector.body.results as { connectors: Array<Record<string, unknown>> }
    ).connectors;
    assert.deepEqual(
      restoredProjects.map((entry) => [entry.id, entry.approval, entry.approvalQuorum]),
      [['quorum-bucket', 'required', null]],
    );
    const afterRestart = await call(running.base, 'GET', '/workbench/aws/push-approvals');
    const restartedApproval = (
      afterRestart.body.results as { approvals: Array<Record<string, unknown>> }
    ).approvals[0]!;
    assert.equal(restartedApproval['state'], 'pending');
    assert.equal((restartedApproval['approvals'] as unknown[]).length, 1);

    const second = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${approvalId}/approve`,
      { reason: 'second' },
      { 'x-novadb-principal': 'bob@platform' },
    );
    assert.equal(second.status, 200, second.text);
    const completed = (second.body.results as { approval: Record<string, unknown> }).approval;
    assert.equal(completed['state'], 'completed');
    assert.equal(completed['decidedBy'], 'bob@platform');
    assert.deepEqual(completed['result'], { applied: 1, degraded: false });
    assert.deepEqual(
      (completed['approvals'] as Array<{ actor: string }>).map((grant) => grant.actor),
      ['alice@platform', 'bob@platform'],
    );
    assert.equal(protocol.requests.length, 1);
    assert.equal(protocol.requests[0]?.method, 'PUT');
    assert.equal(protocol.requests[0]?.url, '/quorum-bucket/kv/wb');
    assert.match(protocol.requests[0]?.authorization ?? '', /^AWS4-HMAC-SHA256 Credential=AKIAQUORUM\//);
    assert.equal(protocol.requests[0]?.body, 'wb-body');

    const rejectedPush = await call(
      running.base,
      'POST',
      '/connectors/quorum-bucket/push',
      { items: [{ key: 'kv/wb2', body: 'wb-body2' }] },
      { 'x-novadb-principal': 'dave@platform' },
    );
    assert.equal(rejectedPush.status, 202, rejectedPush.text);
    const rejectedId = String(
      (rejectedPush.body.results as { approval: { approvalId: string } }).approval.approvalId,
    );
    assert.equal(rejectedId, 'awspush-2');
    const rejected = await call(
      running.base,
      'POST',
      `/workbench/aws/push-approvals/${rejectedId}/reject`,
      { reason: 'no' },
      { 'x-novadb-principal': 'carol@platform' },
    );
    assert.equal(rejected.status, 200, rejected.text);
    const rejectedApproval = (rejected.body.results as { approval: Record<string, unknown> }).approval;
    assert.equal(rejectedApproval['state'], 'rejected');
    assert.equal(rejectedApproval['decidedBy'], 'carol@platform');
    assert.equal(protocol.requests.length, 1);
  } finally {
    await running.close();
    await protocol.close();
    rmSync(dataDir, { recursive: true, force: true });
    if (savedId === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = savedId;
    if (savedSecret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = savedSecret;
  }
});

test('observeAwsConnectorPlaneFiles reads the shared durable plane across writers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-files-'));
  try {
    const nested = join(dir, 'nested');
    const registryFile = join(nested, 'aws-connectors.json');
    const approvalFile = join(nested, 'aws-connector-approvals.json');
    assert.deepEqual(observeAwsConnectorPlaneFiles({ registryFile, approvalFile }), {
      connectors: [],
      approvals: [],
      audit: { entries: 0, head: null, anchor: null, valid: true },
      connectorAudit: { entries: 0, head: null, anchor: null, valid: true },
      connectorEntries: [],
    });

    // Malformed files read as empty surfaces instead of failing the observation.
    mkdirSync(nested, { recursive: true });
    writeFileSync(registryFile, 'not json', 'utf8');
    writeFileSync(approvalFile, '[]', 'utf8');
    const malformed = observeAwsConnectorPlaneFiles({ registryFile, approvalFile });
    assert.deepEqual(malformed.connectors, []);
    assert.deepEqual(malformed.approvals, []);
    assert.deepEqual(malformed.audit, { entries: 0, head: null, anchor: null, valid: true });
    assert.deepEqual(malformed.connectorAudit, {
      entries: 0,
      head: null,
      anchor: null,
      valid: true,
    });
    assert.deepEqual(malformed.connectorEntries, []);

    // One writer persists a connector and a pending approval.
    const registryStore = new AwsConnectorRegistryStore({ filePath: registryFile });
    const registry = createAwsConnectorRegistry({
      snapshot: registryStore.load(),
      onChange: (snapshot) => {
        registryStore.save(snapshot);
      },
    });
    registry.register({
      id: 'orders-bucket',
      kind: 's3',
      location: 's3://orders-bucket',
      credentialsRef: 'aws://default',
      priority: 100,
      approval: 'required',
      approvalQuorum: 2,
      approvalApprovers: ['ops@platform', 'sre@platform'],
      approvalGroups: ['release-approvers'],
      approvalTtlMs: 60000,
    });
    let clock = 1000;
    const approvals = createAwsPushApprovals({
      now: () => clock,
      ttlMs: 60000,
      groups: [{ name: 'release-approvers', members: ['alice@platform', 'bob@platform'] }],
      onChange: (snapshot) => {
        writeFileSync(approvalFile, `${JSON.stringify(snapshot)}\n`, 'utf8');
      },
    });
    clock += 10;
    const pending = approvals.request({
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      requestedBy: 'bob@platform',
      reason: 'rotate',
      items: [{ key: 'a' }],
      groups: ['release-approvers'],
    });

    const observed = observeAwsConnectorPlaneFiles({
      registryFile,
      approvalFile,
      now: () => clock,
    });
    assert.deepEqual(
      observed.connectors.map((connector) => connector.id),
      ['orders-bucket'],
    );
    assert.equal(observed.connectors[0]?.approvalQuorum, 2);
    assert.deepEqual(
      observed.connectors[0]?.approvalApprovers,
      ['ops@platform', 'sre@platform'],
    );
    assert.deepEqual(observed.connectors[0]?.approvalGroups, ['release-approvers']);
    assert.equal(observed.approvals.length, 1);
    assert.deepEqual(observed.approvals[0]?.groups, ['release-approvers']);
    assert.equal(observed.approvals[0]?.approvalId, pending.approvalId);
    assert.equal(observed.approvals[0]?.state, 'pending');
    assert.equal(observed.approvals[0]?.quorum, 1);
    assert.equal(observed.audit.valid, true);
    assert.ok(observed.audit.head !== null);
    assert.ok(observed.audit.entries >= 1);
    assert.equal(observed.connectorAudit.entries, 1);
    assert.equal(observed.connectorAudit.head?.seq, 1);
    assert.equal(observed.connectorAudit.anchor, null);
    assert.equal(observed.connectorAudit.valid, true);
    assert.deepEqual(
      observed.connectorEntries.map((entry) => [
        entry.seq,
        entry.action,
        entry.connectorId,
        entry.connectorKind,
      ]),
      [[1, 'register', 'orders-bucket', 's3']],
    );
    assert.match(observed.connectorEntries[0]!.digest, /^[0-9a-f]{64}$/);
    assert.match(observed.connectorEntries[0]!.hash, /^[0-9a-f]{64}$/);

    // Once the approval lifetime elapsed the same file reads as expired.
    const expired = observeAwsConnectorPlaneFiles({
      registryFile,
      approvalFile,
      now: () => 1000 + 10 + 60001,
    });
    assert.equal(expired.approvals[0]?.state, 'expired');
    assert.equal(expired.approvals[0]?.decidedAt, 1000 + 10 + 60000);
    assert.equal(expired.approvals[0]?.history.at(-1)?.event, 'expired');

    // Another writer restores the persisted snapshot, claims the approval and saves it.
    clock = 2000;
    const second = createAwsPushApprovals({
      snapshot: JSON.parse(readFileSync(approvalFile, 'utf8')) as unknown,
      now: () => clock,
      onChange: (snapshot) => {
        writeFileSync(approvalFile, `${JSON.stringify(snapshot)}\n`, 'utf8');
      },
    });
    second.claim(pending.approvalId, 'ops@platform', 'approved');
    const observedAgain = observeAwsConnectorPlaneFiles({
      registryFile,
      approvalFile,
      now: () => clock,
    });
    assert.equal(observedAgain.approvals[0]?.approvalId, pending.approvalId);
    assert.equal(observedAgain.approvals.length, 1);
    // The stored claim is reported verbatim, not settled as interrupted.
    assert.equal(observedAgain.approvals[0]?.state, 'approved');
    assert.equal(observedAgain.approvals[0]?.error, null);

    // A restarting owner restores the claim as interrupted-failed and persists
    // that settlement with its next transition, which the observer then reads.
    const restarted = new AwsConnectorPushApprovalStore({
      filePath: approvalFile,
      now: () => clock,
    });
    assert.equal(restarted.get(pending.approvalId)?.state, 'failed');
    clock += 5;
    restarted.request({
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      requestedBy: 'carol@platform',
      reason: null,
      items: [{ key: 'b' }],
    });
    const observedSettled = observeAwsConnectorPlaneFiles({
      registryFile,
      approvalFile,
      now: () => clock,
    });
    assert.deepEqual(
      observedSettled.approvals.map((approval) => [approval.approvalId, approval.state]),
      [
        ['awspush-2', 'pending'],
        ['awspush-1', 'failed'],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
