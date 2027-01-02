import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  DEFAULT_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT,
  DEFAULT_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT,
  MAX_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT,
  MAX_WORKBENCH_AWS_CONNECTOR_ID_LENGTH,
  MAX_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT,
  MAX_WORKBENCH_AWS_PUSH_APPROVAL_REASON_LENGTH,
  NovaError,
  WORKBENCH_AWS_CONNECTOR_ACTIONS,
  WORKBENCH_AWS_CONNECTOR_APPROVAL_POLICIES,
  WORKBENCH_AWS_PUSH_APPROVAL_DECISIONS,
  WORKBENCH_AWS_PUSH_APPROVAL_STATES,
  WorkbenchAwsStreamSignalHub,
  createWorkbenchGateway,
  filterWorkbenchAwsConnectorAudit,
  filterWorkbenchAwsPushApprovals,
  isWorkbenchAwsConnectorAction,
  isWorkbenchAwsPushApprovalState,
  parseWorkbenchAwsConnectorAuditQuery,
  parseWorkbenchAwsConnectorListQuery,
  parseWorkbenchAwsPushApprovalDecisionBody,
  parseWorkbenchAwsPushApprovalQuery,
  summarizeWorkbenchAwsPushApprovals,
  workbenchAwsConnectorPlaneDigest,
  type WorkbenchAwsConnectorAuditEntryObservation,
  type WorkbenchAwsConnectorObservation,
  type WorkbenchAwsConnectorPlaneObservation,
  type WorkbenchAwsPushApprovalControl,
  type WorkbenchAwsPushApprovalObservation,
  type WorkbenchAwsStreamJournal,
  type WorkbenchAwsStreamJournalEntry,
  type WorkbenchAwsStreamSignal,
  type WorkbenchAwsStreamSignalSource,
  type WorkbenchGatewayHost,
  type WorkbenchGatewayOptions,
  type WorkbenchHttpReply,
  type WorkbenchStreamResponse,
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
  overrides: Partial<WorkbenchAwsConnectorObservation> = {},
): WorkbenchAwsConnectorObservation {
  return {
    id: 'orders-bucket',
    kind: 's3',
    location: 's3://orders-bucket',
    credentialsRef: 'aws://default',
    priority: 100,
    approval: 'none',
    approvalQuorum: null,
    approvalApprovers: null,
    approvalGroups: null,
    approvalTtlMs: null,
    capabilities: ['batch-read', 'batch-write'],
    ...overrides,
  };
}

function sampleAuditEntry(
  seq: number,
  action: WorkbenchAwsConnectorAuditEntryObservation['action'],
  overrides: Partial<WorkbenchAwsConnectorAuditEntryObservation> = {},
): WorkbenchAwsConnectorAuditEntryObservation {
  return {
    seq,
    at: 1000 + seq,
    action,
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    digest: String(seq).repeat(64).slice(0, 64),
    hash: String(seq + 1)
      .repeat(64)
      .slice(0, 64),
    ...overrides,
  };
}

function sampleApproval(
  approvalId: string,
  state: WorkbenchAwsPushApprovalObservation['state'],
  overrides: Partial<WorkbenchAwsPushApprovalObservation> = {},
): WorkbenchAwsPushApprovalObservation {
  return {
    approvalId,
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    state,
    requestedBy: 'bob@platform',
    requestedAt: 1000,
    expiresAt: 86_401_000,
    quorum: 1,
    reason: null,
    decisionReason: null,
    itemCount: 1,
    groups: null,
    approvals: [],
    decidedBy: null,
    decidedAt: null,
    result: null,
    error: null,
    history: [{ event: 'requested', at: 1000, actor: 'bob@platform', reason: null }],
    ...overrides,
  };
}

function samplePlane(): WorkbenchAwsConnectorPlaneObservation {
  return {
    connectors: [
      sampleConnector(),
      sampleConnector({
        id: 'events-queue',
        kind: 'sqs',
        location: 'https://sqs.us-east-1.amazonaws.com/123456789012/events',
        credentialsRef: 'aws://events',
        priority: 250,
        approval: 'required',
        approvalQuorum: 2,
        approvalApprovers: ['ops@platform', 'sre@platform'],
        approvalTtlMs: 60000,
        capabilities: ['batch-read', 'batch-write'],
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
      sampleAuditEntry(2, 'register', { connectorId: 'events-queue', connectorKind: 'sqs' }),
      sampleAuditEntry(3, 'update', { connectorId: 'events-queue', connectorKind: 'sqs' }),
      sampleAuditEntry(4, 'remove'),
    ],
    approvals: [
      sampleApproval('awspush-5', 'pending', { requestedAt: 5000, reason: 'rotate values' }),
      sampleApproval('awspush-4', 'completed', {
        connectorId: 'events-queue',
        connectorKind: 'sqs',
        requestedAt: 4000,
        decidedBy: 'alice@platform',
        decidedAt: 4100,
        itemCount: 3,
        result: { applied: 3, degraded: false },
      }),
      sampleApproval('awspush-3', 'failed', {
        requestedAt: 3000,
        decidedBy: 'alice@platform',
        decidedAt: 3100,
        decisionReason: 'approved for retry',
        error: { code: 'E_AWS_CONNECTOR_FAILED', detail: 'service unavailable' },
      }),
      sampleApproval('awspush-2', 'rejected', {
        connectorId: 'events-queue',
        connectorKind: 'sqs',
        requestedAt: 2000,
        decidedBy: 'bob@platform',
        decidedAt: 2100,
        decisionReason: 'not needed',
      }),
      sampleApproval('awspush-1', 'approved', {
        requestedAt: 1000,
        decidedBy: 'alice@platform',
        decidedAt: 1100,
      }),
      sampleApproval('awspush-0', 'expired', {
        requestedBy: 'dave@platform',
        requestedAt: 900,
        expiresAt: 86_400_900,
        history: [
          { event: 'requested', at: 900, actor: 'dave@platform', reason: null },
          { event: 'expired', at: 86_400_900, actor: null, reason: null },
        ],
      }),
    ],
    audit: {
      entries: 17,
      head: { seq: 17, digest: 'a'.repeat(64) },
      anchor: null,
      valid: true,
    },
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

test('aws connector observation query parsers enforce closed keys and bounds', () => {
  assert.deepEqual([...WORKBENCH_AWS_CONNECTOR_APPROVAL_POLICIES], ['none', 'required']);
  assert.deepEqual(
    [...WORKBENCH_AWS_PUSH_APPROVAL_STATES],
    ['pending', 'approved', 'completed', 'failed', 'rejected', 'expired'],
  );
  for (const state of WORKBENCH_AWS_PUSH_APPROVAL_STATES) {
    assert.equal(isWorkbenchAwsPushApprovalState(state), true);
  }
  assert.equal(isWorkbenchAwsPushApprovalState('withdrawn'), false);

  parseWorkbenchAwsConnectorListQuery(new URL('http://localhost/workbench/aws/connectors'));
  expectNovaError(
    () => parseWorkbenchAwsConnectorListQuery(new URL('http://localhost/x?limit=1')),
    'E_VALIDATION_FAILED',
    /limit/,
  );
  expectNovaError(
    () => parseWorkbenchAwsConnectorListQuery(new URL('http://localhost/x?extra=1&other=2')),
    'E_VALIDATION_FAILED',
    /extra, other/,
  );

  assert.deepEqual(parseWorkbenchAwsPushApprovalQuery(new URL('http://localhost/x')), {
    limit: DEFAULT_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT,
  });
  assert.deepEqual(
    parseWorkbenchAwsPushApprovalQuery(
      new URL('http://localhost/x?state=pending&connectorId=orders-bucket&limit=1'),
    ),
    { state: 'pending', connectorId: 'orders-bucket', limit: 1 },
  );
  assert.deepEqual(
    parseWorkbenchAwsPushApprovalQuery(
      new URL(`http://localhost/x?limit=${MAX_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT}`),
    ),
    { limit: MAX_WORKBENCH_AWS_PUSH_APPROVAL_LIMIT },
  );
  expectNovaError(
    () => parseWorkbenchAwsPushApprovalQuery(new URL('http://localhost/x?state=withdrawn')),
    'E_VIEW_BAD_INPUT',
    /state must be one of/,
  );
  expectNovaError(
    () => parseWorkbenchAwsPushApprovalQuery(new URL('http://localhost/x?connectorId=')),
    'E_VIEW_BAD_INPUT',
    /connectorId/,
  );
  expectNovaError(
    () =>
      parseWorkbenchAwsPushApprovalQuery(
        new URL(`http://localhost/x?connectorId=${'a'.repeat(MAX_WORKBENCH_AWS_CONNECTOR_ID_LENGTH + 1)}`),
      ),
    'E_VIEW_BAD_INPUT',
    /connectorId/,
  );
  for (const limit of ['0', '129', 'abc', '-1', '1.5']) {
    expectNovaError(
      () => parseWorkbenchAwsPushApprovalQuery(new URL(`http://localhost/x?limit=${limit}`)),
      'E_VIEW_BAD_INPUT',
      /limit must be an integer/,
    );
  }
  expectNovaError(
    () => parseWorkbenchAwsPushApprovalQuery(new URL('http://localhost/x?extra=1')),
    'E_VALIDATION_FAILED',
    /query parameter extra is not supported here/,
  );
});

test('aws connector audit query parsers and filters page one snapshot deterministically', () => {
  assert.deepEqual([...WORKBENCH_AWS_CONNECTOR_ACTIONS], ['register', 'update', 'remove']);
  for (const action of WORKBENCH_AWS_CONNECTOR_ACTIONS) {
    assert.equal(isWorkbenchAwsConnectorAction(action), true);
  }
  assert.equal(isWorkbenchAwsConnectorAction('delete'), false);

  assert.deepEqual(parseWorkbenchAwsConnectorAuditQuery(new URL('http://localhost/x')), {
    limit: DEFAULT_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT,
  });
  assert.deepEqual(
    parseWorkbenchAwsConnectorAuditQuery(
      new URL('http://localhost/x?action=update&connectorId=events-queue&after=2&limit=1'),
    ),
    { action: 'update', connectorId: 'events-queue', after: 2, limit: 1 },
  );
  assert.deepEqual(
    parseWorkbenchAwsConnectorAuditQuery(
      new URL(`http://localhost/x?after=0&limit=${MAX_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT}`),
    ),
    { after: 0, limit: MAX_WORKBENCH_AWS_CONNECTOR_AUDIT_LIMIT },
  );
  expectNovaError(
    () => parseWorkbenchAwsConnectorAuditQuery(new URL('http://localhost/x?action=delete')),
    'E_VIEW_BAD_INPUT',
    /action must be one of/,
  );
  for (const connectorId of ['', 'a'.repeat(MAX_WORKBENCH_AWS_CONNECTOR_ID_LENGTH + 1)]) {
    expectNovaError(
      () =>
        parseWorkbenchAwsConnectorAuditQuery(
          new URL(`http://localhost/x?connectorId=${encodeURIComponent(connectorId)}`),
        ),
      'E_VIEW_BAD_INPUT',
      /connectorId/,
    );
  }
  for (const after of ['abc', '-1', '1.5', '1e3', '9'.repeat(30)]) {
    expectNovaError(
      () => parseWorkbenchAwsConnectorAuditQuery(new URL(`http://localhost/x?after=${after}`)),
      'E_VIEW_BAD_INPUT',
      /after must be a non-negative integer/,
    );
  }
  for (const limit of ['0', '129', 'abc', '-1', '1.5']) {
    expectNovaError(
      () => parseWorkbenchAwsConnectorAuditQuery(new URL(`http://localhost/x?limit=${limit}`)),
      'E_VIEW_BAD_INPUT',
      /limit must be an integer/,
    );
  }
  expectNovaError(
    () => parseWorkbenchAwsConnectorAuditQuery(new URL('http://localhost/x?extra=1')),
    'E_VALIDATION_FAILED',
    /query parameter extra is not supported here/,
  );

  const plane = samplePlane();
  assert.deepEqual(
    filterWorkbenchAwsConnectorAudit(plane.connectorEntries, { limit: 50 }).entries.map(
      (entry) => entry.seq,
    ),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    filterWorkbenchAwsConnectorAudit(plane.connectorEntries, { action: 'update', limit: 50 }).entries.map(
      (entry) => entry.seq,
    ),
    [3],
  );
  assert.deepEqual(
    filterWorkbenchAwsConnectorAudit(plane.connectorEntries, {
      connectorId: 'events-queue',
      limit: 50,
    }).entries.map((entry) => entry.seq),
    [2, 3],
  );
  const paged = filterWorkbenchAwsConnectorAudit(plane.connectorEntries, { after: 1, limit: 2 });
  assert.deepEqual(paged.entries.map((entry) => entry.seq), [2, 3]);
  assert.equal(paged.matched, 3);
  assert.equal(paged.nextAfter, 3);
  const tail = filterWorkbenchAwsConnectorAudit(plane.connectorEntries, { after: 1, limit: 3 });
  assert.deepEqual(tail.entries.map((entry) => entry.seq), [2, 3, 4]);
  assert.equal(tail.matched, 3);
  assert.equal(tail.nextAfter, null);
  assert.deepEqual(filterWorkbenchAwsConnectorAudit(plane.connectorEntries, { after: 99, limit: 50 }), {
    entries: [],
    matched: 0,
    nextAfter: null,
  });
  assert.deepEqual(filterWorkbenchAwsConnectorAudit([], { limit: 50 }), {
    entries: [],
    matched: 0,
    nextAfter: null,
  });
});

test('aws push approval filters and summaries narrow one snapshot deterministically', () => {
  const plane = samplePlane();
  assert.deepEqual(
    filterWorkbenchAwsPushApprovals(plane.approvals, { limit: 50 }).map((entry) => entry.approvalId),
    ['awspush-5', 'awspush-4', 'awspush-3', 'awspush-2', 'awspush-1', 'awspush-0'],
  );
  assert.deepEqual(
    filterWorkbenchAwsPushApprovals(plane.approvals, { state: 'rejected', limit: 50 }).map(
      (entry) => entry.approvalId,
    ),
    ['awspush-2'],
  );
  assert.deepEqual(
    filterWorkbenchAwsPushApprovals(plane.approvals, { state: 'expired', limit: 50 }).map(
      (entry) => entry.approvalId,
    ),
    ['awspush-0'],
  );
  assert.deepEqual(
    filterWorkbenchAwsPushApprovals(plane.approvals, { connectorId: 'events-queue', limit: 50 }).map(
      (entry) => entry.approvalId,
    ),
    ['awspush-4', 'awspush-2'],
  );
  assert.deepEqual(
    filterWorkbenchAwsPushApprovals(plane.approvals, {
      connectorId: 'events-queue',
      state: 'completed',
      limit: 50,
    }).map((entry) => entry.approvalId),
    ['awspush-4'],
  );
  assert.deepEqual(
    filterWorkbenchAwsPushApprovals(plane.approvals, { limit: 2 }).map((entry) => entry.approvalId),
    ['awspush-5', 'awspush-4'],
  );
  assert.deepEqual(
    filterWorkbenchAwsPushApprovals([], { state: 'pending', limit: 10 }),
    [],
  );

  assert.deepEqual(summarizeWorkbenchAwsPushApprovals(plane.approvals), {
    pending: 1,
    approved: 1,
    completed: 1,
    failed: 1,
    rejected: 1,
    expired: 1,
    total: 6,
  });
  assert.deepEqual(summarizeWorkbenchAwsPushApprovals(plane.approvals, 'events-queue'), {
    pending: 0,
    approved: 0,
    completed: 1,
    failed: 0,
    rejected: 1,
    expired: 0,
    total: 2,
  });
  assert.deepEqual(summarizeWorkbenchAwsPushApprovals([], 'orders-bucket'), {
    pending: 0,
    approved: 0,
    completed: 0,
    failed: 0,
    rejected: 0,
    expired: 0,
    total: 0,
  });
  const first = workbenchAwsConnectorPlaneDigest(plane);
  assert.match(first, /^[0-9a-f]{16}$/);
  assert.equal(workbenchAwsConnectorPlaneDigest(samplePlane()), first);
  assert.equal(workbenchAwsConnectorPlaneDigest(null), workbenchAwsConnectorPlaneDigest(null));
  assert.notEqual(first, workbenchAwsConnectorPlaneDigest(null));
  assert.notEqual(first, workbenchAwsConnectorPlaneDigest({ ...plane, connectors: [] }));
  const withGrant = samplePlane();
  const pendingIndex = withGrant.approvals.findIndex((entry) => entry.state === 'pending');
  const pendingEntry = withGrant.approvals[pendingIndex]!;
  assert.equal(pendingEntry.quorum, 1);
  assert.deepEqual(pendingEntry.approvals, []);
  const grantedPlane: WorkbenchAwsConnectorPlaneObservation = {
    ...withGrant,
    approvals: withGrant.approvals.map((entry, index) =>
      index === pendingIndex
        ? {
            ...entry,
            quorum: 2,
            approvals: [{ actor: 'alice@platform', at: 5100, reason: 'first look' }],
          }
        : entry,
    ),
  };
  assert.notEqual(workbenchAwsConnectorPlaneDigest(grantedPlane), first);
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
  awsConnectorPlane?: () => WorkbenchAwsConnectorPlaneObservation | null,
  controls: Pick<
    WorkbenchGatewayOptions,
    'awsPushApprovalControl' | 'awsPushApprovalRoles' | 'awsStreamJournal' | 'awsStreamSignals'
  > = {},
): {
  routes: CapturedRoute[];
  cleanup(): void;
} {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-'));
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir,
    ...(awsConnectorPlane === undefined ? {} : { awsConnectorPlane }),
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

test('aws connector routes report unavailable without a host source', () => {
  const captured = captureRoutes();
  try {
    const connectors = findRoute(captured.routes, 'GET', '/workbench/aws/connectors');
    const approvals = findRoute(captured.routes, 'GET', '/workbench/aws/push-approvals');
    const audit = findRoute(captured.routes, 'GET', '/workbench/aws/connector-audit');
    assert.deepEqual(resultsOf(connectors.handler({}, context('/workbench/aws/connectors'))), {
      available: false,
      connectors: [],
      audit: { entries: 0, head: null, anchor: null, valid: true },
      connectorAudit: { entries: 0, head: null, anchor: null, valid: true },
    });
    const auditReply = audit.handler({}, context('/workbench/aws/connector-audit'));
    assert.ok(!(auditReply instanceof Promise));
    assert.equal(auditReply.applied, 11);
    assert.deepEqual(resultsOf(auditReply), {
      available: false,
      entries: [],
      matched: 0,
      nextAfter: null,
    });
    expectNovaError(
      () => audit.handler({}, context('/workbench/aws/connector-audit?extra=1')),
      'E_VALIDATION_FAILED',
    );
    expectNovaError(
      () => audit.handler({}, context('/workbench/aws/connector-audit?action=delete')),
      'E_VIEW_BAD_INPUT',
    );
    const approvalReply = approvals.handler({}, context('/workbench/aws/push-approvals'));
    assert.ok(!(approvalReply instanceof Promise));
    assert.equal(approvalReply.applied, 11);
    assert.deepEqual(resultsOf(approvalReply), {
      available: false,
      approvals: [],
      counts: {
        pending: 0,
        approved: 0,
        completed: 0,
        failed: 0,
        rejected: 0,
        expired: 0,
        total: 0,
      },
    });
    expectNovaError(
      () => approvals.handler({}, context('/workbench/aws/push-approvals?state=withdrawn')),
      'E_VIEW_BAD_INPUT',
    );
    expectNovaError(
      () => connectors.handler({}, context('/workbench/aws/connectors?limit=1')),
      'E_VALIDATION_FAILED',
    );
  } finally {
    captured.cleanup();
  }

  const nullSource = captureRoutes(() => null);
  try {
    const connectors = findRoute(nullSource.routes, 'GET', '/workbench/aws/connectors');
    const approvals = findRoute(nullSource.routes, 'GET', '/workbench/aws/push-approvals');
    const audit = findRoute(nullSource.routes, 'GET', '/workbench/aws/connector-audit');
    const connectorsResults = resultsOf(connectors.handler({}, context('/workbench/aws/connectors')));
    assert.equal(connectorsResults.available, false);
    assert.deepEqual(connectorsResults.connectorAudit, {
      entries: 0,
      head: null,
      anchor: null,
      valid: true,
    });
    assert.equal(
      resultsOf(approvals.handler({}, context('/workbench/aws/push-approvals'))).available,
      false,
    );
    assert.equal(
      resultsOf(audit.handler({}, context('/workbench/aws/connector-audit'))).available,
      false,
    );
  } finally {
    nullSource.cleanup();
  }
});

test('aws connector routes project connectors, filter approvals and scope counts', () => {
  const captured = captureRoutes(samplePlane);
  try {
    const connectorsRoute = findRoute(captured.routes, 'GET', '/workbench/aws/connectors');
    const approvalsRoute = findRoute(captured.routes, 'GET', '/workbench/aws/push-approvals');
    const auditRoute = findRoute(captured.routes, 'GET', '/workbench/aws/connector-audit');

    const connectorsReply = connectorsRoute.handler({}, context('/workbench/aws/connectors'));
    assert.ok(!(connectorsReply instanceof Promise));
    assert.equal(connectorsReply.applied, 11);
    assert.deepEqual(resultsOf(connectorsReply), {
      available: true,
      connectors: samplePlane().connectors,
      audit: samplePlane().audit,
      connectorAudit: samplePlane().connectorAudit,
    });

    const allAudit = resultsOf(auditRoute.handler({}, context('/workbench/aws/connector-audit')));
    assert.equal(allAudit.available, true);
    assert.equal((allAudit.entries as readonly unknown[]).length, 4);
    assert.equal(allAudit.matched, 4);
    assert.equal(allAudit.nextAfter, null);
    const pagedAudit = resultsOf(
      auditRoute.handler({}, context('/workbench/aws/connector-audit?after=1&limit=2')),
    );
    assert.deepEqual(
      (pagedAudit.entries as readonly WorkbenchAwsConnectorAuditEntryObservation[]).map(
        (entry) => entry.seq,
      ),
      [2, 3],
    );
    assert.equal(pagedAudit.matched, 3);
    assert.equal(pagedAudit.nextAfter, 3);
    const filteredAudit = resultsOf(
      auditRoute.handler(
        {},
        context('/workbench/aws/connector-audit?action=register&connectorId=events-queue'),
      ),
    );
    assert.deepEqual(
      (filteredAudit.entries as readonly WorkbenchAwsConnectorAuditEntryObservation[]).map(
        (entry) => entry.seq,
      ),
      [2],
    );
    assert.equal(filteredAudit.matched, 1);
    assert.equal(filteredAudit.nextAfter, null);
    expectNovaError(
      () => auditRoute.handler({}, context('/workbench/aws/connector-audit?limit=0')),
      'E_VIEW_BAD_INPUT',
    );

    const allReply = approvalsRoute.handler({}, context('/workbench/aws/push-approvals'));
    assert.ok(!(allReply instanceof Promise));
    assert.equal(allReply.applied, 11);
    const all = resultsOf(allReply);
    assert.equal(all.available, true);
    assert.deepEqual(
      (all.approvals as readonly WorkbenchAwsPushApprovalObservation[]).map(
        (entry) => entry.approvalId,
      ),
      ['awspush-5', 'awspush-4', 'awspush-3', 'awspush-2', 'awspush-1', 'awspush-0'],
    );
    assert.deepEqual(all.counts, {
      pending: 1,
      approved: 1,
      completed: 1,
      failed: 1,
      rejected: 1,
      expired: 1,
      total: 6,
    });

    const scoped = resultsOf(
      approvalsRoute.handler(
        {},
        context('/workbench/aws/push-approvals?connectorId=events-queue&state=rejected&limit=1'),
      ),
    );
    assert.deepEqual(
      (scoped.approvals as readonly WorkbenchAwsPushApprovalObservation[]).map(
        (entry) => entry.approvalId,
      ),
      ['awspush-2'],
    );
    assert.deepEqual(scoped.counts, {
      pending: 0,
      approved: 0,
      completed: 1,
      failed: 0,
      rejected: 1,
      expired: 0,
      total: 2,
    });

    const limited = resultsOf(
      approvalsRoute.handler({}, context('/workbench/aws/push-approvals?limit=2')),
    );
    assert.equal((limited.approvals as readonly unknown[]).length, 2);

    const unknown = resultsOf(
      approvalsRoute.handler({}, context('/workbench/aws/push-approvals?connectorId=missing')),
    );
    assert.deepEqual(unknown.approvals, []);
    assert.deepEqual(unknown.counts, {
      pending: 0,
      approved: 0,
      completed: 0,
      failed: 0,
      rejected: 0,
      expired: 0,
      total: 0,
    });

    expectNovaError(
      () => approvalsRoute.handler({}, context('/workbench/aws/push-approvals?limit=0')),
      'E_VIEW_BAD_INPUT',
    );
    expectNovaError(
      () => approvalsRoute.handler({}, context('/workbench/aws/push-approvals?tenant=other')),
      'E_VALIDATION_FAILED',
    );
  } finally {
    captured.cleanup();
  }
});

test('aws push approval decision body accepts only an optional bounded reason', () => {
  assert.deepEqual([...WORKBENCH_AWS_PUSH_APPROVAL_DECISIONS], ['approve', 'reject']);
  assert.equal(parseWorkbenchAwsPushApprovalDecisionBody(undefined), null);
  assert.equal(parseWorkbenchAwsPushApprovalDecisionBody(null), null);
  assert.equal(parseWorkbenchAwsPushApprovalDecisionBody({}), null);
  assert.equal(parseWorkbenchAwsPushApprovalDecisionBody({ reason: undefined }), null);
  assert.equal(parseWorkbenchAwsPushApprovalDecisionBody({ reason: null }), null);
  assert.equal(parseWorkbenchAwsPushApprovalDecisionBody({ reason: '   ' }), null);
  assert.equal(parseWorkbenchAwsPushApprovalDecisionBody({ reason: '  reviewed  ' }), 'reviewed');
  assert.equal(
    parseWorkbenchAwsPushApprovalDecisionBody({
      reason: 'x'.repeat(MAX_WORKBENCH_AWS_PUSH_APPROVAL_REASON_LENGTH),
    })?.length,
    MAX_WORKBENCH_AWS_PUSH_APPROVAL_REASON_LENGTH,
  );
  for (const body of [
    [],
    7,
    'approved',
    { nope: true },
    { reason: 7 },
    { reason: 'x'.repeat(MAX_WORKBENCH_AWS_PUSH_APPROVAL_REASON_LENGTH + 1) },
  ]) {
    expectNovaError(
      () => parseWorkbenchAwsPushApprovalDecisionBody(body),
      'E_VIEW_BAD_INPUT',
      /AWS push approval decision/,
    );
  }
});

test('aws push approval decision routes require control and honour role gates', async () => {
  const approvePath = '/workbench/aws/push-approvals/awspush-5/approve';
  const rejectPath = '/workbench/aws/push-approvals/awspush-5/reject';
  const missing = captureRoutes();
  try {
    const approve = findRoute(missing.routes, 'POST', '/workbench/aws/push-approvals/:approvalId/approve');
    await assert.rejects(
      async () => {
        await approve.handler({ approvalId: 'awspush-5' }, context(approvePath, { method: 'POST' }));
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
  const control: WorkbenchAwsPushApprovalControl = {
    approve: (approvalId, reason, actor) => {
      calls.push(['approve', approvalId, reason, actor]);
      return Promise.resolve(sampleApproval(approvalId, 'completed', { decidedBy: actor }));
    },
    reject: (approvalId, reason, actor) => {
      calls.push(['reject', approvalId, reason, actor]);
      return Promise.resolve(sampleApproval(approvalId, 'rejected', { decidedBy: actor }));
    },
  };
  const captured = captureRoutes(samplePlane, {
    awsPushApprovalControl: control,
    awsPushApprovalRoles: ['ops'],
  });
  try {
    const approve = findRoute(captured.routes, 'POST', '/workbench/aws/push-approvals/:approvalId/approve');
    const reject = findRoute(captured.routes, 'POST', '/workbench/aws/push-approvals/:approvalId/reject');

    await assert.rejects(
      async () => {
        await approve.handler({ approvalId: 'awspush-5' }, context(approvePath, { method: 'POST' }));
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
          { approvalId: 'awspush-5' },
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
      { approvalId: 'awspush-5' },
      context(approvePath, {
        method: 'POST',
        headers: { 'x-novadb-roles': 'viewer, ops' },
        principal: 'alice@platform',
        body: { reason: '  reviewed  ' },
      }),
    );
    assert.equal(approvedReply.status, 200);
    assert.equal(approvedReply.applied, 11);
    const approvedResults = resultsOf(approvedReply);
    assert.equal(
      (approvedResults.approval as WorkbenchAwsPushApprovalObservation).state,
      'completed',
    );

    const rejectedReply = await reject.handler(
      { approvalId: 'awspush-5' },
      context(rejectPath, {
        method: 'POST',
        headers: { 'x-novadb-roles': 'ops' },
        principal: 'carol@platform',
      }),
    );
    assert.equal(rejectedReply.status, 200);
    assert.equal(
      (resultsOf(rejectedReply).approval as WorkbenchAwsPushApprovalObservation).state,
      'rejected',
    );
    assert.deepEqual(calls, [
      ['approve', 'awspush-5', 'reviewed', 'alice@platform'],
      ['reject', 'awspush-5', null, 'carol@platform'],
    ]);

    await assert.rejects(
      async () => {
        await approve.handler(
          { approvalId: 'awspush-5' },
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
          { approvalId: 'awspush-5' },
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

interface StreamRecorder {
  readonly headers: Record<string, string>[];
  readonly chunks: string[];
  ended: boolean;
  writeHead(status: number, headers: Readonly<Record<string, string>>): void;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): void;
  emitClose(): void;
  flushHeaders(): void;
}

function streamRecorder(): StreamRecorder {
  let closeListener: (() => void) | null = null;
  const headers: Record<string, string>[] = [];
  const chunks: string[] = [];
  const recorder: StreamRecorder = {
    headers,
    chunks,
    ended: false,
    writeHead(_status: number, incoming: Readonly<Record<string, string>>): void {
      headers.push({ ...incoming });
    },
    write(chunk: string): boolean {
      chunks.push(chunk);
      return true;
    },
    end(): void {
      recorder.ended = true;
    },
    on(event: 'close', listener: () => void): void {
      assert.equal(event, 'close');
      closeListener = listener;
    },
    emitClose(): void {
      closeListener?.();
    },
    flushHeaders(): void {
      headers.push({ flushed: 'true' });
    },
  };
  return recorder;
}

function framesOf(recorder: StreamRecorder): { id: string | null; event: string; data: string }[] {
  return recorder.chunks
    .join('')
    .split('\n\n')
    .filter((frame) => frame.length > 0 && !frame.startsWith(':'))
    .map((frame) => {
      let id: string | null = null;
      let event = 'message';
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('id: ')) id = line.slice(4);
        else if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      return { id, event, data };
    });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition was not reached in time');
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

test('aws connector stream validates bounds and streams ready, change, timeout and close frames', async () => {
  const missing = captureRoutes();
  try {
    const route = findRoute(missing.routes, 'GET', '/workbench/aws/connectors/stream');
    expectNovaError(
      () => route.handler({}, context('/workbench/aws/connectors/stream')),
      'E_VIEW_BACKEND_UNAVAILABLE',
    );
  } finally {
    missing.cleanup();
  }

  let observation: WorkbenchAwsConnectorPlaneObservation | null = samplePlane();
  let failSource = false;
  const captured = captureRoutes(() => {
    if (failSource) throw new Error('source down');
    return observation;
  });
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/aws/connectors/stream');
    for (const query of [
      '?extra=1',
      '?intervalMs=49',
      '?intervalMs=60001',
      '?timeoutMs=0',
      '?timeoutMs=120001',
      '?maxEvents=0',
      '?maxEvents=101',
      '?heartbeatMs=49',
      '?heartbeatMs=60001',
    ]) {
      expectNovaError(
        () => stream.handler({}, context(`/workbench/aws/connectors/stream${query}`)),
        query.includes('extra') ? 'E_VALIDATION_FAILED' : 'E_VIEW_BAD_INPUT',
      );
    }

    const reply = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=2000&maxEvents=2'),
      ),
    );
    assert.equal(reply.status, 200);
    assert.equal(reply.applied, 11);
    assert.equal(reply.results, null);
    assert.ok(reply.stream !== undefined);
    const recorder = streamRecorder();
    reply.stream!(recorder);
    assert.deepEqual(recorder.headers, [
      {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-workbench-transport': 'sse',
        'x-accel-buffering': 'no',
      },
      { flushed: 'true' },
    ]);
    const readyFrames = framesOf(recorder);
    assert.equal(readyFrames.length, 1);
    assert.equal(readyFrames[0]?.event, 'ready');
    const initialDigest = readyFrames[0]?.id ?? '';
    assert.equal(initialDigest, workbenchAwsConnectorPlaneDigest(observation));
    assert.equal(JSON.parse(readyFrames[0]!.data).digest, initialDigest);

    observation = { ...samplePlane(), connectors: [] };
    await waitFor(() => framesOf(recorder).length >= 3);
    const changed = framesOf(recorder);
    assert.equal(changed[1]?.event, 'change');
    const changedDigest = changed[1]?.id ?? '';
    assert.equal(changedDigest, workbenchAwsConnectorPlaneDigest(observation));
    assert.notEqual(changedDigest, initialDigest);
    assert.equal(JSON.parse(changed[1]!.data).digest, changedDigest);
    assert.equal(changed[2]?.event, 'closed');
    assert.deepEqual(JSON.parse(changed[2]!.data), { reason: 'max_events' });
    assert.equal(recorder.ended, true);
    recorder.emitClose();

    observation = samplePlane();
    const timed = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/aws/connectors/stream?intervalMs=200&timeoutMs=160&maxEvents=5&heartbeatMs=50',
        ),
      ),
    );
    const idle = streamRecorder();
    timed.stream!(idle);
    await waitFor(() => idle.ended);
    const idleFrames = framesOf(idle);
    assert.equal(idleFrames[0]?.event, 'ready');
    assert.equal(idleFrames.at(-1)?.event, 'closed');
    assert.deepEqual(JSON.parse(idleFrames.at(-1)!.data), { reason: 'timeout' });
    assert.ok(idle.chunks.join('').includes(': heartbeat'));
    assert.equal(idleFrames.filter((frame) => frame.event === 'change').length, 0);
    idle.emitClose();

    const single = replyOf(
      stream.handler({}, context('/workbench/aws/connectors/stream?maxEvents=1')),
    );
    const singleRecord = streamRecorder();
    single.stream!(singleRecord);
    assert.deepEqual(
      framesOf(singleRecord).map((frame) => frame.event),
      ['ready', 'closed'],
    );
    assert.deepEqual(JSON.parse(framesOf(singleRecord)[1]!.data), { reason: 'max_events' });
    singleRecord.emitClose();

    failSource = true;
    const failing = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=500&maxEvents=5'),
      ),
    );
    const failed = streamRecorder();
    failing.stream!(failed);
    assert.deepEqual(
      framesOf(failed).map((frame) => frame.event),
      ['closed'],
    );
    assert.deepEqual(JSON.parse(framesOf(failed)[0]!.data), { reason: 'source_error' });
    failed.emitClose();

    failSource = false;
    const dropping = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=1000&maxEvents=5'),
      ),
    );
    const dropped = streamRecorder();
    dropping.stream!(dropped);
    assert.equal(framesOf(dropped)[0]?.event, 'ready');
    failSource = true;
    await waitFor(() => framesOf(dropped).some((frame) => frame.event === 'closed'));
    assert.deepEqual(JSON.parse(framesOf(dropped).at(-1)!.data), { reason: 'source_error' });
    dropped.emitClose();

    failSource = false;
    const closing = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=2000&maxEvents=10'),
      ),
    );
    const closedRecorder = streamRecorder();
    closing.stream!(closedRecorder);
    closedRecorder.emitClose();
    const atClose = framesOf(closedRecorder).length;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 120);
    });
    assert.equal(framesOf(closedRecorder).length, atClose);
  } finally {
    captured.cleanup();
  }
});

interface FakeStreamJournal extends WorkbenchAwsStreamJournal {
  readonly entries: WorkbenchAwsStreamJournalEntry[];
}

function fakeStreamJournal(): FakeStreamJournal {
  const entries: WorkbenchAwsStreamJournalEntry[] = [];
  return {
    entries,
    append(event, digest) {
      entries.push({ event, digest, at: `t${entries.length}` });
    },
    replayAfter(digest) {
      let index = -1;
      for (let cursor = entries.length - 1; cursor >= 0; cursor -= 1) {
        if (entries[cursor]!.digest === digest) {
          index = cursor;
          break;
        }
      }
      if (index < 0) return { kind: 'unknown', entries: [] };
      return { kind: 'replayed', entries: entries.slice(index + 1) };
    },
  };
}

test('aws connector stream journals frames and resumes after Last-Event-ID', async () => {
  let observation: WorkbenchAwsConnectorPlaneObservation | null = samplePlane();
  const journal = fakeStreamJournal();
  const captured = captureRoutes(() => observation, { awsStreamJournal: journal });
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/aws/connectors/stream');
    for (const marker of ['not-a-digest', '0123456789ABCDEF', '0123456789abcdef0']) {
      expectNovaError(
        () =>
          stream.handler(
            {},
            context('/workbench/aws/connectors/stream', { headers: { 'last-event-id': marker } }),
          ),
        'E_RESUME_UNAVAILABLE',
      );
    }

    const first = replyOf(
      stream.handler({}, context('/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=2000&maxEvents=2')),
    );
    const firstRecorder = streamRecorder();
    first.stream!(firstRecorder);
    const readyDigest = framesOf(firstRecorder)[0]!.id!;
    assert.deepEqual(journal.entries, [{ event: 'ready', digest: readyDigest, at: 't0' }]);

    observation = { ...samplePlane(), connectors: [] };
    await waitFor(() => framesOf(firstRecorder).length >= 3);
    const changedDigest = framesOf(firstRecorder)[1]!.id!;
    assert.deepEqual(journal.entries, [
      { event: 'ready', digest: readyDigest, at: 't0' },
      { event: 'change', digest: changedDigest, at: 't1' },
    ]);
    firstRecorder.emitClose();

    const replaying = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=500&timeoutMs=2000&maxEvents=2', {
          headers: { 'last-event-id': readyDigest },
        }),
      ),
    );
    const replayingRecorder = streamRecorder();
    replaying.stream!(replayingRecorder);
    const replayFrames = framesOf(replayingRecorder);
    assert.deepEqual(
      replayFrames.map((frame) => frame.event),
      ['replay', 'ready', 'closed'],
    );
    assert.equal(replayFrames[0]!.id, changedDigest);
    assert.deepEqual(JSON.parse(replayFrames[0]!.data), {
      event: 'change',
      digest: changedDigest,
      at: 't1',
    });
    assert.equal(replayFrames[1]!.id, changedDigest);
    assert.deepEqual(JSON.parse(replayFrames[1]!.data), {
      digest: changedDigest,
      replayed: 1,
    });
    assert.deepEqual(JSON.parse(replayFrames[2]!.data), { reason: 'max_events' });
    replayingRecorder.emitClose();

    const current = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=400&maxEvents=2',
          { headers: { 'last-event-id': changedDigest } },
        ),
      ),
    );
    const currentRecorder = streamRecorder();
    current.stream!(currentRecorder);
    await waitFor(() => currentRecorder.ended);
    const currentFrames = framesOf(currentRecorder);
    assert.deepEqual(currentFrames.map((frame) => frame.event), ['ready', 'closed']);
    assert.equal(currentFrames[0]!.id, changedDigest);
    assert.deepEqual(JSON.parse(currentFrames[0]!.data), {
      digest: changedDigest,
      replayed: 0,
    });
    assert.deepEqual(JSON.parse(currentFrames[1]!.data), { reason: 'timeout' });
    currentRecorder.emitClose();

    const unknownMarker = 'ffffffffffffffff';
    const resyncing = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=1&maxEvents=5',
          { headers: { 'last-event-id': unknownMarker } },
        ),
      ),
    );
    const resyncingRecorder = streamRecorder();
    resyncing.stream!(resyncingRecorder);
    await waitFor(() => resyncingRecorder.ended);
    const resyncFrames = framesOf(resyncingRecorder);
    assert.equal(resyncFrames[0]!.event, 'resync');
    assert.equal(resyncFrames[0]!.id, changedDigest);
    assert.deepEqual(JSON.parse(resyncFrames[0]!.data), {
      digest: changedDigest,
      reason: 'unknown_event',
    });
    assert.equal(resyncFrames.at(-1)!.event, 'closed');
    assert.deepEqual(JSON.parse(resyncFrames.at(-1)!.data), { reason: 'timeout' });
    assert.deepEqual(journal.entries.at(-1), {
      event: 'resync',
      digest: changedDigest,
      at: 't2',
    });
    resyncingRecorder.emitClose();

    const resyncLimit = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=500&maxEvents=1',
          { headers: { 'last-event-id': unknownMarker } },
        ),
      ),
    );
    const resyncLimitRecorder = streamRecorder();
    resyncLimit.stream!(resyncLimitRecorder);
    const resyncLimitFrames = framesOf(resyncLimitRecorder);
    assert.deepEqual(
      resyncLimitFrames.map((frame) => frame.event),
      ['resync', 'closed'],
    );
    assert.deepEqual(JSON.parse(resyncLimitFrames[1]!.data), { reason: 'max_events' });
    resyncLimitRecorder.emitClose();

    const truncated = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/aws/connectors/stream?intervalMs=500&timeoutMs=2000&maxEvents=1',
          { headers: { 'last-event-id': readyDigest } },
        ),
      ),
    );
    const truncatedRecorder = streamRecorder();
    truncated.stream!(truncatedRecorder);
    const truncatedFrames = framesOf(truncatedRecorder);
    assert.deepEqual(truncatedFrames.map((frame) => frame.event), ['replay', 'closed']);
    assert.equal(truncatedFrames[0]!.id, changedDigest);
    assert.deepEqual(JSON.parse(truncatedFrames[1]!.data), { reason: 'max_events' });
    truncatedRecorder.emitClose();
  } finally {
    captured.cleanup();
  }

  const journalLess = captureRoutes(() => samplePlane());
  try {
    const stream = findRoute(journalLess.routes, 'GET', '/workbench/aws/connectors/stream');
    const digest = workbenchAwsConnectorPlaneDigest(samplePlane());
    const resyncing = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=1&maxEvents=5',
          { headers: { 'last-event-id': digest } },
        ),
      ),
    );
    const recorder = streamRecorder();
    resyncing.stream!(recorder);
    await waitFor(() => recorder.ended);
    const frames = framesOf(recorder);
    assert.equal(frames[0]!.event, 'resync');
    assert.equal(frames[0]!.id, digest);
    assert.deepEqual(JSON.parse(frames[0]!.data), {
      digest,
      reason: 'journal_unavailable',
    });
    assert.equal(frames.at(-1)!.event, 'closed');
    recorder.emitClose();
  } finally {
    journalLess.cleanup();
  }
});

test('aws connector stream wakes on pushed signals before the poll interval', async () => {
  let observation: WorkbenchAwsConnectorPlaneObservation | null = samplePlane();
  const journal = fakeStreamJournal();
  const hub = new WorkbenchAwsStreamSignalHub();
  const captured = captureRoutes(() => observation, {
    awsStreamJournal: journal,
    awsStreamSignals: hub,
  });
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/aws/connectors/stream');
    const reply = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=60000&timeoutMs=5000&maxEvents=3'),
      ),
    );
    const recorder = streamRecorder();
    reply.stream!(recorder);
    assert.deepEqual(
      framesOf(recorder).map((frame) => frame.event),
      ['ready'],
    );
    assert.equal(hub.subscriberCount, 1);
    const started = Date.now();
    const readyDigest = framesOf(recorder)[0]!.id ?? '';
    assert.equal(readyDigest, workbenchAwsConnectorPlaneDigest(observation));

    // A signal for an unchanged plane wakes the stream without emitting a frame.
    assert.equal(hub.publish(), 1);
    assert.deepEqual(
      framesOf(recorder).map((frame) => frame.event),
      ['ready'],
    );

    // A signal after a real change pushes a change frame far below the poll interval.
    observation = { ...samplePlane(), connectors: [] };
    assert.equal(hub.publish(), 1);
    const pushed = framesOf(recorder);
    assert.deepEqual(
      pushed.map((frame) => frame.event),
      ['ready', 'change'],
    );
    const pushedDigest = pushed[1]!.id ?? '';
    assert.notEqual(pushedDigest, readyDigest);
    assert.equal(pushedDigest, workbenchAwsConnectorPlaneDigest(observation));
    assert.deepEqual(JSON.parse(pushed[1]!.data), { digest: pushedDigest });
    assert.ok(Date.now() - started < 2000, 'a pushed change must not wait for the poll interval');
    assert.deepEqual(
      journal.entries.map((entry) => [entry.event, entry.digest]),
      [
        ['ready', readyDigest],
        ['change', pushedDigest],
      ],
    );

    // Publishing again without a plane change stays silent.
    assert.equal(hub.publish(), 1);
    assert.equal(framesOf(recorder).length, 2);

    // The next pushed change reaches maxEvents and detaches from the hub.
    observation = samplePlane();
    assert.equal(hub.publish(), 1);
    const final = framesOf(recorder);
    assert.deepEqual(
      final.map((frame) => frame.event),
      ['ready', 'change', 'change', 'closed'],
    );
    assert.deepEqual(JSON.parse(final[3]!.data), { reason: 'max_events' });
    assert.equal(hub.subscriberCount, 0);
    assert.equal(hub.publish(), 0);
    assert.equal(recorder.ended, true);
    recorder.emitClose();
  } finally {
    captured.cleanup();
  }
});

test('aws connector stream reports signal source failures as source_error', () => {
  const basePlane = samplePlane();
  const subscribeFailing: WorkbenchAwsStreamSignalSource = {
    subscribe() {
      throw new Error('subscribe failed');
    },
  };
  const captured = captureRoutes(() => basePlane, { awsStreamSignals: subscribeFailing });
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/aws/connectors/stream');
    const reply = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=2000&maxEvents=5'),
      ),
    );
    const recorder = streamRecorder();
    reply.stream!(recorder);
    const frames = framesOf(recorder);
    assert.deepEqual(
      frames.map((frame) => frame.event),
      ['ready', 'closed'],
    );
    assert.deepEqual(JSON.parse(frames[1]!.data), { reason: 'source_error' });
    assert.equal(recorder.ended, true);
    recorder.emitClose();
  } finally {
    captured.cleanup();
  }

  let failSource = false;
  const hub = new WorkbenchAwsStreamSignalHub();
  const failing = captureRoutes(
    () => {
      if (failSource) throw new Error('plane down');
      return basePlane;
    },
    { awsStreamSignals: hub },
  );
  try {
    const stream = findRoute(failing.routes, 'GET', '/workbench/aws/connectors/stream');
    const reply = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=60000&timeoutMs=5000&maxEvents=5'),
      ),
    );
    const recorder = streamRecorder();
    reply.stream!(recorder);
    assert.equal(hub.subscriberCount, 1);
    failSource = true;
    assert.equal(hub.publish(), 1);
    const frames = framesOf(recorder);
    assert.deepEqual(
      frames.map((frame) => frame.event),
      ['ready', 'closed'],
    );
    assert.deepEqual(JSON.parse(frames[1]!.data), { reason: 'source_error' });
    assert.equal(hub.subscriberCount, 0);
    recorder.emitClose();
  } finally {
    failing.cleanup();
  }
});

test('aws connector stream detaches pushed signals on close and tolerates faulty detach', () => {
  let observation: WorkbenchAwsConnectorPlaneObservation | null = samplePlane();
  const hub = new WorkbenchAwsStreamSignalHub();
  const captured = captureRoutes(() => observation, { awsStreamSignals: hub });
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/aws/connectors/stream');
    const reply = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=60000&timeoutMs=5000&maxEvents=5'),
      ),
    );
    const recorder = streamRecorder();
    reply.stream!(recorder);
    assert.equal(hub.subscriberCount, 1);
    recorder.emitClose();
    assert.equal(hub.subscriberCount, 0);
    observation = { ...samplePlane(), connectors: [] };
    assert.equal(hub.publish(), 0);
    assert.deepEqual(
      framesOf(recorder).map((frame) => frame.event),
      ['ready'],
    );
  } finally {
    captured.cleanup();
  }

  const basePlane = samplePlane();
  let plane: WorkbenchAwsConnectorPlaneObservation | null = basePlane;
  const capturedListener: { current: ((signal: WorkbenchAwsStreamSignal) => void) | null } = {
    current: null,
  };
  const detachThrowing: WorkbenchAwsStreamSignalSource = {
    subscribe(next) {
      capturedListener.current = next;
      return () => {
        throw new Error('detach failed');
      };
    },
  };
  const failingDetach = captureRoutes(() => plane, { awsStreamSignals: detachThrowing });
  try {
    const stream = findRoute(failingDetach.routes, 'GET', '/workbench/aws/connectors/stream');
    let releases = 0;
    const signal = (): WorkbenchAwsStreamSignal => ({
      coalesced: 0,
      release() {
        releases += 1;
      },
    });

    const first = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=60000&timeoutMs=5000&maxEvents=2'),
      ),
    );
    const firstRecorder = streamRecorder();
    first.stream!(firstRecorder);
    assert.deepEqual(
      framesOf(firstRecorder).map((frame) => frame.event),
      ['ready'],
    );
    const closedListener = capturedListener.current;
    assert.ok(closedListener !== null);
    firstRecorder.emitClose();
    closedListener(signal());
    assert.equal(releases, 1);
    assert.deepEqual(
      framesOf(firstRecorder).map((frame) => frame.event),
      ['ready'],
    );

    const second = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=60000&timeoutMs=5000&maxEvents=2'),
      ),
    );
    const secondRecorder = streamRecorder();
    second.stream!(secondRecorder);
    const liveListener = capturedListener.current;
    assert.ok(liveListener !== null && liveListener !== closedListener);
    plane = { ...samplePlane(), connectors: [] };
    liveListener(signal());
    assert.equal(releases, 2);
    const frames = framesOf(secondRecorder);
    assert.deepEqual(
      frames.map((frame) => frame.event),
      ['ready', 'change', 'closed'],
    );
    assert.deepEqual(JSON.parse(frames[2]!.data), { reason: 'max_events' });
    assert.equal(secondRecorder.ended, true);
    secondRecorder.emitClose();
  } finally {
    failingDetach.cleanup();
  }
});

test('aws connector stream polls normally after a synchronous wake on subscribe', async () => {
  let observation: WorkbenchAwsConnectorPlaneObservation | null = samplePlane();
  const hub = new WorkbenchAwsStreamSignalHub();
  let delivered = 0;
  const syncSource: WorkbenchAwsStreamSignalSource = {
    subscribe(listener) {
      listener({
        coalesced: 0,
        release() {
          delivered += 1;
        },
      });
      return hub.subscribe(listener);
    },
  };
  const captured = captureRoutes(() => observation, { awsStreamSignals: syncSource });
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/aws/connectors/stream');
    const reply = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=50&timeoutMs=2000&maxEvents=5'),
      ),
    );
    const recorder = streamRecorder();
    reply.stream!(recorder);
    assert.equal(delivered, 1);
    assert.deepEqual(
      framesOf(recorder).map((frame) => frame.event),
      ['ready'],
    );
    assert.equal(hub.subscriberCount, 1);
    observation = { ...samplePlane(), connectors: [] };
    await waitFor(() => framesOf(recorder).some((frame) => frame.event === 'change'));
    recorder.emitClose();
    assert.equal(hub.subscriberCount, 0);
  } finally {
    captured.cleanup();
  }
});

test('aws connector stream stops writing when the client closes during a frame write', () => {
  let observation: WorkbenchAwsConnectorPlaneObservation | null = samplePlane();
  const hub = new WorkbenchAwsStreamSignalHub();
  const captured = captureRoutes(() => observation, { awsStreamSignals: hub });
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/aws/connectors/stream');
    const reply = replyOf(
      stream.handler(
        {},
        context('/workbench/aws/connectors/stream?intervalMs=60000&timeoutMs=5000&maxEvents=2'),
      ),
    );
    const state: { close: (() => void) | null } = { close: null };
    const chunks: string[] = [];
    let writes = 0;
    let ended = false;
    const res: WorkbenchStreamResponse = {
      writeHead() {
        return undefined;
      },
      flushHeaders() {},
      write(chunk: string): boolean {
        writes += 1;
        chunks.push(chunk);
        if (writes === 2) state.close?.();
        return true;
      },
      end() {
        ended = true;
      },
      on(event, listener) {
        assert.equal(event, 'close');
        state.close = listener;
        return undefined;
      },
    };
    reply.stream!(res);
    assert.equal(writes, 1);
    observation = { ...samplePlane(), connectors: [] };
    assert.equal(hub.publish(), 1);
    // The second frame write (the change frame) triggers the synchronous
    // disconnect, so the stream is already closed when maxEvents is reached.
    assert.equal(writes, 2);
    assert.equal(ended, false);
    assert.equal(hub.subscriberCount, 0);
    const text = chunks.join('');
    assert.ok(text.includes('event: change'));
    assert.ok(!text.includes('event: closed'));
  } finally {
    captured.cleanup();
  }
});
