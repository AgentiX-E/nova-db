import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  DEFAULT_WORKBENCH_GCP_AUDIT_LIMIT,
  MAX_WORKBENCH_GCP_AUDIT_LIMIT,
  MAX_WORKBENCH_GCP_CONNECTOR_ID_LENGTH,
  MAX_WORKBENCH_GCP_CONNECTORS,
  NovaError,
  WORKBENCH_GCP_CONNECTOR_ACTIONS,
  createWorkbenchGateway,
  filterWorkbenchGcpConnectorAudit,
  isWorkbenchGcpConnectorAction,
  parseWorkbenchGcpConnectorAuditQuery,
  parseWorkbenchGcpConnectorListQuery,
  type WorkbenchGatewayHost,
  type WorkbenchGatewayOptions,
  type WorkbenchGcpAuditObservation,
  type WorkbenchGcpConnectorAuditEntryObservation,
  type WorkbenchGcpConnectorObservation,
  type WorkbenchGcpConnectorPlaneObservation,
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
  overrides: Partial<WorkbenchGcpConnectorObservation> = {},
): WorkbenchGcpConnectorObservation {
  return {
    id: 'lake',
    kind: 'gcs',
    location: '[redacted]',
    credentialsRef: '[redacted]',
    priority: 100,
    capabilities: ['batch-read', 'batch-write'],
    ...overrides,
  };
}

function sampleEntry(
  seq: number,
  action: WorkbenchGcpConnectorAuditEntryObservation['action'],
  overrides: Partial<WorkbenchGcpConnectorAuditEntryObservation> = {},
): WorkbenchGcpConnectorAuditEntryObservation {
  return {
    seq,
    at: 1000 + seq,
    action,
    connectorId: 'lake',
    connectorKind: 'gcs',
    digest: String(seq).repeat(64).slice(0, 64),
    hash: String(seq + 1)
      .repeat(64)
      .slice(0, 64),
    ...overrides,
  };
}

function sampleCredentials(): WorkbenchGcpConnectorPlaneObservation['credentials'] {
  return {
    chain: ['environment', 'service-account', 'metadata'],
    provider: 'default',
    source: 'default-chain',
    expireAfterMs: 900000,
    secretsInConfig: false,
  };
}

function samplePlane(): WorkbenchGcpConnectorPlaneObservation {
  return {
    credentials: sampleCredentials(),
    connectors: [
      sampleConnector(),
      sampleConnector({
        id: 'bq-main',
        kind: 'bigquery',
        priority: 200,
        capabilities: ['batch-read', 'batch-write'],
      }),
      sampleConnector({
        id: 'events',
        kind: 'pubsub',
        priority: 300,
        capabilities: ['stream', 'batch-read', 'batch-write'],
      }),
    ],
    audit: {
      entries: 5,
      head: { seq: 5, hash: 'e'.repeat(64) },
      anchor: { seq: 1, hash: 'a'.repeat(64) },
      valid: true,
    },
    entries: [
      sampleEntry(1, 'register'),
      sampleEntry(2, 'register', { connectorId: 'bq-main', connectorKind: 'bigquery' }),
      sampleEntry(3, 'update'),
      sampleEntry(4, 'remove', { connectorId: 'bq-main', connectorKind: 'bigquery' }),
      sampleEntry(5, 'register', { connectorId: 'events', connectorKind: 'pubsub' }),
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

test('gcp connector observation query parsers enforce closed keys and bounds', () => {
  assert.deepEqual([...WORKBENCH_GCP_CONNECTOR_ACTIONS], ['register', 'update', 'remove']);
  assert.equal(MAX_WORKBENCH_GCP_CONNECTORS, 64);
  for (const action of WORKBENCH_GCP_CONNECTOR_ACTIONS) {
    assert.equal(isWorkbenchGcpConnectorAction(action), true);
  }
  assert.equal(isWorkbenchGcpConnectorAction('delete'), false);

  parseWorkbenchGcpConnectorListQuery(new URL('http://localhost/workbench/gcp/connectors'));
  expectNovaError(
    () => parseWorkbenchGcpConnectorListQuery(new URL('http://localhost/x?limit=1')),
    'E_VALIDATION_FAILED',
    /limit/,
  );
  expectNovaError(
    () => parseWorkbenchGcpConnectorListQuery(new URL('http://localhost/x?after=1&action=update')),
    'E_VALIDATION_FAILED',
    /after, action/,
  );

  assert.deepEqual(parseWorkbenchGcpConnectorAuditQuery(new URL('http://localhost/x')), {
    limit: DEFAULT_WORKBENCH_GCP_AUDIT_LIMIT,
  });
  assert.deepEqual(
    parseWorkbenchGcpConnectorAuditQuery(
      new URL('http://localhost/x?action=update&connectorId=lake&after=3&limit=2'),
    ),
    { action: 'update', connectorId: 'lake', after: 3, limit: 2 },
  );
  assert.deepEqual(
    parseWorkbenchGcpConnectorAuditQuery(
      new URL(`http://localhost/x?after=0&limit=${MAX_WORKBENCH_GCP_AUDIT_LIMIT}`),
    ),
    { after: 0, limit: MAX_WORKBENCH_GCP_AUDIT_LIMIT },
  );
  expectNovaError(
    () => parseWorkbenchGcpConnectorAuditQuery(new URL('http://localhost/x?action=delete')),
    'E_VIEW_BAD_INPUT',
    /action must be one of/,
  );
  for (const connectorId of [
    '',
    'Lake',
    '1lake',
    'a_b',
    'a'.repeat(MAX_WORKBENCH_GCP_CONNECTOR_ID_LENGTH + 1),
  ]) {
    expectNovaError(
      () =>
        parseWorkbenchGcpConnectorAuditQuery(
          new URL(`http://localhost/x?connectorId=${encodeURIComponent(connectorId)}`),
        ),
      'E_VIEW_BAD_INPUT',
      /connectorId/,
    );
  }
  for (const after of ['abc', '-1', '1.5', '1e3', '9'.repeat(30)]) {
    expectNovaError(
      () => parseWorkbenchGcpConnectorAuditQuery(new URL(`http://localhost/x?after=${after}`)),
      'E_VIEW_BAD_INPUT',
      /after must be a non-negative integer/,
    );
  }
  for (const limit of ['0', '129', 'abc', '-1', '1.5']) {
    expectNovaError(
      () => parseWorkbenchGcpConnectorAuditQuery(new URL(`http://localhost/x?limit=${limit}`)),
      'E_VIEW_BAD_INPUT',
      /limit must be an integer/,
    );
  }
  expectNovaError(
    () => parseWorkbenchGcpConnectorAuditQuery(new URL('http://localhost/x?extra=1')),
    'E_VALIDATION_FAILED',
    /query parameter extra is not supported here/,
  );
});

test('gcp connector audit filters page one snapshot deterministically', () => {
  const plane = samplePlane();
  assert.deepEqual(
    filterWorkbenchGcpConnectorAudit(plane.entries, { limit: 50 }).entries.map((entry) => entry.seq),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(
    filterWorkbenchGcpConnectorAudit(plane.entries, { action: 'update', limit: 50 }).entries.map(
      (entry) => entry.seq,
    ),
    [3],
  );
  assert.deepEqual(
    filterWorkbenchGcpConnectorAudit(plane.entries, { connectorId: 'bq-main', limit: 50 }).entries.map(
      (entry) => entry.seq,
    ),
    [2, 4],
  );
  assert.deepEqual(
    filterWorkbenchGcpConnectorAudit(plane.entries, {
      action: 'register',
      connectorId: 'bq-main',
      after: 1,
      limit: 50,
    }).entries.map((entry) => entry.seq),
    [2],
  );
  assert.deepEqual(
    filterWorkbenchGcpConnectorAudit(plane.entries, { after: 2, limit: 2 }),
    {
      entries: [plane.entries[2], plane.entries[3]],
      matched: 3,
      nextAfter: 4,
    },
  );
  assert.deepEqual(
    filterWorkbenchGcpConnectorAudit(plane.entries, { after: 2, limit: 3 }),
    {
      entries: [plane.entries[2], plane.entries[3], plane.entries[4]],
      matched: 3,
      nextAfter: null,
    },
  );
  assert.deepEqual(filterWorkbenchGcpConnectorAudit(plane.entries, { after: 99, limit: 50 }), {
    entries: [],
    matched: 0,
    nextAfter: null,
  });
  assert.deepEqual(filterWorkbenchGcpConnectorAudit([], { limit: 50 }), {
    entries: [],
    matched: 0,
    nextAfter: null,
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
  gcpConnectorPlane?: () => WorkbenchGcpConnectorPlaneObservation | null,
  extra: Partial<WorkbenchGatewayOptions> = {},
): {
  routes: CapturedRoute[];
  cleanup(): void;
} {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-gcp-'));
  const options: WorkbenchGatewayOptions = {
    workbench: workbenchConfig(),
    dataDir,
    ...extra,
    ...(gcpConnectorPlane === undefined ? {} : { gcpConnectorPlane }),
  };
  const gateway = createWorkbenchGateway(options);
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

function context(url: string): never {
  const parsed = new URL(url, 'http://localhost');
  return {
    method: 'GET',
    pathname: parsed.pathname,
    url: parsed,
    headers: {},
    tenant: 'tenant-a',
    principal: 'tester',
    body: undefined,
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

test('gcp connector routes report unavailable without a host source', async () => {
  const captured = captureRoutes();
  try {
    const connectors = findRoute(captured.routes, 'GET', '/workbench/gcp/connectors');
    const audit = findRoute(captured.routes, 'GET', '/workbench/gcp/connector-audit');
    const credentials = findRoute(captured.routes, 'GET', '/workbench/gcp/credentials');
    const health = findRoute(captured.routes, 'GET', '/workbench/gcp/connectors/:id/health');
    assert.deepEqual(resultsOf(connectors.handler({}, context('/workbench/gcp/connectors'))), {
      available: false,
      connectors: [],
      connectorAudit: { entries: 0, head: null, anchor: null, valid: true },
    });
    assert.deepEqual(resultsOf(credentials.handler({}, context('/workbench/gcp/credentials'))), {
      available: false,
      credentials: null,
    });
    expectNovaError(
      () => credentials.handler({}, context('/workbench/gcp/credentials?limit=1')),
      'E_VALIDATION_FAILED',
    );
    await assert.rejects(
      async () =>
        await health.handler({ id: 'lake' }, context('/workbench/gcp/connectors/lake/health')),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VIEW_BACKEND_UNAVAILABLE',
    );
    await assert.rejects(
      async () =>
        await health.handler({ id: 'Bad_Id' }, context('/workbench/gcp/connectors/Bad_Id/health')),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT',
    );
    const auditReply = audit.handler({}, context('/workbench/gcp/connector-audit'));
    assert.equal(replyOf(auditReply).applied, 11);
    assert.deepEqual(resultsOf(auditReply), {
      available: false,
      entries: [],
      matched: 0,
      nextAfter: null,
    });
    expectNovaError(
      () => connectors.handler({}, context('/workbench/gcp/connectors?limit=1')),
      'E_VALIDATION_FAILED',
    );
    expectNovaError(
      () => audit.handler({}, context('/workbench/gcp/connector-audit?extra=1')),
      'E_VALIDATION_FAILED',
    );
    expectNovaError(
      () => audit.handler({}, context('/workbench/gcp/connector-audit?action=delete')),
      'E_VIEW_BAD_INPUT',
    );
  } finally {
    captured.cleanup();
  }

  const nullSource = captureRoutes(() => null);
  try {
    const connectors = findRoute(nullSource.routes, 'GET', '/workbench/gcp/connectors');
    const audit = findRoute(nullSource.routes, 'GET', '/workbench/gcp/connector-audit');
    const credentials = findRoute(nullSource.routes, 'GET', '/workbench/gcp/credentials');
    const connectorsResults = resultsOf(connectors.handler({}, context('/workbench/gcp/connectors')));
    assert.equal(connectorsResults.available, false);
    assert.deepEqual(resultsOf(credentials.handler({}, context('/workbench/gcp/credentials'))), {
      available: false,
      credentials: null,
    });
    assert.deepEqual(connectorsResults.connectorAudit, {
      entries: 0,
      head: null,
      anchor: null,
      valid: true,
    });
    assert.equal(
      resultsOf(audit.handler({}, context('/workbench/gcp/connector-audit'))).available,
      false,
    );
  } finally {
    nullSource.cleanup();
  }
});

test('gcp connector routes project connectors and page the audit history', () => {
  const captured = captureRoutes(samplePlane);
  try {
    const connectorsRoute = findRoute(captured.routes, 'GET', '/workbench/gcp/connectors');
    const auditRoute = findRoute(captured.routes, 'GET', '/workbench/gcp/connector-audit');

    const connectorsReply = connectorsRoute.handler({}, context('/workbench/gcp/connectors'));
    assert.equal(replyOf(connectorsReply).applied, 11);
    assert.deepEqual(resultsOf(connectorsReply), {
      available: true,
      connectors: samplePlane().connectors,
      connectorAudit: samplePlane().audit,
    });

    const allReply = auditRoute.handler({}, context('/workbench/gcp/connector-audit'));
    assert.equal(replyOf(allReply).applied, 11);
    const all = resultsOf(allReply);
    assert.equal(all.available, true);
    assert.equal((all.entries as readonly unknown[]).length, 5);
    assert.equal(all.matched, 5);
    assert.equal(all.nextAfter, null);

    const paged = resultsOf(
      auditRoute.handler({}, context('/workbench/gcp/connector-audit?after=2&limit=2')),
    );
    assert.deepEqual(
      (paged.entries as readonly WorkbenchGcpConnectorAuditEntryObservation[]).map(
        (entry) => entry.seq,
      ),
      [3, 4],
    );
    assert.equal(paged.matched, 3);
    assert.equal(paged.nextAfter, 4);

    const filtered = resultsOf(
      auditRoute.handler(
        {},
        context('/workbench/gcp/connector-audit?action=remove&connectorId=bq-main'),
      ),
    );
    assert.deepEqual(
      (filtered.entries as readonly WorkbenchGcpConnectorAuditEntryObservation[]).map(
        (entry) => entry.seq,
      ),
      [4],
    );
    assert.equal(filtered.matched, 1);
    assert.equal(filtered.nextAfter, null);

    const empty = resultsOf(
      auditRoute.handler({}, context('/workbench/gcp/connector-audit?action=update&connectorId=lake&after=3')),
    );
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.matched, 0);
    assert.equal(empty.nextAfter, null);

    expectNovaError(
      () => auditRoute.handler({}, context('/workbench/gcp/connector-audit?limit=0')),
      'E_VIEW_BAD_INPUT',
    );
    expectNovaError(
      () => auditRoute.handler({}, context('/workbench/gcp/connector-audit?after=x')),
      'E_VIEW_BAD_INPUT',
    );
  } finally {
    captured.cleanup();
  }

  const auditWithAnchor: WorkbenchGcpAuditObservation = {
    entries: 0,
    head: null,
    anchor: null,
    valid: false,
  };
  const broken = captureRoutes(() => ({
    credentials: sampleCredentials(),
    connectors: [],
    audit: auditWithAnchor,
    entries: [],
  }));
  try {
    const auditRoute = findRoute(broken.routes, 'GET', '/workbench/gcp/connector-audit');
    assert.equal(
      resultsOf(auditRoute.handler({}, context('/workbench/gcp/connector-audit'))).available,
      true,
    );
  } finally {
    broken.cleanup();
  }
});

test('gcp credential and health routes project descriptor and probe one connector', async () => {
  const probed: string[] = [];
  const captured = captureRoutes(samplePlane, {
    gcpConnectorHealthProbe: async (id) => {
      probed.push(id);
      return id === 'lake'
        ? { ok: true, message: null, capabilities: ['batch-read', 'batch-write'] }
        : { ok: false, message: 'upstream said no', capabilities: ['stream'] };
    },
  });
  try {
    const credentialsRoute = findRoute(captured.routes, 'GET', '/workbench/gcp/credentials');
    const healthRoute = findRoute(captured.routes, 'GET', '/workbench/gcp/connectors/:id/health');

    const credentialsReply = credentialsRoute.handler({}, context('/workbench/gcp/credentials'));
    assert.equal(replyOf(credentialsReply).applied, 11);
    assert.deepEqual(resultsOf(credentialsReply), {
      available: true,
      credentials: sampleCredentials(),
    });

    const healthyReply = await healthRoute.handler(
      { id: 'lake' },
      context('/workbench/gcp/connectors/lake/health'),
    );
    assert.equal(replyOf(healthyReply).applied, 11);
    assert.deepEqual(resultsOf(healthyReply), {
      id: 'lake',
      ok: true,
      capabilities: ['batch-read', 'batch-write'],
      message: null,
    });

    const unhealthyReply = await healthRoute.handler(
      { id: 'events' },
      context('/workbench/gcp/connectors/events/health'),
    );
    assert.deepEqual(resultsOf(unhealthyReply), {
      id: 'events',
      ok: false,
      capabilities: ['stream'],
      message: 'upstream said no',
    });
    assert.deepEqual(probed, ['lake', 'events']);

    await assert.rejects(
      async () =>
        await healthRoute.handler({ id: 'lake' }, context('/workbench/gcp/connectors/lake/health?verbose=1')),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    await assert.rejects(
      async () =>
        await healthRoute.handler({ id: 'bad_id' }, context('/workbench/gcp/connectors/bad_id/health')),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT',
    );
  } finally {
    captured.cleanup();
  }
});
