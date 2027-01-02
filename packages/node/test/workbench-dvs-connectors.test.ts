import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnectorRegistry } from '@agentix-e/novadb-extension-dvs';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import {
  createNovaServer,
  type NovaServer,
  type NovaServerOptions,
} from '../src/http/server.ts';
import {
  DVS_CONNECTOR_REGISTRY_FILE,
  DvsConnectorRegistryStore,
} from '../src/http/dvs-connector-registry.ts';
import { DVS_DATA_PLANE_FILE, DvsDataPlaneStore } from '../src/http/dvs-data-plane.ts';
import {
  DVS_PULL_APPROVAL_FILE,
  DvsPullApprovalStore,
} from '../src/http/dvs-pull-approvals.ts';
import {
  WORKBENCH_DVS_APPROVAL_PROJECTION_LIMIT,
  observeDvsConnectorPlaneFiles,
  projectDvsPullApproval,
} from '../src/http/workbench-dvs-connectors.ts';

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

function resultsOf(result: { body: Record<string, unknown>; text: string }): Record<string, unknown> {
  const results = result.body['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results), result.text);
  return results as Record<string, unknown>;
}

async function seedPeer(peer: RunningServer): Promise<void> {
  const created = await call(peer.base, 'POST', '/tables', {
    tableName: 'orders',
    key: { partitionKey: 'id' },
  });
  assert.equal(created.status, 202, created.text);
  const first = await call(peer.base, 'PUT', '/tables/orders/items/a', { customer: 'ann', amount: 10 });
  assert.equal(first.status, 200, first.text);
  const second = await call(peer.base, 'PUT', '/tables/orders/items/b', { customer: 'bob', amount: 5 });
  assert.equal(second.status, 200, second.text);
}

test('workbench dvs projection reads durable files, redacts locations and reports audit chains', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-dvs-files-'));
  try {
    const registryFile = join(dir, DVS_CONNECTOR_REGISTRY_FILE);
    const approvalFile = join(dir, DVS_PULL_APPROVAL_FILE);

    const empty = observeDvsConnectorPlaneFiles({ registryFile, approvalFile });
    assert.deepEqual(empty, {
      connectors: [],
      connectorAudit: { entries: 0, head: null, anchor: null, valid: true },
      connectorEntries: [],
      approvals: [],
      audit: { entries: 0, head: null, anchor: null, valid: true },
      usage: [],
      decisions: [],
    });
    assert.equal(WORKBENCH_DVS_APPROVAL_PROJECTION_LIMIT, 128);

    const registryStore = new DvsConnectorRegistryStore({ filePath: registryFile });
    const registry = createConnectorRegistry({
      onChange: (snapshot) => registryStore.save(snapshot),
      now: () => 1000,
    });
    registry.register({
      id: 'orders-pg',
      kind: 'postgres',
      location: 'postgres://db:5432/orders',
      credentialsRef: 'vault://orders-pg',
      priority: 100,
      pullApproval: 'required',
      pullApprovalQuorum: 2,
      pullApprovalApprovers: ['alice@platform', 'bob@platform'],
      pullApprovalTtlMs: 60_000,
    });
    registry.register({
      id: 'peer-orders',
      kind: 'novadb',
      location: 'novadb://127.0.0.1:9000',
      priority: 250,
    });

    let clock = 1000;
    const approvalStore = new DvsPullApprovalStore({
      filePath: approvalFile,
      now: () => clock,
      ttlMs: 5000,
      quorum: 2,
      approvers: ['alice@platform', 'bob@platform'],
    });
    approvalStore.request({
      connectorId: 'orders-pg',
      connectorKind: 'postgres',
      table: 'orders',
      requestedBy: 'carol@platform',
      reason: 'monthly close',
    });
    clock = 1100;
    approvalStore.request({
      connectorId: 'orders-pg',
      connectorKind: 'postgres',
      table: 'audits',
      requestedBy: 'carol@platform',
      approvers: ['alice@platform', 'bob@platform'],
      quorum: 2,
    });
    approvalStore.approve('dvspull-2', 'alice@platform', 'first look');
    approvalStore.approve('dvspull-2', 'bob@platform');
    approvalStore.authorize('dvspull-2', 'orders-pg', 'audits', 'carol@platform');

    const plane = observeDvsConnectorPlaneFiles({ registryFile, approvalFile, now: () => clock });
    assert.deepEqual(plane.connectors, [
      {
        id: 'peer-orders',
        kind: 'novadb',
        location: '[redacted]',
        credentialsRef: null,
        priority: 250,
        pullApproval: 'none',
        pullApprovalQuorum: null,
        pullApprovalApprovers: null,
        pullApprovalTtlMs: null,
        capabilities: ['read'],
      },
      {
        id: 'orders-pg',
        kind: 'postgres',
        location: '[redacted]',
        credentialsRef: '[redacted]',
        priority: 100,
        pullApproval: 'required',
        pullApprovalQuorum: 2,
        pullApprovalApprovers: ['alice@platform', 'bob@platform'],
        pullApprovalTtlMs: 60_000,
        capabilities: ['read', 'write'],
      },
    ]);
    assert.equal(plane.connectorAudit.entries, 2);
    assert.equal(plane.connectorAudit.head?.seq, 2);
    assert.match(plane.connectorAudit.head?.hash ?? '', /^[0-9a-f]{64}$/);
    assert.equal(plane.connectorAudit.anchor, null);
    assert.equal(plane.connectorAudit.valid, true);
    assert.deepEqual(
      plane.connectorEntries.map((entry) => [
        entry.seq,
        entry.action,
        entry.connectorId,
        entry.connectorKind,
      ]),
      [
        [1, 'register', 'orders-pg', 'postgres'],
        [2, 'register', 'peer-orders', 'novadb'],
      ],
    );
    assert.match(plane.connectorEntries[0]!.digest, /^[0-9a-f]{64}$/);
    assert.match(plane.connectorEntries[0]!.hash, /^[0-9a-f]{64}$/);
    assert.equal('prev' in plane.connectorEntries[0]!, false);

    assert.equal(plane.approvals.length, 2);
    const consumed = plane.approvals[0]!;
    assert.equal(consumed.approvalId, 'dvspull-2');
    assert.equal(consumed.state, 'consumed');
    assert.equal(consumed.table, 'audits');
    assert.deepEqual(consumed.approvers, ['alice@platform', 'bob@platform']);
    assert.deepEqual(consumed.approvals, [
      { actor: 'alice@platform', at: 1100, reason: 'first look' },
      { actor: 'bob@platform', at: 1100, reason: null },
    ]);
    assert.equal(consumed.decidedBy, 'bob@platform');
    assert.equal(consumed.decidedAt, 1100);
    assert.equal(consumed.consumedAt, 1100);
    assert.deepEqual(
      consumed.history.map((entry) => entry.event),
      ['requested', 'approved', 'approved', 'consumed'],
    );
    const pending = plane.approvals[1]!;
    assert.equal(pending.approvalId, 'dvspull-1');
    assert.equal(pending.state, 'pending');
    assert.equal(pending.requestedAt, 1000);
    assert.equal(pending.reason, 'monthly close');
    assert.equal(pending.approvers, null);
    assert.equal(pending.decidedBy, null);
    assert.equal(pending.consumedAt, null);

    assert.equal(plane.audit.entries, 5);
    assert.equal(plane.audit.head?.seq, 5);
    assert.equal(plane.audit.anchor, null);
    assert.equal(plane.audit.valid, true);

    const projectedSingle = projectDvsPullApproval(
      approvalStore.get('dvspull-2')!,
    );
    assert.deepEqual(projectedSingle, plane.approvals[0]);

    const expiryDir = mkdtempSync(join(tmpdir(), 'novadb-wb-dvs-expiry-'));
    try {
      const expiryApprovals = new DvsPullApprovalStore({
        filePath: join(expiryDir, DVS_PULL_APPROVAL_FILE),
        now: () => 1000,
        ttlMs: 1000,
      });
      expiryApprovals.request({
        connectorId: 'orders-pg',
        connectorKind: 'postgres',
        table: 'orders',
        requestedBy: 'carol@platform',
      });
      const expiredPlane = observeDvsConnectorPlaneFiles({
        registryFile: join(expiryDir, DVS_CONNECTOR_REGISTRY_FILE),
        approvalFile: join(expiryDir, DVS_PULL_APPROVAL_FILE),
        now: () => 5000,
      });
      assert.equal(expiredPlane.approvals.length, 1);
      assert.equal(expiredPlane.approvals[0]?.state, 'expired');
      assert.equal(expiredPlane.approvals[0]?.decidedAt, 2000);
      assert.deepEqual(
        expiredPlane.approvals[0]?.history.map((entry) => entry.event),
        ['requested', 'expired'],
      );
      assert.equal(expiredPlane.audit.entries, 2);
      assert.equal(expiredPlane.audit.valid, true);
      assert.deepEqual(expiredPlane.connectorAudit, {
        entries: 0,
        head: null,
        anchor: null,
        valid: true,
      });
    } finally {
      rmSync(expiryDir, { recursive: true, force: true });
    }

    writeFileSync(registryFile, 'not json\n', 'utf8');
    writeFileSync(approvalFile, JSON.stringify({ schema: 99 }), 'utf8');
    const malformed = observeDvsConnectorPlaneFiles({ registryFile, approvalFile });
    assert.deepEqual(malformed.connectors, []);
    assert.deepEqual(malformed.connectorAudit, {
      entries: 0,
      head: null,
      anchor: null,
      valid: true,
    });
    assert.deepEqual(malformed.connectorEntries, []);
    assert.deepEqual(malformed.approvals, []);
    assert.deepEqual(malformed.usage, []);
    assert.deepEqual(malformed.decisions, []);
    assert.deepEqual(malformed.audit, {
      entries: 0,
      head: null,
      anchor: null,
      valid: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench dvs projection reads durable data-plane usage and decisions and tolerates bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-dvs-dataplane-'));
  try {
    const registryFile = join(dir, DVS_CONNECTOR_REGISTRY_FILE);
    const approvalFile = join(dir, DVS_PULL_APPROVAL_FILE);
    const dataPlaneFile = join(dir, DVS_DATA_PLANE_FILE);
    const store = new DvsDataPlaneStore({ filePath: dataPlaneFile });
    store.save({
      schema: 1,
      usage: [
        {
          connectorId: 'peer-orders',
          pull: 4,
          refusals: 1,
          lastDecisionId: 'dec-0123456789abcdef',
        },
      ],
      decisions: [
        {
          decisionId: 'dec-0123456789abcdef',
          operation: 'pull',
          connectorId: 'peer-orders',
          kind: 'novadb',
          table: 'orders',
          priority: 100,
        },
      ],
    });

    const plane = observeDvsConnectorPlaneFiles({ registryFile, approvalFile, dataPlaneFile });
    assert.deepEqual(plane.usage, [
      {
        connectorId: 'peer-orders',
        pull: 4,
        refusals: 1,
        lastDecisionId: 'dec-0123456789abcdef',
      },
    ]);
    assert.deepEqual(plane.decisions, [
      {
        decisionId: 'dec-0123456789abcdef',
        operation: 'pull',
        connectorId: 'peer-orders',
        kind: 'novadb',
        table: 'orders',
        priority: 100,
      },
    ]);

    const nullFile = observeDvsConnectorPlaneFiles({
      registryFile,
      approvalFile,
      dataPlaneFile: null,
    });
    assert.deepEqual(nullFile.usage, []);
    assert.deepEqual(nullFile.decisions, []);

    writeFileSync(dataPlaneFile, 'not json\n', 'utf8');
    const malformed = observeDvsConnectorPlaneFiles({ registryFile, approvalFile, dataPlaneFile });
    assert.deepEqual(malformed.usage, []);
    assert.deepEqual(malformed.decisions, []);

    writeFileSync(dataPlaneFile, JSON.stringify({ schema: 2 }), 'utf8');
    const wrongSchema = observeDvsConnectorPlaneFiles({
      registryFile,
      approvalFile,
      dataPlaneFile,
    });
    assert.deepEqual(wrongSchema.usage, []);
    assert.deepEqual(wrongSchema.decisions, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench dvs routes observe real HTTP connectors and pull approvals across a restart', async () => {
  const peer = await startServer(mkdtempSync(join(tmpdir(), 'novadb-wb-dvs-peer-')));
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-dvs-http-'));
  let running = await startServer(dataDir, { dvsPullApprovalRoles: ['ops'] });
  try {
    await seedPeer(peer);
    const peerPort = new URL(peer.base).port;
    const location = `novadb://127.0.0.1:${peerPort}`;
    const registered = await call(running.base, 'POST', '/control/connectors', {
      id: 'peer-orders',
      kind: 'novadb',
      location,
      credentialsRef: 'vault://peer-token',
      priority: 100,
      pullApproval: 'required',
      pullApprovalQuorum: 1,
      pullApprovalApprovers: ['bob'],
      pullApprovalTtlMs: 60_000,
    });
    assert.equal(registered.status, 200, registered.text);
    const second = await call(running.base, 'POST', '/control/connectors', {
      id: 'peer-audit',
      kind: 'novadb',
      location,
      priority: 200,
    });
    assert.equal(second.status, 200, second.text);

    const pending = await call(
      running.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders', reason: 'monthly close' },
      { 'x-novadb-principal': 'alice' },
    );
    assert.equal(pending.status, 202, pending.text);
    const pendingApproval = resultsOf(pending)['approval'] as Record<string, unknown>;
    assert.equal(pendingApproval['approvalId'], 'dvspull-1');
    assert.equal(pendingApproval['state'], 'pending');

    const rejectedPull = await call(
      running.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      { 'x-novadb-principal': 'bob' },
    );
    assert.equal(rejectedPull.status, 202, rejectedPull.text);
    assert.equal(
      (resultsOf(rejectedPull)['approval'] as Record<string, unknown>)['approvalId'],
      'dvspull-2',
    );
    const rejected = await call(
      running.base,
      'POST',
      '/control/pull-approvals/dvspull-2/reject',
      { reason: 'not needed' },
      { 'x-novadb-principal': 'bob' },
    );
    assert.equal(rejected.status, 200, rejected.text);

    const connectors = await call(running.base, 'GET', '/workbench/dvs/connectors');
    assert.equal(connectors.status, 200, connectors.text);
    const connectorResults = resultsOf(connectors);
    assert.equal(connectorResults['available'], true);
    assert.deepEqual(
      (connectorResults['connectors'] as Record<string, unknown>[]).map((entry) => [
        entry['id'],
        entry['kind'],
        entry['location'],
        entry['credentialsRef'],
        entry['priority'],
        entry['pullApproval'],
        entry['pullApprovalQuorum'],
        entry['pullApprovalApprovers'],
        entry['pullApprovalTtlMs'],
        entry['capabilities'],
      ]),
      [
        ['peer-audit', 'novadb', '[redacted]', null, 200, 'none', null, null, null, ['read']],
        [
          'peer-orders',
          'novadb',
          '[redacted]',
          '[redacted]',
          100,
          'required',
          1,
          ['bob'],
          60_000,
          ['read'],
        ],
      ],
    );
    const connectorAudit = connectorResults['connectorAudit'] as {
      entries: number;
      head: { seq: number; hash: string } | null;
      anchor: unknown;
      valid: boolean;
    };
    assert.equal(connectorAudit.entries, 2);
    assert.equal(connectorAudit.head?.seq, 2);
    assert.match(connectorAudit.head?.hash ?? '', /^[0-9a-f]{64}$/);
    assert.equal(connectorAudit.anchor, null);
    assert.equal(connectorAudit.valid, true);
    const auditHistory = await call(running.base, 'GET', '/workbench/dvs/connector-audit');
    assert.equal(auditHistory.status, 200, auditHistory.text);
    const auditResults = resultsOf(auditHistory);
    assert.equal(auditResults['available'], true);
    assert.equal(auditResults['matched'], 2);
    assert.equal(auditResults['nextAfter'], null);
    assert.deepEqual(
      (auditResults['entries'] as Record<string, unknown>[]).map((entry) => [
        entry['seq'],
        entry['action'],
        entry['connectorId'],
        entry['connectorKind'],
      ]),
      [
        [1, 'register', 'peer-orders', 'novadb'],
        [2, 'register', 'peer-audit', 'novadb'],
      ],
    );
    const pagedAudit = await call(
      running.base,
      'GET',
      '/workbench/dvs/connector-audit?after=0&limit=1',
    );
    assert.equal(pagedAudit.status, 200, pagedAudit.text);
    const pagedResults = resultsOf(pagedAudit);
    assert.deepEqual(
      (pagedResults['entries'] as Record<string, unknown>[]).map((entry) => entry['seq']),
      [1],
    );
    assert.equal(pagedResults['matched'], 2);
    assert.equal(pagedResults['nextAfter'], 1);
    const filteredAudit = await call(
      running.base,
      'GET',
      '/workbench/dvs/connector-audit?action=register&connectorId=peer-audit',
    );
    assert.equal(filteredAudit.status, 200, filteredAudit.text);
    assert.deepEqual(
      (resultsOf(filteredAudit)['entries'] as Record<string, unknown>[]).map(
        (entry) => entry['connectorId'],
      ),
      ['peer-audit'],
    );
    const badAuditQuery = await call(
      running.base,
      'GET',
      '/workbench/dvs/connector-audit?action=delete',
    );
    assert.equal(badAuditQuery.status, 422, badAuditQuery.text);
    const unknownAuditQuery = await call(
      running.base,
      'GET',
      '/workbench/dvs/connector-audit?extra=1',
    );
    assert.equal(unknownAuditQuery.status, 400, unknownAuditQuery.text);
    const approvalAudit = connectorResults['audit'] as {
      entries: number;
      head: { seq: number; hash: string } | null;
      anchor: unknown;
      valid: boolean;
    };
    assert.equal(approvalAudit.entries, 3);
    assert.equal(approvalAudit.head?.seq, 3);
    assert.match(approvalAudit.head?.hash ?? '', /^[0-9a-f]{64}$/);
    assert.equal(approvalAudit.anchor, null);
    assert.equal(approvalAudit.valid, true);

    const approvals = await call(running.base, 'GET', '/workbench/dvs/pull-approvals');
    assert.equal(approvals.status, 200, approvals.text);
    const approvalResults = resultsOf(approvals);
    assert.equal(approvalResults['available'], true);
    assert.deepEqual(
      (approvalResults['approvals'] as Record<string, unknown>[]).map((entry) => [
        entry['approvalId'],
        entry['state'],
        entry['connectorId'],
        entry['connectorKind'],
        entry['table'],
        entry['requestedBy'],
        entry['reason'],
        entry['quorum'],
        entry['approvers'],
        entry['decidedBy'],
      ]),
      [
        ['dvspull-2', 'rejected', 'peer-orders', 'novadb', 'orders', 'bob', null, 1, ['bob'], 'bob'],
        [
          'dvspull-1',
          'pending',
          'peer-orders',
          'novadb',
          'orders',
          'alice',
          'monthly close',
          1,
          ['bob'],
          null,
        ],
      ],
    );
    assert.deepEqual(approvalResults['counts'], {
      pending: 1,
      approved: 0,
      rejected: 1,
      withdrawn: 0,
      consumed: 0,
      expired: 0,
      total: 2,
    });

    const pendingOnly = await call(
      running.base,
      'GET',
      '/workbench/dvs/pull-approvals?state=pending',
    );
    assert.deepEqual(
      (resultsOf(pendingOnly)['approvals'] as { approvalId: string }[]).map(
        (entry) => entry.approvalId,
      ),
      ['dvspull-1'],
    );
    const limited = await call(
      running.base,
      'GET',
      '/workbench/dvs/pull-approvals?connectorId=peer-orders&table=orders&limit=1',
    );
    const limitedResults = resultsOf(limited);
    assert.deepEqual(
      (limitedResults['approvals'] as { approvalId: string }[]).map((entry) => entry.approvalId),
      ['dvspull-2'],
    );
    assert.deepEqual(limitedResults['counts'], {
      pending: 1,
      approved: 0,
      rejected: 1,
      withdrawn: 0,
      consumed: 0,
      expired: 0,
      total: 2,
    });
    const otherConnector = await call(
      running.base,
      'GET',
      '/workbench/dvs/pull-approvals?connectorId=peer-audit',
    );
    const otherResults = resultsOf(otherConnector);
    assert.deepEqual(otherResults['approvals'], []);
    assert.deepEqual(otherResults['counts'], {
      pending: 0,
      approved: 0,
      rejected: 0,
      withdrawn: 0,
      consumed: 0,
      expired: 0,
      total: 0,
    });

    const badState = await call(running.base, 'GET', '/workbench/dvs/pull-approvals?state=completed');
    assert.equal(badState.status, 422, badState.text);
    assert.equal(badState.body['code'], 'E_VIEW_BAD_INPUT');
    const badLimit = await call(running.base, 'GET', '/workbench/dvs/pull-approvals?limit=0');
    assert.equal(badLimit.status, 422, badLimit.text);
    assert.equal(badLimit.body['code'], 'E_VIEW_BAD_INPUT');
    const badKey = await call(running.base, 'GET', '/workbench/dvs/pull-approvals?extra=1');
    assert.equal(badKey.status, 400, badKey.text);
    assert.equal(badKey.body['code'], 'E_VALIDATION_FAILED');
    const badConnectorQuery = await call(running.base, 'GET', '/workbench/dvs/connectors?limit=1');
    assert.equal(badConnectorQuery.status, 400, badConnectorQuery.text);
    assert.equal(badConnectorQuery.body['code'], 'E_VALIDATION_FAILED');

    const noRole = await call(
      running.base,
      'POST',
      '/workbench/dvs/pull-approvals/dvspull-1/approve',
      {},
      { 'x-novadb-principal': 'bob' },
    );
    assert.equal(noRole.status, 403, noRole.text);
    assert.equal(noRole.body['code'], 'E_VIEW_FORBIDDEN');
    for (const decision of ['approve', 'reject']) {
      const wrongRole = await call(
        running.base,
        'POST',
        `/workbench/dvs/pull-approvals/dvspull-1/${decision}`,
        {},
        { 'x-novadb-principal': 'bob', 'x-novadb-roles': 'viewer' },
      );
      assert.equal(wrongRole.status, 403, wrongRole.text);
      assert.equal(wrongRole.body['code'], 'E_VIEW_FORBIDDEN');
    }
    const badDecisionBody = await call(
      running.base,
      'POST',
      '/workbench/dvs/pull-approvals/dvspull-1/approve',
      { nope: true },
      { 'x-novadb-principal': 'bob', 'x-novadb-roles': 'ops' },
    );
    assert.equal(badDecisionBody.status, 422, badDecisionBody.text);
    assert.equal(badDecisionBody.body['code'], 'E_VIEW_BAD_INPUT');
    const decisionQuery = await call(
      running.base,
      'POST',
      '/workbench/dvs/pull-approvals/dvspull-1/approve?force=1',
      {},
      { 'x-novadb-principal': 'bob', 'x-novadb-roles': 'ops' },
    );
    assert.equal(decisionQuery.status, 400, decisionQuery.text);
    assert.equal(decisionQuery.body['code'], 'E_VALIDATION_FAILED');
    const selfDecision = await call(
      running.base,
      'POST',
      '/workbench/dvs/pull-approvals/dvspull-1/approve',
      { reason: 'self' },
      { 'x-novadb-principal': 'alice', 'x-novadb-roles': 'ops' },
    );
    assert.equal(selfDecision.status, 403, selfDecision.text);
    assert.equal(selfDecision.body['code'], 'E_DVS_PULL_APPROVAL_FORBIDDEN');
    const missingDecision = await call(
      running.base,
      'POST',
      '/workbench/dvs/pull-approvals/dvspull-999/reject',
      {},
      { 'x-novadb-principal': 'bob', 'x-novadb-roles': 'ops' },
    );
    assert.equal(missingDecision.status, 404, missingDecision.text);
    assert.equal(missingDecision.body['code'], 'E_DVS_PULL_APPROVAL_NOT_FOUND');

    const approved = await call(
      running.base,
      'POST',
      '/workbench/dvs/pull-approvals/dvspull-1/approve',
      { reason: 'ok to pull' },
      { 'x-novadb-principal': 'bob', 'x-novadb-roles': 'ops' },
    );
    assert.equal(approved.status, 200, approved.text);
    const approvedRecord = resultsOf(approved)['approval'] as Record<string, unknown>;
    assert.equal(approvedRecord['state'], 'approved');
    assert.equal(approvedRecord['decidedBy'], 'bob');
    assert.equal(approvedRecord['decisionReason'], 'ok to pull');
    const approvedList = await call(
      running.base,
      'GET',
      '/workbench/dvs/pull-approvals?state=approved',
    );
    assert.deepEqual(
      (resultsOf(approvedList)['approvals'] as { approvalId: string }[]).map(
        (entry) => entry.approvalId,
      ),
      ['dvspull-1'],
    );

    const pulled = await call(
      running.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      { 'x-novadb-principal': 'alice', 'x-novadb-dvs-pull-approval': 'dvspull-1' },
    );
    assert.equal(pulled.status, 200, pulled.text);
    const snapshot = resultsOf(pulled);
    assert.equal(snapshot['approvalId'], 'dvspull-1');
    assert.equal((snapshot['rows'] as unknown[]).length, 2);

    const usage = await call(running.base, 'GET', '/workbench/dvs/usage');
    assert.equal(usage.status, 200, usage.text);
    const usageResults = resultsOf(usage);
    assert.equal(usageResults['available'], true);
    const usageEntries = usageResults['usage'] as Record<string, unknown>[];
    assert.equal(usageEntries.length, 1);
    assert.equal(usageEntries[0]!['connectorId'], 'peer-orders');
    assert.equal(usageEntries[0]!['pull'], 1);
    assert.equal(usageEntries[0]!['refusals'], 0);
    assert.match(String(usageEntries[0]!['lastDecisionId']), /^dec-[0-9a-f]{16}$/);
    const badUsageQuery = await call(running.base, 'GET', '/workbench/dvs/usage?limit=1');
    assert.equal(badUsageQuery.status, 400, badUsageQuery.text);
    assert.equal(badUsageQuery.body['code'], 'E_VALIDATION_FAILED');

    const decisions = await call(running.base, 'GET', '/workbench/dvs/decisions');
    assert.equal(decisions.status, 200, decisions.text);
    const decisionResults = resultsOf(decisions);
    assert.equal(decisionResults['available'], true);
    assert.equal(decisionResults['matched'], 1);
    const decisionEntries = decisionResults['decisions'] as Record<string, unknown>[];
    assert.equal(decisionEntries.length, 1);
    assert.equal(decisionEntries[0]!['decisionId'], usageEntries[0]!['lastDecisionId']);
    assert.deepEqual(
      [
        decisionEntries[0]!['operation'],
        decisionEntries[0]!['connectorId'],
        decisionEntries[0]!['kind'],
        decisionEntries[0]!['table'],
        decisionEntries[0]!['priority'],
      ],
      ['pull', 'peer-orders', 'novadb', 'orders', 100],
    );
    const scopedDecisions = await call(
      running.base,
      'GET',
      '/workbench/dvs/decisions?connectorId=peer-audit',
    );
    assert.equal(scopedDecisions.status, 200, scopedDecisions.text);
    const scopedDecisionResults = resultsOf(scopedDecisions);
    assert.deepEqual(scopedDecisionResults['decisions'], []);
    assert.equal(scopedDecisionResults['matched'], 0);
    const limitedDecisions = await call(
      running.base,
      'GET',
      '/workbench/dvs/decisions?connectorId=peer-orders&limit=1',
    );
    assert.equal(limitedDecisions.status, 200, limitedDecisions.text);
    assert.equal(
      (resultsOf(limitedDecisions)['decisions'] as Record<string, unknown>[]).length,
      1,
    );
    const badDecisionLimit = await call(running.base, 'GET', '/workbench/dvs/decisions?limit=0');
    assert.equal(badDecisionLimit.status, 422, badDecisionLimit.text);
    assert.equal(badDecisionLimit.body['code'], 'E_VIEW_BAD_INPUT');
    const badDecisionKey = await call(running.base, 'GET', '/workbench/dvs/decisions?extra=1');
    assert.equal(badDecisionKey.status, 400, badDecisionKey.text);
    assert.equal(badDecisionKey.body['code'], 'E_VALIDATION_FAILED');

    const consumed = await call(
      running.base,
      'GET',
      '/workbench/dvs/pull-approvals?state=consumed',
    );
    const consumedRecord = (resultsOf(consumed)['approvals'] as Record<string, unknown>[])[0]!;
    assert.equal(consumedRecord['approvalId'], 'dvspull-1');
    assert.equal(consumedRecord['state'], 'consumed');
    assert.equal(typeof consumedRecord['consumedAt'], 'number');

    const thirdPull = await call(
      running.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      { 'x-novadb-principal': 'alice' },
    );
    assert.equal(thirdPull.status, 202, thirdPull.text);
    assert.equal(
      (resultsOf(thirdPull)['approval'] as Record<string, unknown>)['approvalId'],
      'dvspull-3',
    );
    const rejectedThird = await call(
      running.base,
      'POST',
      '/workbench/dvs/pull-approvals/dvspull-3/reject',
      { reason: 'no need' },
      { 'x-novadb-principal': 'bob', 'x-novadb-roles': 'ops' },
    );
    assert.equal(rejectedThird.status, 200, rejectedThird.text);
    assert.equal(
      (resultsOf(rejectedThird)['approval'] as Record<string, unknown>)['state'],
      'rejected',
    );

    await running.close();
    running = await startServer(dataDir, { dvsPullApprovalRoles: ['ops'] });

    const restartedConnectors = await call(running.base, 'GET', '/workbench/dvs/connectors');
    assert.equal(restartedConnectors.status, 200, restartedConnectors.text);
    const restartedConnectorResults = resultsOf(restartedConnectors);
    assert.equal(restartedConnectorResults['available'], true);
    assert.deepEqual(restartedConnectorResults['connectors'], connectorResults['connectors']);
    assert.equal(
      (restartedConnectorResults['connectorAudit'] as { entries: number }).entries,
      2,
    );
    const restartedAudit = await call(running.base, 'GET', '/workbench/dvs/connector-audit');
    assert.equal(restartedAudit.status, 200, restartedAudit.text);
    assert.deepEqual(
      (resultsOf(restartedAudit)['entries'] as Record<string, unknown>[]).map((entry) => [
        entry['seq'],
        entry['action'],
        entry['connectorId'],
      ]),
      [
        [1, 'register', 'peer-orders'],
        [2, 'register', 'peer-audit'],
      ],
    );
    const restartedList = await call(running.base, 'GET', '/workbench/dvs/pull-approvals');
    assert.equal(restartedList.status, 200, restartedList.text);
    const restartedResults = resultsOf(restartedList);
    assert.deepEqual(
      (restartedResults['approvals'] as Record<string, unknown>[]).map((entry) => [
        entry['approvalId'],
        entry['state'],
      ]),
      [
        ['dvspull-3', 'rejected'],
        ['dvspull-2', 'rejected'],
        ['dvspull-1', 'consumed'],
      ],
    );
    assert.deepEqual(restartedResults['counts'], {
      pending: 0,
      approved: 0,
      rejected: 2,
      withdrawn: 0,
      consumed: 1,
      expired: 0,
      total: 3,
    });
    const restartedUsage = await call(running.base, 'GET', '/workbench/dvs/usage');
    assert.equal(restartedUsage.status, 200, restartedUsage.text);
    const restartedUsageEntries = resultsOf(restartedUsage)['usage'] as Record<string, unknown>[];
    assert.equal(restartedUsageEntries.length, 1);
    assert.equal(restartedUsageEntries[0]!['connectorId'], 'peer-orders');
    assert.equal(restartedUsageEntries[0]!['pull'], 1);
    assert.equal(restartedUsageEntries[0]!['refusals'], 0);
    const restartedDecisions = await call(
      running.base,
      'GET',
      '/workbench/dvs/decisions?connectorId=peer-orders&limit=1',
    );
    assert.equal(restartedDecisions.status, 200, restartedDecisions.text);
    const restartedDecisionResults = resultsOf(restartedDecisions);
    assert.equal(restartedDecisionResults['matched'], 1);
    assert.deepEqual(restartedDecisionResults['decisions'], decisionResults['decisions']);

    const restartedPlane = observeDvsConnectorPlaneFiles({
      registryFile: join(dataDir, DVS_CONNECTOR_REGISTRY_FILE),
      approvalFile: join(dataDir, DVS_PULL_APPROVAL_FILE),
      dataPlaneFile: join(dataDir, DVS_DATA_PLANE_FILE),
    });
    assert.equal(restartedPlane.audit.entries, 7);
    assert.equal(restartedPlane.audit.valid, true);
    assert.equal(restartedPlane.audit.head?.seq, 7);
    assert.equal(restartedPlane.connectorAudit.entries, 2);
    assert.equal(restartedPlane.connectorAudit.valid, true);
    assert.equal(restartedPlane.connectorEntries.length, 2);
    assert.equal(restartedPlane.usage.length, 1);
    assert.equal(restartedPlane.decisions.length, 1);
  } finally {
    await running.close();
    await peer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench dvs routes report unavailable without virtualization and validate role options', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-dvs-roles-'));
  try {
    const config = parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () => createNovaServer(config, { dvsPullApprovalRoles: ['ops', 'ops'] }),
      (error: unknown) => error instanceof ConfigError && /duplicates/.test(error.message),
    );
    assert.throws(
      () => createNovaServer(config, { dvsPullApprovalRoles: ['bad role'] }),
      (error: unknown) => error instanceof ConfigError && /printable/.test(error.message),
    );

    const running = await startServer(
      dir,
      {},
      { extensions: { virtualization: false, workbench: true } },
    );
    try {
      const connectors = await call(running.base, 'GET', '/workbench/dvs/connectors');
      assert.equal(connectors.status, 200, connectors.text);
      assert.deepEqual(resultsOf(connectors), {
        available: false,
        connectors: [],
        connectorAudit: { entries: 0, head: null, anchor: null, valid: true },
        audit: { entries: 0, head: null, anchor: null, valid: true },
      });
      const approvals = await call(running.base, 'GET', '/workbench/dvs/pull-approvals');
      assert.equal(approvals.status, 200, approvals.text);
      assert.deepEqual(resultsOf(approvals), {
        available: false,
        approvals: [],
        counts: {
          pending: 0,
          approved: 0,
          rejected: 0,
          withdrawn: 0,
          consumed: 0,
          expired: 0,
          total: 0,
        },
      });
      const decision = await call(
        running.base,
        'POST',
        '/workbench/dvs/pull-approvals/dvspull-1/approve',
        {},
      );
      assert.equal(decision.status, 503, decision.text);
      assert.equal(decision.body['code'], 'E_VIEW_BACKEND_UNAVAILABLE');
      const usage = await call(running.base, 'GET', '/workbench/dvs/usage');
      assert.equal(usage.status, 200, usage.text);
      assert.deepEqual(resultsOf(usage), { available: false, usage: [] });
      const decisions = await call(running.base, 'GET', '/workbench/dvs/decisions');
      assert.equal(decisions.status, 200, decisions.text);
      assert.deepEqual(resultsOf(decisions), {
        available: false,
        decisions: [],
        matched: 0,
      });
      const badUsage = await call(running.base, 'GET', '/workbench/dvs/usage?limit=1');
      assert.equal(badUsage.status, 400, badUsage.text);
      assert.equal(badUsage.body['code'], 'E_VALIDATION_FAILED');
    } finally {
      await running.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
