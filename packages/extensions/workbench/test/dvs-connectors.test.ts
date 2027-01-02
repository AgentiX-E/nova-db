import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  DEFAULT_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT,
  DEFAULT_WORKBENCH_DVS_DECISION_LIMIT,
  DEFAULT_WORKBENCH_DVS_PULL_APPROVAL_LIMIT,
  MAX_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT,
  MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH,
  MAX_WORKBENCH_DVS_DECISION_LIMIT,
  MAX_WORKBENCH_DVS_PULL_APPROVAL_LIMIT,
  MAX_WORKBENCH_DVS_PULL_APPROVAL_REASON_LENGTH,
  MAX_WORKBENCH_DVS_TABLE_LENGTH,
  MAX_WORKBENCH_DVS_USAGE,
  NovaError,
  WORKBENCH_DVS_CONNECTOR_ACTIONS,
  WORKBENCH_DVS_CONNECTOR_PULL_APPROVAL_POLICIES,
  WORKBENCH_DVS_PULL_APPROVAL_DECISIONS,
  WORKBENCH_DVS_PULL_APPROVAL_STATES,
  createWorkbenchGateway,
  filterWorkbenchDvsConnectorAudit,
  filterWorkbenchDvsDecisions,
  filterWorkbenchDvsPullApprovals,
  isWorkbenchDvsConnectorAction,
  isWorkbenchDvsPullApprovalState,
  parseWorkbenchDvsConnectorAuditQuery,
  parseWorkbenchDvsConnectorListQuery,
  parseWorkbenchDvsDecisionQuery,
  parseWorkbenchDvsPullApprovalDecisionBody,
  parseWorkbenchDvsPullApprovalQuery,
  summarizeWorkbenchDvsPullApprovals,
  type WorkbenchDvsConnectorAuditEntryObservation,
  type WorkbenchDvsConnectorObservation,
  type WorkbenchDvsConnectorPlaneObservation,
  type WorkbenchDvsPullApprovalControl,
  type WorkbenchDvsPullApprovalObservation,
  type WorkbenchGatewayHost,
  type WorkbenchGatewayOptions,
  type WorkbenchHttpReply,
} from '../src/index.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 0, maxSamples: 120, persistence: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

function sampleConnector(
  overrides: Partial<WorkbenchDvsConnectorObservation> = {},
): WorkbenchDvsConnectorObservation {
  return {
    id: 'orders-pg',
    kind: 'postgres',
    location: '[redacted]',
    credentialsRef: '[redacted]',
    priority: 100,
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
    capabilities: ['read', 'write'],
    ...overrides,
  };
}

function sampleAuditEntry(
  seq: number,
  action: WorkbenchDvsConnectorAuditEntryObservation['action'],
  overrides: Partial<WorkbenchDvsConnectorAuditEntryObservation> = {},
): WorkbenchDvsConnectorAuditEntryObservation {
  return {
    seq,
    at: 1000 + seq,
    action,
    connectorId: 'orders-pg',
    connectorKind: 'postgres',
    digest: String(seq).repeat(64).slice(0, 64),
    hash: String(seq + 1)
      .repeat(64)
      .slice(0, 64),
    ...overrides,
  };
}

function sampleApproval(
  approvalId: string,
  state: WorkbenchDvsPullApprovalObservation['state'],
  overrides: Partial<WorkbenchDvsPullApprovalObservation> = {},
): WorkbenchDvsPullApprovalObservation {
  return {
    approvalId,
    connectorId: 'orders-pg',
    connectorKind: 'postgres',
    table: 'orders',
    requestedBy: 'bob@platform',
    requestedAt: 1000,
    expiresAt: 601_000,
    quorum: 1,
    approvers: null,
    reason: null,
    decisionReason: null,
    state,
    approvals: [],
    decidedBy: null,
    decidedAt: null,
    consumedAt: null,
    history: [{ event: 'requested', at: 1000, actor: 'bob@platform', reason: null }],
    ...overrides,
  };
}

function samplePlane(): WorkbenchDvsConnectorPlaneObservation {
  return {
    connectors: [
      sampleConnector(),
      sampleConnector({
        id: 'events-duckdb',
        kind: 'duckdb',
        credentialsRef: null,
        priority: 250,
        pullApproval: 'required',
        pullApprovalQuorum: 2,
        pullApprovalApprovers: ['ops@platform', 'sre@platform'],
        pullApprovalTtlMs: 60_000,
      }),
    ],
    connectorAudit: {
      entries: 4,
      head: { seq: 4, hash: 'b'.repeat(64) },
      anchor: { seq: 1, hash: 'c'.repeat(64) },
      valid: true,
    },
    connectorEntries: [
      sampleAuditEntry(1, 'register'),
      sampleAuditEntry(2, 'register', {
        connectorId: 'events-duckdb',
        connectorKind: 'duckdb',
      }),
      sampleAuditEntry(3, 'update', { connectorId: 'events-duckdb', connectorKind: 'duckdb' }),
      sampleAuditEntry(4, 'remove'),
    ],
    approvals: [
      sampleApproval('dvspull-5', 'pending', { requestedAt: 5000, expiresAt: 605_000 }),
      sampleApproval('dvspull-4', 'consumed', {
        connectorId: 'events-duckdb',
        connectorKind: 'duckdb',
        table: 'events',
        requestedAt: 4000,
        decidedBy: 'alice@platform',
        decidedAt: 4100,
        consumedAt: 4200,
        approvers: ['alice@platform', 'carol@platform'],
        approvals: [{ actor: 'alice@platform', at: 4100, reason: 'looks good' }],
      }),
      sampleApproval('dvspull-3', 'rejected', {
        requestedAt: 3000,
        decidedBy: 'alice@platform',
        decidedAt: 3100,
        decisionReason: 'not needed',
      }),
      sampleApproval('dvspull-2', 'approved', {
        connectorId: 'events-duckdb',
        connectorKind: 'duckdb',
        table: 'events',
        requestedAt: 2000,
        decidedBy: 'alice@platform',
        decidedAt: 2100,
      }),
      sampleApproval('dvspull-1', 'withdrawn', {
        requestedAt: 1000,
        decidedBy: 'bob@platform',
        decidedAt: 1100,
      }),
    ],
    audit: {
      entries: 11,
      head: { seq: 11, hash: 'a'.repeat(64) },
      anchor: null,
      valid: true,
    },
    usage: [
      { connectorId: 'events-duckdb', pull: 2, refusals: 1, lastDecisionId: 'dec-2222222222222222' },
      { connectorId: 'orders-pg', pull: 3, refusals: 0, lastDecisionId: 'dec-1111111111111111' },
    ],
    decisions: [
      {
        decisionId: 'dec-2222222222222222',
        operation: 'pull',
        connectorId: 'events-duckdb',
        kind: 'duckdb',
        table: 'events',
        priority: 250,
      },
      {
        decisionId: 'dec-1111111111111111',
        operation: 'pull',
        connectorId: 'orders-pg',
        kind: 'postgres',
        table: 'orders',
        priority: 100,
      },
    ],
  };
}

function expectNovaError(fn: () => unknown, code: string, message?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (message !== undefined) assert.match(error.message, message);
    return true;
  });
}

test('dvs connector observation query parsers enforce closed keys and bounds', () => {
  assert.deepEqual(
    [...WORKBENCH_DVS_CONNECTOR_PULL_APPROVAL_POLICIES],
    ['none', 'required'],
  );
  assert.deepEqual(
    [...WORKBENCH_DVS_PULL_APPROVAL_STATES],
    ['pending', 'approved', 'rejected', 'withdrawn', 'consumed', 'expired'],
  );
  for (const state of WORKBENCH_DVS_PULL_APPROVAL_STATES) {
    assert.equal(isWorkbenchDvsPullApprovalState(state), true);
  }
  assert.equal(isWorkbenchDvsPullApprovalState('completed'), false);

  parseWorkbenchDvsConnectorListQuery(new URL('http://localhost/workbench/dvs/connectors'));
  expectNovaError(
    () => parseWorkbenchDvsConnectorListQuery(new URL('http://localhost/x?limit=1')),
    'E_VALIDATION_FAILED',
    /limit/,
  );
  expectNovaError(
    () => parseWorkbenchDvsConnectorListQuery(new URL('http://localhost/x?extra=1&other=2')),
    'E_VALIDATION_FAILED',
    /extra, other/,
  );

  assert.deepEqual(parseWorkbenchDvsPullApprovalQuery(new URL('http://localhost/x')), {
    limit: DEFAULT_WORKBENCH_DVS_PULL_APPROVAL_LIMIT,
  });
  assert.deepEqual(
    parseWorkbenchDvsPullApprovalQuery(
      new URL('http://localhost/x?state=pending&connectorId=orders-pg&table=orders&limit=3'),
    ),
    { state: 'pending', connectorId: 'orders-pg', table: 'orders', limit: 3 },
  );
  assert.deepEqual(
    parseWorkbenchDvsPullApprovalQuery(
      new URL(`http://localhost/x?limit=${MAX_WORKBENCH_DVS_PULL_APPROVAL_LIMIT}`),
    ),
    { limit: MAX_WORKBENCH_DVS_PULL_APPROVAL_LIMIT },
  );
  expectNovaError(
    () => parseWorkbenchDvsPullApprovalQuery(new URL('http://localhost/x?state=completed')),
    'E_VIEW_BAD_INPUT',
    /state must be one of/,
  );
  expectNovaError(
    () => parseWorkbenchDvsPullApprovalQuery(new URL('http://localhost/x?connectorId=')),
    'E_VIEW_BAD_INPUT',
    /connectorId/,
  );
  expectNovaError(
    () =>
      parseWorkbenchDvsPullApprovalQuery(
        new URL(
          `http://localhost/x?connectorId=${'a'.repeat(MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH + 1)}`,
        ),
      ),
    'E_VIEW_BAD_INPUT',
    /connectorId/,
  );
  expectNovaError(
    () => parseWorkbenchDvsPullApprovalQuery(new URL('http://localhost/x?table=')),
    'E_VIEW_BAD_INPUT',
    /table/,
  );
  expectNovaError(
    () =>
      parseWorkbenchDvsPullApprovalQuery(
        new URL(`http://localhost/x?table=${'t'.repeat(MAX_WORKBENCH_DVS_TABLE_LENGTH + 1)}`),
      ),
    'E_VIEW_BAD_INPUT',
    /table/,
  );
  for (const limit of ['0', '129', 'abc', '-1', '1.5']) {
    expectNovaError(
      () => parseWorkbenchDvsPullApprovalQuery(new URL(`http://localhost/x?limit=${limit}`)),
      'E_VIEW_BAD_INPUT',
      /limit must be an integer/,
    );
  }
  expectNovaError(
    () => parseWorkbenchDvsPullApprovalQuery(new URL('http://localhost/x?extra=1')),
    'E_VALIDATION_FAILED',
    /query parameter extra is not supported here/,
  );
});

test('dvs connector audit query parsers and filters page one snapshot deterministically', () => {
  assert.deepEqual([...WORKBENCH_DVS_CONNECTOR_ACTIONS], ['register', 'update', 'remove']);
  for (const action of WORKBENCH_DVS_CONNECTOR_ACTIONS) {
    assert.equal(isWorkbenchDvsConnectorAction(action), true);
  }
  assert.equal(isWorkbenchDvsConnectorAction('delete'), false);

  assert.deepEqual(parseWorkbenchDvsConnectorAuditQuery(new URL('http://localhost/x')), {
    limit: DEFAULT_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT,
  });
  assert.deepEqual(
    parseWorkbenchDvsConnectorAuditQuery(
      new URL('http://localhost/x?action=update&connectorId=events-duckdb&after=2&limit=1'),
    ),
    { action: 'update', connectorId: 'events-duckdb', after: 2, limit: 1 },
  );
  assert.deepEqual(
    parseWorkbenchDvsConnectorAuditQuery(
      new URL(`http://localhost/x?after=0&limit=${MAX_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT}`),
    ),
    { after: 0, limit: MAX_WORKBENCH_DVS_CONNECTOR_AUDIT_LIMIT },
  );
  expectNovaError(
    () => parseWorkbenchDvsConnectorAuditQuery(new URL('http://localhost/x?action=delete')),
    'E_VIEW_BAD_INPUT',
    /action must be one of/,
  );
  for (const connectorId of ['', 'a'.repeat(MAX_WORKBENCH_DVS_CONNECTOR_ID_LENGTH + 1)]) {
    expectNovaError(
      () =>
        parseWorkbenchDvsConnectorAuditQuery(
          new URL(`http://localhost/x?connectorId=${encodeURIComponent(connectorId)}`),
        ),
      'E_VIEW_BAD_INPUT',
      /connectorId/,
    );
  }
  for (const after of ['abc', '-1', '1.5', '1e3', '9'.repeat(30)]) {
    expectNovaError(
      () => parseWorkbenchDvsConnectorAuditQuery(new URL(`http://localhost/x?after=${after}`)),
      'E_VIEW_BAD_INPUT',
      /after must be a non-negative integer/,
    );
  }
  for (const limit of ['0', '129', 'abc', '-1', '1.5']) {
    expectNovaError(
      () => parseWorkbenchDvsConnectorAuditQuery(new URL(`http://localhost/x?limit=${limit}`)),
      'E_VIEW_BAD_INPUT',
      /limit must be an integer/,
    );
  }
  expectNovaError(
    () => parseWorkbenchDvsConnectorAuditQuery(new URL('http://localhost/x?extra=1')),
    'E_VALIDATION_FAILED',
    /query parameter extra is not supported here/,
  );

  const plane = samplePlane();
  assert.deepEqual(
    filterWorkbenchDvsConnectorAudit(plane.connectorEntries, { limit: 50 }).entries.map(
      (entry) => entry.seq,
    ),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    filterWorkbenchDvsConnectorAudit(plane.connectorEntries, { action: 'update', limit: 50 }).entries.map(
      (entry) => entry.seq,
    ),
    [3],
  );
  assert.deepEqual(
    filterWorkbenchDvsConnectorAudit(plane.connectorEntries, {
      connectorId: 'events-duckdb',
      limit: 50,
    }).entries.map((entry) => entry.seq),
    [2, 3],
  );
  const paged = filterWorkbenchDvsConnectorAudit(plane.connectorEntries, { after: 1, limit: 2 });
  assert.deepEqual(paged.entries.map((entry) => entry.seq), [2, 3]);
  assert.equal(paged.matched, 3);
  assert.equal(paged.nextAfter, 3);
  const tail = filterWorkbenchDvsConnectorAudit(plane.connectorEntries, { after: 1, limit: 3 });
  assert.deepEqual(tail.entries.map((entry) => entry.seq), [2, 3, 4]);
  assert.equal(tail.matched, 3);
  assert.equal(tail.nextAfter, null);
  assert.deepEqual(filterWorkbenchDvsConnectorAudit(plane.connectorEntries, { after: 99, limit: 50 }), {
    entries: [],
    matched: 0,
    nextAfter: null,
  });
  assert.deepEqual(filterWorkbenchDvsConnectorAudit([], { limit: 50 }), {
    entries: [],
    matched: 0,
    nextAfter: null,
  });
});

test('dvs pull approval filters and summaries narrow one snapshot deterministically', () => {
  const plane = samplePlane();
  assert.deepEqual(
    filterWorkbenchDvsPullApprovals(plane.approvals, { limit: 50 }).map(
      (entry) => entry.approvalId,
    ),
    ['dvspull-5', 'dvspull-4', 'dvspull-3', 'dvspull-2', 'dvspull-1'],
  );
  assert.deepEqual(
    filterWorkbenchDvsPullApprovals(plane.approvals, { state: 'rejected', limit: 50 }).map(
      (entry) => entry.approvalId,
    ),
    ['dvspull-3'],
  );
  assert.deepEqual(
    filterWorkbenchDvsPullApprovals(plane.approvals, { connectorId: 'events-duckdb', limit: 50 }).map(
      (entry) => entry.approvalId,
    ),
    ['dvspull-4', 'dvspull-2'],
  );
  assert.deepEqual(
    filterWorkbenchDvsPullApprovals(plane.approvals, {
      connectorId: 'events-duckdb',
      table: 'events',
      state: 'approved',
      limit: 50,
    }).map((entry) => entry.approvalId),
    ['dvspull-2'],
  );
  assert.deepEqual(
    filterWorkbenchDvsPullApprovals(plane.approvals, {
      connectorId: 'orders-pg',
      table: 'events',
      limit: 50,
    }),
    [],
  );
  assert.deepEqual(
    filterWorkbenchDvsPullApprovals(plane.approvals, { limit: 1 }).map(
      (entry) => entry.approvalId,
    ),
    ['dvspull-5'],
  );

  assert.deepEqual(summarizeWorkbenchDvsPullApprovals(plane.approvals), {
    pending: 1,
    approved: 1,
    rejected: 1,
    withdrawn: 1,
    consumed: 1,
    expired: 0,
    total: 5,
  });
  assert.deepEqual(summarizeWorkbenchDvsPullApprovals(plane.approvals, { connectorId: 'events-duckdb' }), {
    pending: 0,
    approved: 1,
    rejected: 0,
    withdrawn: 0,
    consumed: 1,
    expired: 0,
    total: 2,
  });
  assert.deepEqual(
    summarizeWorkbenchDvsPullApprovals(plane.approvals, {
      connectorId: 'orders-pg',
      table: 'orders',
    }),
    {
      pending: 1,
      approved: 0,
      rejected: 1,
      withdrawn: 1,
      consumed: 0,
      expired: 0,
      total: 3,
    },
  );
  assert.deepEqual(summarizeWorkbenchDvsPullApprovals(plane.approvals, { table: 'events' }), {
    pending: 0,
    approved: 1,
    rejected: 0,
    withdrawn: 0,
    consumed: 1,
    expired: 0,
    total: 2,
  });
  assert.deepEqual(summarizeWorkbenchDvsPullApprovals([], { connectorId: 'orders-pg' }), {
    pending: 0,
    approved: 0,
    rejected: 0,
    withdrawn: 0,
    consumed: 0,
    expired: 0,
    total: 0,
  });
});

interface CapturedRoute {
  readonly method: string;
  readonly pattern: string;
  readonly handler: (
    params: Record<string, string>,
    ctx: never,
  ) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>;
}

function captureRoutes(
  dvsConnectorPlane?: () => WorkbenchDvsConnectorPlaneObservation | null,
  controls: Pick<
    WorkbenchGatewayOptions,
    'dvsConnectorPlane' | 'dvsPullApprovalControl' | 'dvsPullApprovalRoles'
  > = {},
): {
  routes: CapturedRoute[];
  cleanup(): void;
} {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-dvs-'));
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir,
    ...(dvsConnectorPlane === undefined ? {} : { dvsConnectorPlane }),
    ...controls,
  });
  const routes: CapturedRoute[] = [];
  const host: WorkbenchGatewayHost = {
    add(method, pattern, handler) {
      routes.push({ method, pattern, handler: handler as never });
    },
    addStaticAsset() {},
    engine: { query: () => ({ results: { rows: [] } }) },
    lsn: () => 11,
  };
  gateway.register(host);
  return {
    routes,
    cleanup(): void {
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function findRoute(routes: readonly CapturedRoute[], method: string, pattern: string): CapturedRoute {
  const route = routes.find((entry) => entry.method === method && entry.pattern === pattern);
  assert.ok(route !== undefined, `missing route ${method} ${pattern}`);
  return route;
}

function context(
  url: string,
  overrides: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
    readonly principal?: string;
  } = {},
): never {
  const parsed = new URL(url, 'http://localhost');
  return {
    method: overrides.method ?? 'GET',
    pathname: parsed.pathname,
    url: parsed,
    headers: overrides.headers ?? {},
    tenant: 'tenant-a',
    principal: overrides.principal ?? 'tester',
    body: overrides.body,
    idempotencyKey: undefined,
  } as never;
}

function replyOf(reply: WorkbenchHttpReply | Promise<WorkbenchHttpReply>): WorkbenchHttpReply {
  assert.ok(!(reply instanceof Promise), 'route handler must answer synchronously');
  return reply;
}

function resultsOf(reply: WorkbenchHttpReply | Promise<WorkbenchHttpReply>): Record<string, unknown> {
  const results = replyOf(reply).results;
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

test('dvs connector routes report unavailable without a host source', () => {
  const captured = captureRoutes();
  try {
    const connectors = findRoute(captured.routes, 'GET', '/workbench/dvs/connectors');
    const approvals = findRoute(captured.routes, 'GET', '/workbench/dvs/pull-approvals');
    const audit = findRoute(captured.routes, 'GET', '/workbench/dvs/connector-audit');
    const emptyAudit = { entries: 0, head: null, anchor: null, valid: true };
    assert.deepEqual(resultsOf(connectors.handler({}, context('/workbench/dvs/connectors'))), {
      available: false,
      connectors: [],
      connectorAudit: emptyAudit,
      audit: emptyAudit,
    });
    const auditReply = audit.handler({}, context('/workbench/dvs/connector-audit'));
    assert.ok(!(auditReply instanceof Promise));
    assert.equal(auditReply.applied, 11);
    assert.deepEqual(resultsOf(auditReply), {
      available: false,
      entries: [],
      matched: 0,
      nextAfter: null,
    });
    expectNovaError(
      () => audit.handler({}, context('/workbench/dvs/connector-audit?extra=1')),
      'E_VALIDATION_FAILED',
    );
    expectNovaError(
      () => audit.handler({}, context('/workbench/dvs/connector-audit?action=delete')),
      'E_VIEW_BAD_INPUT',
    );
    const approvalReply = approvals.handler({}, context('/workbench/dvs/pull-approvals'));
    assert.ok(!(approvalReply instanceof Promise));
    assert.equal(approvalReply.applied, 11);
    assert.deepEqual(resultsOf(approvalReply), {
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
    expectNovaError(
      () => approvals.handler({}, context('/workbench/dvs/pull-approvals?state=completed')),
      'E_VIEW_BAD_INPUT',
    );
    expectNovaError(
      () => connectors.handler({}, context('/workbench/dvs/connectors?limit=1')),
      'E_VALIDATION_FAILED',
    );
    const usage = findRoute(captured.routes, 'GET', '/workbench/dvs/usage');
    const decisions = findRoute(captured.routes, 'GET', '/workbench/dvs/decisions');
    const usageReply = usage.handler({}, context('/workbench/dvs/usage'));
    assert.ok(!(usageReply instanceof Promise));
    assert.deepEqual(resultsOf(usageReply), { available: false, usage: [] });
    expectNovaError(
      () => usage.handler({}, context('/workbench/dvs/usage?limit=1')),
      'E_VALIDATION_FAILED',
    );
    assert.deepEqual(resultsOf(decisions.handler({}, context('/workbench/dvs/decisions'))), {
      available: false,
      decisions: [],
      matched: 0,
    });
    expectNovaError(
      () => decisions.handler({}, context('/workbench/dvs/decisions?extra=1')),
      'E_VALIDATION_FAILED',
    );
  } finally {
    captured.cleanup();
  }

  const nullSource = captureRoutes(() => null);
  try {
    const connectors = findRoute(nullSource.routes, 'GET', '/workbench/dvs/connectors');
    const approvals = findRoute(nullSource.routes, 'GET', '/workbench/dvs/pull-approvals');
    const audit = findRoute(nullSource.routes, 'GET', '/workbench/dvs/connector-audit');
    const usage = findRoute(nullSource.routes, 'GET', '/workbench/dvs/usage');
    const decisions = findRoute(nullSource.routes, 'GET', '/workbench/dvs/decisions');
    const connectorsResults = resultsOf(connectors.handler({}, context('/workbench/dvs/connectors')));
    assert.equal(connectorsResults.available, false);
    assert.deepEqual(connectorsResults.connectorAudit, {
      entries: 0,
      head: null,
      anchor: null,
      valid: true,
    });
    assert.equal(
      resultsOf(approvals.handler({}, context('/workbench/dvs/pull-approvals'))).available,
      false,
    );
    assert.equal(
      resultsOf(audit.handler({}, context('/workbench/dvs/connector-audit'))).available,
      false,
    );
    assert.deepEqual(resultsOf(usage.handler({}, context('/workbench/dvs/usage'))), {
      available: false,
      usage: [],
    });
    assert.deepEqual(resultsOf(decisions.handler({}, context('/workbench/dvs/decisions'))), {
      available: false,
      decisions: [],
      matched: 0,
    });
  } finally {
    nullSource.cleanup();
  }
});

test('dvs connector routes project connectors, filter pull approvals and scope counts', () => {
  const captured = captureRoutes(samplePlane);
  try {
    const connectorsRoute = findRoute(captured.routes, 'GET', '/workbench/dvs/connectors');
    const approvalsRoute = findRoute(captured.routes, 'GET', '/workbench/dvs/pull-approvals');
    const auditRoute = findRoute(captured.routes, 'GET', '/workbench/dvs/connector-audit');

    const connectorsReply = connectorsRoute.handler({}, context('/workbench/dvs/connectors'));
    assert.ok(!(connectorsReply instanceof Promise));
    assert.equal(connectorsReply.applied, 11);
    assert.deepEqual(resultsOf(connectorsReply), {
      available: true,
      connectors: samplePlane().connectors,
      connectorAudit: samplePlane().connectorAudit,
      audit: samplePlane().audit,
    });

    const allAudit = resultsOf(auditRoute.handler({}, context('/workbench/dvs/connector-audit')));
    assert.equal(allAudit.available, true);
    assert.equal((allAudit.entries as readonly unknown[]).length, 4);
    assert.equal(allAudit.matched, 4);
    assert.equal(allAudit.nextAfter, null);
    const pagedAudit = resultsOf(
      auditRoute.handler({}, context('/workbench/dvs/connector-audit?after=1&limit=2')),
    );
    assert.deepEqual(
      (pagedAudit.entries as readonly WorkbenchDvsConnectorAuditEntryObservation[]).map(
        (entry) => entry.seq,
      ),
      [2, 3],
    );
    assert.equal(pagedAudit.matched, 3);
    assert.equal(pagedAudit.nextAfter, 3);
    const filteredAudit = resultsOf(
      auditRoute.handler(
        {},
        context('/workbench/dvs/connector-audit?action=register&connectorId=events-duckdb'),
      ),
    );
    assert.deepEqual(
      (filteredAudit.entries as readonly WorkbenchDvsConnectorAuditEntryObservation[]).map(
        (entry) => entry.seq,
      ),
      [2],
    );
    assert.equal(filteredAudit.matched, 1);
    assert.equal(filteredAudit.nextAfter, null);
    expectNovaError(
      () => auditRoute.handler({}, context('/workbench/dvs/connector-audit?limit=0')),
      'E_VIEW_BAD_INPUT',
    );

    const allReply = approvalsRoute.handler({}, context('/workbench/dvs/pull-approvals'));
    assert.ok(!(allReply instanceof Promise));
    assert.equal(allReply.applied, 11);
    const all = resultsOf(allReply);
    assert.equal(all.available, true);
    assert.deepEqual(
      (all.approvals as readonly WorkbenchDvsPullApprovalObservation[]).map(
        (entry) => entry.approvalId,
      ),
      ['dvspull-5', 'dvspull-4', 'dvspull-3', 'dvspull-2', 'dvspull-1'],
    );
    assert.deepEqual(all.counts, {
      pending: 1,
      approved: 1,
      rejected: 1,
      withdrawn: 1,
      consumed: 1,
      expired: 0,
      total: 5,
    });

    const scoped = resultsOf(
      approvalsRoute.handler(
        {},
        context(
          '/workbench/dvs/pull-approvals?connectorId=events-duckdb&table=events&state=approved&limit=1',
        ),
      ),
    );
    assert.deepEqual(
      (scoped.approvals as readonly WorkbenchDvsPullApprovalObservation[]).map(
        (entry) => entry.approvalId,
      ),
      ['dvspull-2'],
    );
    assert.deepEqual(scoped.counts, {
      pending: 0,
      approved: 1,
      rejected: 0,
      withdrawn: 0,
      consumed: 1,
      expired: 0,
      total: 2,
    });

    const limited = resultsOf(
      approvalsRoute.handler({}, context('/workbench/dvs/pull-approvals?limit=2')),
    );
    assert.equal((limited.approvals as readonly unknown[]).length, 2);

    const unknown = resultsOf(
      approvalsRoute.handler({}, context('/workbench/dvs/pull-approvals?connectorId=missing')),
    );
    assert.deepEqual(unknown.approvals, []);
    assert.deepEqual(unknown.counts, {
      pending: 0,
      approved: 0,
      rejected: 0,
      withdrawn: 0,
      consumed: 0,
      expired: 0,
      total: 0,
    });

    expectNovaError(
      () => approvalsRoute.handler({}, context('/workbench/dvs/pull-approvals?limit=0')),
      'E_VIEW_BAD_INPUT',
    );
    expectNovaError(
      () => approvalsRoute.handler({}, context('/workbench/dvs/pull-approvals?tenant=other')),
      'E_VALIDATION_FAILED',
    );

    const usageRoute = findRoute(captured.routes, 'GET', '/workbench/dvs/usage');
    const decisionsRoute = findRoute(captured.routes, 'GET', '/workbench/dvs/decisions');
    const usageReply = usageRoute.handler({}, context('/workbench/dvs/usage'));
    assert.ok(!(usageReply instanceof Promise));
    assert.equal(usageReply.applied, 11);
    assert.deepEqual(resultsOf(usageReply), {
      available: true,
      usage: samplePlane().usage,
    });

    const allDecisions = resultsOf(decisionsRoute.handler({}, context('/workbench/dvs/decisions')));
    assert.equal(allDecisions.available, true);
    assert.deepEqual(allDecisions.decisions, samplePlane().decisions);
    assert.equal(allDecisions.matched, 2);
    const scopedDecisions = resultsOf(
      decisionsRoute.handler(
        {},
        context('/workbench/dvs/decisions?connectorId=events-duckdb&limit=1'),
      ),
    );
    assert.deepEqual(scopedDecisions.decisions, [samplePlane().decisions[0]]);
    assert.equal(scopedDecisions.matched, 1);
    const missingDecisions = resultsOf(
      decisionsRoute.handler({}, context('/workbench/dvs/decisions?connectorId=missing')),
    );
    assert.deepEqual(missingDecisions.decisions, []);
    assert.equal(missingDecisions.matched, 0);
    expectNovaError(
      () => decisionsRoute.handler({}, context('/workbench/dvs/decisions?limit=0')),
      'E_VIEW_BAD_INPUT',
    );
    expectNovaError(
      () => decisionsRoute.handler({}, context('/workbench/dvs/decisions?connectorId=')),
      'E_VIEW_BAD_INPUT',
    );
    expectNovaError(
      () => decisionsRoute.handler({}, context('/workbench/dvs/decisions?tenant=other')),
      'E_VALIDATION_FAILED',
    );
  } finally {
    captured.cleanup();
  }
});

test('dvs decision query parsers enforce closed keys and bounds and filter newest-first pages', () => {
  assert.equal(DEFAULT_WORKBENCH_DVS_DECISION_LIMIT, 50);
  assert.equal(MAX_WORKBENCH_DVS_DECISION_LIMIT, 128);
  assert.equal(MAX_WORKBENCH_DVS_USAGE, 64);
  const plane = samplePlane();
  assert.deepEqual(
    parseWorkbenchDvsDecisionQuery(new URL('http://localhost/workbench/dvs/decisions')),
    { limit: 50 },
  );
  assert.deepEqual(
    parseWorkbenchDvsDecisionQuery(
      new URL('http://localhost/workbench/dvs/decisions?connectorId=events-duckdb&limit=1'),
    ),
    { connectorId: 'events-duckdb', limit: 1 },
  );
  expectNovaError(
    () => parseWorkbenchDvsDecisionQuery(new URL('http://localhost/workbench/dvs/decisions?extra=1')),
    'E_VALIDATION_FAILED',
    /not supported/,
  );
  expectNovaError(
    () => parseWorkbenchDvsDecisionQuery(new URL('http://localhost/workbench/dvs/decisions?connectorId=')),
    'E_VIEW_BAD_INPUT',
    /connectorId/,
  );
  expectNovaError(
    () =>
      parseWorkbenchDvsDecisionQuery(
        new URL(`http://localhost/workbench/dvs/decisions?connectorId=${'a'.repeat(65)}`),
      ),
    'E_VIEW_BAD_INPUT',
    /connectorId/,
  );
  expectNovaError(
    () => parseWorkbenchDvsDecisionQuery(new URL('http://localhost/workbench/dvs/decisions?limit=abc')),
    'E_VIEW_BAD_INPUT',
    /limit/,
  );
  expectNovaError(
    () => parseWorkbenchDvsDecisionQuery(new URL('http://localhost/workbench/dvs/decisions?limit=0')),
    'E_VIEW_BAD_INPUT',
    /limit/,
  );
  expectNovaError(
    () => parseWorkbenchDvsDecisionQuery(new URL('http://localhost/workbench/dvs/decisions?limit=129')),
    'E_VIEW_BAD_INPUT',
    /limit/,
  );
  assert.deepEqual(filterWorkbenchDvsDecisions(plane.decisions, { limit: 50 }), {
    decisions: plane.decisions,
    matched: 2,
  });
  assert.deepEqual(
    filterWorkbenchDvsDecisions(plane.decisions, { connectorId: 'orders-pg', limit: 50 }),
    { decisions: [plane.decisions[1]], matched: 1 },
  );
  assert.deepEqual(filterWorkbenchDvsDecisions(plane.decisions, { limit: 1 }), {
    decisions: [plane.decisions[0]],
    matched: 2,
  });
  assert.deepEqual(
    filterWorkbenchDvsDecisions(plane.decisions, { connectorId: 'missing', limit: 50 }),
    { decisions: [], matched: 0 },
  );
  assert.deepEqual(filterWorkbenchDvsDecisions([], { limit: 50 }), { decisions: [], matched: 0 });
});

test('dvs pull approval decision body accepts only an optional bounded reason', () => {
  assert.deepEqual([...WORKBENCH_DVS_PULL_APPROVAL_DECISIONS], ['approve', 'reject']);
  assert.equal(parseWorkbenchDvsPullApprovalDecisionBody(undefined), null);
  assert.equal(parseWorkbenchDvsPullApprovalDecisionBody(null), null);
  assert.equal(parseWorkbenchDvsPullApprovalDecisionBody({}), null);
  assert.equal(parseWorkbenchDvsPullApprovalDecisionBody({ reason: undefined }), null);
  assert.equal(parseWorkbenchDvsPullApprovalDecisionBody({ reason: null }), null);
  assert.equal(parseWorkbenchDvsPullApprovalDecisionBody({ reason: '   ' }), null);
  assert.equal(parseWorkbenchDvsPullApprovalDecisionBody({ reason: '  reviewed  ' }), 'reviewed');
  assert.equal(
    parseWorkbenchDvsPullApprovalDecisionBody({
      reason: 'x'.repeat(MAX_WORKBENCH_DVS_PULL_APPROVAL_REASON_LENGTH),
    })?.length,
    MAX_WORKBENCH_DVS_PULL_APPROVAL_REASON_LENGTH,
  );
  for (const body of [
    [],
    7,
    'approved',
    { nope: true },
    { reason: 7 },
    { reason: 'x'.repeat(MAX_WORKBENCH_DVS_PULL_APPROVAL_REASON_LENGTH + 1) },
  ]) {
    expectNovaError(
      () => parseWorkbenchDvsPullApprovalDecisionBody(body),
      'E_VIEW_BAD_INPUT',
      /DVS pull approval decision/,
    );
  }
});

test('dvs pull approval decision routes require control and honour role gates', async () => {
  const approvePath = '/workbench/dvs/pull-approvals/dvspull-5/approve';
  const rejectPath = '/workbench/dvs/pull-approvals/dvspull-5/reject';
  const missing = captureRoutes();
  try {
    const approve = findRoute(
      missing.routes,
      'POST',
      '/workbench/dvs/pull-approvals/:approvalId/approve',
    );
    await assert.rejects(
      async () => {
        await approve.handler({ approvalId: 'dvspull-5' }, context(approvePath, { method: 'POST' }));
      },
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VIEW_BACKEND_UNAVAILABLE');
        return true;
      },
    );
  } finally {
    missing.cleanup();
  }

  const calls: Array<readonly [string, string, string | null, string]> = [];
  const control: WorkbenchDvsPullApprovalControl = {
    approve: (approvalId, reason, actor) => {
      calls.push(['approve', approvalId, reason, actor]);
      return Promise.resolve(sampleApproval(approvalId, 'approved', { decidedBy: actor }));
    },
    reject: (approvalId, reason, actor) => {
      calls.push(['reject', approvalId, reason, actor]);
      return sampleApproval(approvalId, 'rejected', { decidedBy: actor });
    },
  };
  const captured = captureRoutes(samplePlane, {
    dvsPullApprovalControl: control,
    dvsPullApprovalRoles: ['ops'],
  });
  try {
    const approve = findRoute(
      captured.routes,
      'POST',
      '/workbench/dvs/pull-approvals/:approvalId/approve',
    );
    const reject = findRoute(
      captured.routes,
      'POST',
      '/workbench/dvs/pull-approvals/:approvalId/reject',
    );

    await assert.rejects(
      async () => {
        await approve.handler({ approvalId: 'dvspull-5' }, context(approvePath, { method: 'POST' }));
      },
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VIEW_FORBIDDEN');
        assert.equal(error.status, 403);
        return true;
      },
    );
    await assert.rejects(
      async () => {
        await reject.handler(
          { approvalId: 'dvspull-5' },
          context(rejectPath, { method: 'POST', headers: { 'x-novadb-roles': 'viewer' } }),
        );
      },
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VIEW_FORBIDDEN');
        return true;
      },
    );
    assert.equal(calls.length, 0);

    const approvedReply = await approve.handler(
      { approvalId: 'dvspull-5' },
      context(approvePath, {
        method: 'POST',
        headers: { 'x-novadb-roles': 'ops' },
        principal: 'alice@platform',
        body: { reason: '  reviewed  ' },
      }),
    );
    assert.equal(approvedReply.status, 200);
    assert.equal(approvedReply.applied, 11);
    const approvedResults = resultsOf(approvedReply);
    assert.equal(
      (approvedResults.approval as WorkbenchDvsPullApprovalObservation).state,
      'approved',
    );
    assert.equal(
      (approvedResults.approval as WorkbenchDvsPullApprovalObservation).decidedBy,
      'alice@platform',
    );

    const rejectedReply = await reject.handler(
      { approvalId: 'dvspull-5' },
      context(rejectPath, {
        method: 'POST',
        headers: { 'x-novadb-roles': 'ops' },
        principal: 'carol@platform',
      }),
    );
    assert.equal(rejectedReply.status, 200);
    assert.equal(
      (resultsOf(rejectedReply).approval as WorkbenchDvsPullApprovalObservation).state,
      'rejected',
    );
    assert.deepEqual(calls, [
      ['approve', 'dvspull-5', 'reviewed', 'alice@platform'],
      ['reject', 'dvspull-5', null, 'carol@platform'],
    ]);

    await assert.rejects(
      async () => {
        await approve.handler(
          { approvalId: 'dvspull-5' },
          context(`${approvePath}?force=1`, {
            method: 'POST',
            headers: { 'x-novadb-roles': 'ops' },
          }),
        );
      },
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VALIDATION_FAILED');
        assert.equal(error.status, 400);
        return true;
      },
    );
    await assert.rejects(
      async () => {
        await approve.handler(
          { approvalId: 'dvspull-5' },
          context(approvePath, {
            method: 'POST',
            headers: { 'x-novadb-roles': 'ops' },
            body: { nope: true },
          }),
        );
      },
      (error: unknown) => {
        assert.ok(error instanceof NovaError);
        assert.equal(error.code, 'E_VIEW_BAD_INPUT');
        assert.equal(error.status, 422);
        return true;
      },
    );
  } finally {
    captured.cleanup();
  }
});
