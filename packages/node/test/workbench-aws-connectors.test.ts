import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import {
  createNovaServer,
  type NovaServer,
  type NovaServerOptions,
} from '../src/http/server.ts';
import { observeAwsConnectorPlane } from '../src/http/workbench-aws-connectors.ts';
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
): Promise<RunningServer> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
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
      capabilities: ['batch-read', 'batch-write'],
    },
  ]);
  assert.deepEqual(registryOnly.approvals, []);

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
  assert.deepEqual(projected.approvals, [
    {
      approvalId: 'awspush-4',
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      state: 'pending',
      requestedBy: 'bob@platform',
      requestedAt: 1040,
      reason: null,
      decisionReason: null,
      itemCount: 1,
      decidedBy: null,
      decidedAt: null,
      result: null,
      error: null,
    },
    {
      approvalId: 'awspush-3',
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      state: 'rejected',
      requestedBy: 'bob@platform',
      requestedAt: 1030,
      reason: 'rollback',
      decisionReason: 'not needed',
      itemCount: 2,
      decidedBy: 'bob@platform',
      decidedAt: 1030,
      result: null,
      error: null,
    },
    {
      approvalId: 'awspush-2',
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      state: 'failed',
      requestedBy: 'bob@platform',
      requestedAt: 1020,
      reason: null,
      decisionReason: null,
      itemCount: 2,
      decidedBy: 'alice@platform',
      decidedAt: 1020,
      result: null,
      error: { code: 'E_AWS_CONNECTOR_FAILED', detail: 'service unavailable' },
    },
    {
      approvalId: 'awspush-1',
      connectorId: 'orders-bucket',
      connectorKind: 's3',
      state: 'completed',
      requestedBy: 'bob@platform',
      requestedAt: 1010,
      reason: 'rotate values',
      decisionReason: 'looks good',
      itemCount: 2,
      decidedBy: 'alice@platform',
      decidedAt: 1010,
      result: { applied: 2, degraded: true },
      error: null,
    },
  ]);
  for (const approval of projected.approvals) {
    assert.equal('items' in approval, false);
  }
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
      { items: [{ key: 'kv/a' }], reason: 'rotate values' },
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
      { items: [{ key: 'kv/b' }, { key: 'kv/c' }] },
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
    };
    assert.equal(connectorResults.available, true);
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
    assert.deepEqual(
      (restartedConnectors.body.results as { connectors: unknown[] }).connectors,
      [],
    );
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
