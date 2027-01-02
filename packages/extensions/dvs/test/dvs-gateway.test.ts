import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DVS_PULL_APPROVAL_HEADER,
  MAX_DVS_PUSH_ITEMS,
  NovaError,
  createConnectorRegistry,
  createVirtualizationGateway,
} from '../src/index.ts';
import type {
  ConnectorRegistration,
  ConnectorSnapshot,
  DvsConnectorDriver,
  DvsDataPlaneSnapshot,
  VirtualizationGatewayHost,
  VirtualizationHttpContext,
  VirtualizationHttpReply,
} from '../src/index.ts';

type RouteHandler = (ctx: VirtualizationHttpContext) => VirtualizationHttpReply | Promise<VirtualizationHttpReply>;

interface PeerState {
  readonly port: number;
  readonly requests: { url: string; authorization: string | undefined }[];
  setHandler(handler: (req: IncomingMessage, res: ServerResponse) => void): void;
  close(): Promise<void>;
}

async function startPeer(): Promise<PeerState> {
  const requests: { url: string; authorization: string | undefined }[] = [];
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'E_NOT_FOUND' }));
  };
  const server = createServer((req, res) => {
    res.on('error', () => undefined);
    requests.push({ url: req.url ?? '', authorization: req.headers.authorization });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    port: address.port,
    requests,
    setHandler(next) {
      handler = next;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sendJson(res: ServerResponse, payload: unknown): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function contextOf(
  body: unknown,
  url: string,
  params: Readonly<Record<string, string>> = {},
): VirtualizationHttpContext {
  return { tenant: 'acme', body, url: new URL(url), params };
}

async function invoke(
  routes: Map<string, RouteHandler>,
  method: string,
  pattern: string,
  ctx: VirtualizationHttpContext,
): Promise<VirtualizationHttpReply> {
  const handler = routes.get(`${method} ${pattern}`);
  assert.ok(handler !== undefined, `${method} ${pattern}`);
  return await handler(ctx);
}

async function rejectionCode(action: () => Promise<unknown>): Promise<{
  code: string;
  status: number;
  detail?: string;
}> {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof NovaError);
    return {
      code: error.code,
      status: error.status,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    };
  }
  throw new Error('expected rejection');
}

test('gateway exposes connector lifecycle, data plane and decision routes over real HTTP', async () => {
  const peer = await startPeer();
  let seenRegistration: ConnectorRegistration | null = null;
  try {
    const gateway = createVirtualizationGateway({
      requestTimeoutMs: 500,
      tokenSource: {
        getAccessToken(registration) {
          seenRegistration = registration;
          return 'gw-token';
        },
      },
    });
    const routes = new Map<string, RouteHandler>();
    const host: VirtualizationGatewayHost = {
      lsn: () => 34,
      add(method, pattern, handler) {
        routes.set(`${method} ${pattern}`, handler);
      },
    };
    gateway.register(host);

    const registered = await invoke(
      routes,
      'POST',
      '/control/connectors',
      contextOf(
        { id: 'peer-orders', kind: 'novadb', location: `novadb://127.0.0.1:${peer.port}` },
        'http://localhost/control/connectors',
      ),
    );
    assert.equal(registered.applied, 34);
    assert.equal((registered.results as { connector: ConnectorRegistration }).connector.id, 'peer-orders');
    await invoke(
      routes,
      'POST',
      '/control/connectors',
      contextOf(
        { id: 'pg-1', kind: 'postgres', location: 'postgres://db1', credentialsRef: 'pg://main' },
        'http://localhost/control/connectors',
      ),
    );
    const invalidLocation = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors',
        contextOf(
          { id: 'bad-peer', kind: 'novadb', location: 'novadb://peer/path' },
          'http://localhost/control/connectors',
        ),
      ),
    );
    assert.equal(invalidLocation.code, 'E_VIRTUALIZATION_BAD_REQUEST');
    assert.equal(invalidLocation.status, 422);
    const conflict = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors',
        contextOf(
          { id: 'pg-1', kind: 'postgres', location: 'postgres://db2' },
          'http://localhost/control/connectors',
        ),
      ),
    );
    assert.equal(conflict.code, 'E_CONNECTOR_CONFLICT');

    const listed = await invoke(
      routes,
      'GET',
      '/control/connectors',
      contextOf(undefined, 'http://localhost/control/connectors'),
    );
    assert.deepEqual((listed.results as { connectors: Record<string, unknown>[] }).connectors, [
      {
        id: 'peer-orders',
        kind: 'novadb',
        location: '[redacted]',
        tenant: '*',
        credentialsRef: null,
        priority: 100,
        pullApproval: 'none',
        pullApprovalQuorum: null,
        pullApprovalApprovers: null,
        pullApprovalTtlMs: null,
        capabilities: ['read'],
      },
      {
        id: 'pg-1',
        kind: 'postgres',
        location: '[redacted]',
        tenant: '*',
        credentialsRef: '[redacted]',
        priority: 100,
        pullApproval: 'none',
        pullApprovalQuorum: null,
        pullApprovalApprovers: null,
        pullApprovalTtlMs: null,
        capabilities: ['read', 'write'],
      },
    ]);
    const filtered = await invoke(
      routes,
      'GET',
      '/control/connectors',
      contextOf(undefined, 'http://localhost/control/connectors?kind=postgres'),
    );
    assert.equal((filtered.results as { connectors: unknown[] }).connectors.length, 1);

    peer.setHandler((req, res) => {
      if (req.url === '/capabilities') {
        sendJson(res, { results: { profile: 'full', capabilities: ['query'] }, applied: 1 });
        return;
      }
      if (req.url?.startsWith('/tables/orders/items')) {
        sendJson(res, {
          results: {
            rows: [{ key: 'k1', value: { amount: 10 }, version: 1, lsn: 2 }],
            nextCursor: null,
          },
          applied: 2,
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"code":"E_TABLE_NOT_FOUND"}');
    });

    const health = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/health',
      contextOf(undefined, 'http://localhost/control/connectors/peer-orders/health', { id: 'peer-orders' }),
    );
    assert.equal(health.applied, 34);
    assert.deepEqual(health.results, {
      id: 'peer-orders',
      kind: 'novadb',
      health: { state: 'up', ok: true },
    });
    const missingDriverHealth = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/health',
      contextOf(undefined, 'http://localhost/control/connectors/pg-1/health', { id: 'pg-1' }),
    );
    assert.deepEqual(missingDriverHealth.results, {
      id: 'pg-1',
      kind: 'postgres',
      health: { state: 'down', ok: false, reason: 'no driver is registered for kind postgres' },
    });
    const unknownHealth = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/health',
        contextOf(undefined, 'http://localhost/control/connectors/nope/health', { id: 'nope' }),
      ),
    );
    assert.equal(unknownHealth.code, 'E_CONNECTOR_UNKNOWN');
    assert.equal(unknownHealth.status, 404);

    const firstPull = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      contextOf({ table: 'orders' }, 'http://localhost/control/connectors/peer-orders/pull', {
        id: 'peer-orders',
      }),
    );
    const pullResults = firstPull.results as {
      connectorId: string;
      decisionId: string;
      table: string;
      columns: { name: string; type: string }[];
      rows: unknown[][];
      watermark: { groupId: string; lsn: number };
      replayDigest: string;
    };
    assert.equal(firstPull.applied, 34);
    assert.equal(pullResults.connectorId, 'peer-orders');
    assert.equal(pullResults.table, 'orders');
    assert.match(pullResults.decisionId, /^dec-[0-9a-f]{16}$/);
    assert.equal(pullResults.columns.length, 4);
    assert.deepEqual(pullResults.rows, [['k1', { amount: 10 }, 1, 2]]);
    assert.deepEqual(pullResults.watermark, { groupId: 'novadb', lsn: 2 });
    assert.match(pullResults.replayDigest, /^[0-9a-f]{64}$/);
    assert.ok(seenRegistration !== null);
    assert.equal((seenRegistration as ConnectorRegistration).id, 'peer-orders');
    assert.equal(peer.requests[0]!.authorization, 'Bearer gw-token');
    assert.equal(peer.requests[1]!.authorization, 'Bearer gw-token');
    const secondPull = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      contextOf({ table: 'orders' }, 'http://localhost/control/connectors/peer-orders/pull', {
        id: 'peer-orders',
      }),
    );
    assert.equal((secondPull.results as { decisionId: string }).decisionId, pullResults.decisionId);

    const badPullBodies: readonly [unknown, string][] = [
      [null, 'pull body must be an object'],
      [[], 'pull body must be an object'],
      [{ table: 'orders', extra: 1 }, 'pull body field extra is not declared'],
      [{}, 'table must be a simple identifier'],
      [{ table: 7 }, 'table must be a simple identifier'],
      [{ table: 'bad name' }, 'table must be a simple identifier'],
    ];
    for (const [body, detail] of badPullBodies) {
      const failure = await rejectionCode(() =>
        invoke(
          routes,
          'POST',
          '/control/connectors/:id/pull',
          contextOf(body, 'http://localhost/control/connectors/peer-orders/pull', {
            id: 'peer-orders',
          }),
        ),
      );
      assert.equal(failure.code, 'E_VIRTUALIZATION_BAD_REQUEST', detail);
      assert.equal(failure.status, 422);
      assert.equal(failure.detail, detail);
    }
    const unknownPull = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/pull',
        contextOf({ table: 'orders' }, 'http://localhost/control/connectors/nope/pull', { id: 'nope' }),
      ),
    );
    assert.equal(unknownPull.code, 'E_CONNECTOR_UNKNOWN');
    const unsupportedPull = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/pull',
        contextOf({ table: 'orders' }, 'http://localhost/control/connectors/pg-1/pull', { id: 'pg-1' }),
      ),
    );
    assert.equal(unsupportedPull.code, 'E_CAPABILITY_UNSUPPORTED');
    assert.equal(unsupportedPull.status, 409);

    const rejectedPush = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/push',
        contextOf({ items: [{ a: 1 }] }, 'http://localhost/control/connectors/peer-orders/push', {
          id: 'peer-orders',
        }),
      ),
    );
    assert.equal(rejectedPush.code, 'E_CAPABILITY_UNSUPPORTED');
    assert.equal(rejectedPush.status, 409);
    const unsupportedPush = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/push',
        contextOf({ items: [{ a: 1 }] }, 'http://localhost/control/connectors/pg-1/push', { id: 'pg-1' }),
      ),
    );
    assert.equal(unsupportedPush.code, 'E_CAPABILITY_UNSUPPORTED');
    const badPushBodies: readonly [unknown, string][] = [
      [null, 'push body must be an object'],
      [{ items: [1], extra: true }, 'push body field extra is not declared'],
      [{ items: 'x' }, `items must be an array of 1 to ${MAX_DVS_PUSH_ITEMS} entries`],
      [{ items: [] }, `items must be an array of 1 to ${MAX_DVS_PUSH_ITEMS} entries`],
      [
        { items: Array.from({ length: MAX_DVS_PUSH_ITEMS + 1 }, () => 1) },
        `items must be an array of 1 to ${MAX_DVS_PUSH_ITEMS} entries`,
      ],
    ];
    for (const [body, detail] of badPushBodies) {
      const failure = await rejectionCode(() =>
        invoke(
          routes,
          'POST',
          '/control/connectors/:id/push',
          contextOf(body, 'http://localhost/control/connectors/peer-orders/push', {
            id: 'peer-orders',
          }),
        ),
      );
      assert.equal(failure.code, 'E_VIRTUALIZATION_BAD_REQUEST', detail);
      assert.equal(failure.detail, detail);
    }
    const unknownPush = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/push',
        contextOf({ items: [1] }, 'http://localhost/control/connectors/nope/push', { id: 'nope' }),
      ),
    );
    assert.equal(unknownPush.code, 'E_CONNECTOR_UNKNOWN');

    const usage = await invoke(routes, 'GET', '/control/usage', contextOf(undefined, 'http://localhost/control/usage'));
    assert.deepEqual(usage.results, [
      { connectorId: 'peer-orders', pull: 2, refusals: 1, lastDecisionId: pullResults.decisionId },
      { connectorId: 'pg-1', pull: 0, refusals: 2, lastDecisionId: null },
    ]);
    const decisions = await invoke(
      routes,
      'GET',
      '/control/decisions',
      contextOf(undefined, 'http://localhost/control/decisions'),
    );
    assert.deepEqual(decisions.results, [
      {
        decisionId: pullResults.decisionId,
        operation: 'pull',
        connectorId: 'peer-orders',
        kind: 'novadb',
        table: 'orders',
        priority: 100,
      },
    ]);
    const decision = await invoke(
      routes,
      'GET',
      '/control/decisions/:id',
      contextOf(undefined, `http://localhost/control/decisions/${pullResults.decisionId}`, {
        id: pullResults.decisionId,
      }),
    );
    assert.deepEqual(decision.results, (decisions.results as unknown[])[0]);
    const missingDecision = await rejectionCode(() =>
      invoke(
        routes,
        'GET',
        '/control/decisions/:id',
        contextOf(undefined, 'http://localhost/control/decisions/dec-missing', { id: 'dec-missing' }),
      ),
    );
    assert.equal(missingDecision.code, 'E_DECISION_UNKNOWN');
    assert.equal(missingDecision.status, 404);
  } finally {
    await peer.close();
  }
});

test('gateway supports injected drivers, push success, registry option and timeout override', async () => {
  const registry = createConnectorRegistry();
  registry.register({ id: 'acme-1', kind: 'x-acme', location: 'acme://source' });
  registry.register({ id: 'pg-2', kind: 'postgres', location: 'postgres://db2' });
  const acme: DvsConnectorDriver = {
    kind: 'x-acme',
    async health() {
      return { state: 'up', ok: true };
    },
    async pull(_registration, table) {
      return {
        table,
        columns: [{ name: 'n', type: 'bigint' }],
        rows: [[7]],
        watermark: { groupId: 'acme', lsn: 3 },
        replayDigest: 'a'.repeat(64),
      };
    },
    async push(_registration, items) {
      return { applied: items.length };
    },
  };
  const healthOnly: DvsConnectorDriver = {
    kind: 'postgres',
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const gateway = createVirtualizationGateway({
    registry,
    drivers: new Map([
      ['x-acme', acme],
      ['postgres', healthOnly],
    ]),
  });
  assert.equal(gateway.registry, registry);
  const routes = new Map<string, RouteHandler>();
  gateway.register({
    lsn: () => 9,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  });
  const pushed = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/push',
    contextOf({ items: [{ a: 1 }, { b: 2 }] }, 'http://localhost/control/connectors/acme-1/push', {
      id: 'acme-1',
    }),
  );
  assert.deepEqual(pushed.results, { connectorId: 'acme-1', applied: 2 });
  const pulled = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/pull',
    contextOf({ table: 'acme_table' }, 'http://localhost/control/connectors/acme-1/pull', {
      id: 'acme-1',
    }),
  );
  assert.deepEqual((pulled.results as { rows: unknown[] }).rows, [[7]]);
  const health = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/health',
    contextOf(undefined, 'http://localhost/control/connectors/pg-2/health', { id: 'pg-2' }),
  );
  assert.deepEqual(health.results, { id: 'pg-2', kind: 'postgres', health: { state: 'up', ok: true } });
  const pullRefused = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      contextOf({ table: 't' }, 'http://localhost/control/connectors/pg-2/pull', { id: 'pg-2' }),
    ),
  );
  assert.equal(pullRefused.code, 'E_CAPABILITY_UNSUPPORTED');
  const pushRefused = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/connectors/:id/push',
      contextOf({ items: [1] }, 'http://localhost/control/connectors/pg-2/push', { id: 'pg-2' }),
    ),
  );
  assert.equal(pushRefused.code, 'E_CAPABILITY_UNSUPPORTED');

  const slowPeer = await startPeer();
  try {
    slowPeer.setHandler((_req, res) => {
      setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          sendJson(res, { results: { rows: [], nextCursor: null }, applied: 1 });
        }
      }, 100);
    });
    const timingGateway = createVirtualizationGateway({ requestTimeoutMs: 25 });
    const timingRoutes = new Map<string, RouteHandler>();
    timingGateway.register({
      lsn: () => 1,
      add(method, pattern, handler) {
        timingRoutes.set(`${method} ${pattern}`, handler);
      },
    });
    await invoke(
      timingRoutes,
      'POST',
      '/control/connectors',
      contextOf(
        { id: 'slow-peer', kind: 'novadb', location: `novadb://127.0.0.1:${slowPeer.port}` },
        'http://localhost/control/connectors',
      ),
    );
    const timedOut = await rejectionCode(() =>
      invoke(
        timingRoutes,
        'POST',
        '/control/connectors/:id/pull',
        contextOf({ table: 'orders' }, 'http://localhost/control/connectors/slow-peer/pull', {
          id: 'slow-peer',
        }),
      ),
    );
    assert.equal(timedOut.code, 'E_CONNECTOR_UNREACHABLE');
    assert.equal(timedOut.status, 502);
  } finally {
    await slowPeer.close();
  }
});

test('virtualization gateway exposes connector audit pages, jsonl export and verification', async () => {
  const gateway = createVirtualizationGateway();
  const routes = new Map<string, RouteHandler>();
  gateway.register({
    lsn: () => 44,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  });
  await invoke(routes, 'POST', '/control/connectors', contextOf(
    { id: 'pg-1', kind: 'postgres', location: 'pg://a' },
    'http://localhost/control/connectors',
  ));
  await invoke(routes, 'PUT', '/control/connectors/:id', contextOf(
    { kind: 'postgres', location: 'pg://b', priority: 150 },
    'http://localhost/control/connectors/pg-1',
    { id: 'pg-1' },
  ));
  await invoke(routes, 'POST', '/control/connectors', contextOf(
    { id: 's3-1', kind: 'aws-s3', location: 's3://bucket' },
    'http://localhost/control/connectors',
  ));
  await invoke(routes, 'DELETE', '/control/connectors/:id', contextOf(
    undefined,
    'http://localhost/control/connectors/s3-1',
    { id: 's3-1' },
  ));

  const listed = await invoke(routes, 'GET', '/control/connectors/audit', contextOf(
    undefined,
    'http://localhost/control/connectors/audit?limit=2',
  ));
  const audit = (listed.results as { audit: Record<string, unknown> }).audit;
  assert.equal(audit['matched'], 4);
  assert.equal((audit['entries'] as unknown[]).length, 2);
  assert.equal(audit['nextAfter'], 2);
  assert.equal((audit['head'] as { seq: number }).seq, 4);
  assert.equal(audit['intact'], true);

  const filtered = await invoke(routes, 'GET', '/control/connectors/audit', contextOf(
    undefined,
    'http://localhost/control/connectors/audit?action=remove&connectorId=s3-1&after=2',
  ));
  const entries = (filtered.results as { audit: { entries: Array<Record<string, unknown>> } }).audit.entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!['action'], 'remove');
  assert.equal(entries[0]!['connectorId'], 's3-1');

  const jsonl = await invoke(routes, 'GET', '/control/connectors/audit', contextOf(
    undefined,
    'http://localhost/control/connectors/audit?format=jsonl&limit=1',
  ));
  assert.equal(jsonl.status, 200);
  assert.equal(jsonl.results, null);
  assert.equal(jsonl.raw?.contentType, 'application/x-ndjson; charset=utf-8');
  assert.equal(
    jsonl.raw?.headers?.['content-disposition'],
    'attachment; filename="dvs-connector-audit.jsonl"',
  );
  assert.equal(jsonl.raw?.headers?.['x-nova-applied'], '44');
  assert.equal((JSON.parse(jsonl.raw!.body.trim()) as { seq: number }).seq, 1);

  const verified = await invoke(routes, 'GET', '/control/connectors/audit/verify', contextOf(
    undefined,
    'http://localhost/control/connectors/audit/verify',
  ));
  const verification = (verified.results as { verification: Record<string, unknown> }).verification;
  assert.equal(verification['valid'], true);
  assert.equal(verification['checked'], 4);
  assert.equal((verification['head'] as { seq: number }).seq, 4);

  const badUrls = [
    'http://localhost/control/connectors/audit?unknown=1',
    'http://localhost/control/connectors/audit?action=drop',
    'http://localhost/control/connectors/audit?connectorId=',
    `http://localhost/control/connectors/audit?connectorId=${'x'.repeat(129)}`,
    'http://localhost/control/connectors/audit?after=-1',
    'http://localhost/control/connectors/audit?after=12345678901',
    'http://localhost/control/connectors/audit?limit=abc',
    'http://localhost/control/connectors/audit?limit=0',
    'http://localhost/control/connectors/audit?limit=201',
    'http://localhost/control/connectors/audit?format=xml',
    'http://localhost/control/connectors/audit/verify?limit=1',
  ];
  for (const url of badUrls) {
    const key = url.includes('/verify')
      ? 'GET /control/connectors/audit/verify'
      : 'GET /control/connectors/audit';
    const rejection = await rejectionCode(() => invoke(routes, 'GET', key.slice(4), contextOf(undefined, url)));
    assert.equal(rejection.code, 'E_VIRTUALIZATION_BAD_REQUEST', url);
    assert.equal(rejection.status, 422, url);
  }
});

test('virtualization gateway restores connectors, freeze state and audit from persistence', async () => {
  let stored: unknown = null;
  const saves: ConnectorSnapshot[] = [];
  const persistence = {
    load: () => stored,
    save: (snapshot: ConnectorSnapshot) => {
      saves.push(snapshot);
      stored = snapshot;
    },
  };
  const firstGateway = createVirtualizationGateway({ connectorPersistence: persistence });
  assert.equal(firstGateway.registry.list(undefined).length, 0);
  firstGateway.registry.register({ id: 'pg', kind: 'postgres', location: 'pg://a' });
  assert.equal(saves.length, 1);
  firstGateway.registry.resolve('postgres');
  assert.equal(saves.length, 2);
  assert.equal(saves[1]!.frozen, true);
  assert.equal(saves[1]!.connectors.length, 1);
  assert.equal(saves[1]!.audit.entries.length, 1);

  const secondGateway = createVirtualizationGateway({ connectorPersistence: persistence });
  assert.equal(secondGateway.registry.list(undefined).length, 1);
  assert.equal(secondGateway.registry.verifyAudit().valid, true);
  assert.throws(
    () => secondGateway.registry.remove('pg'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_REGISTRY_FROZEN',
  );
  assert.equal(saves.length, 2);
  assert.equal(saves[1]!.audit.entries.length, 1);

  const invalid = createVirtualizationGateway({
    connectorPersistence: { load: () => ({ schema: 2 }), save: () => undefined },
  });
  assert.equal(invalid.registry.list(undefined).length, 0);
  assert.equal(invalid.registry.verifyAudit().valid, true);
});

test('pull approval routes gate connector pulls and expose listing, audit and decisions', async () => {
  let pulls = 0;
  let tick = 1_000;
  const driver: DvsConnectorDriver = {
    kind: 'postgres',
    async pull(_registration, table) {
      pulls += 1;
      return {
        table,
        columns: [{ name: 'id', type: 'bigint' }],
        rows: [[7]],
        watermark: { groupId: 'pg', lsn: pulls },
        replayDigest: 'a'.repeat(64),
      };
    },
    async push(_registration, items) {
      return { applied: items.length };
    },
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const gateway = createVirtualizationGateway({
    now: () => tick,
    drivers: new Map([['postgres', driver]]),
    pullApprovalTtlMs: 5_000,
    pullApprovalQuorum: 1,
    pullApprovalApprovers: ['bob'],
  });
  const routes = new Map<string, RouteHandler>();
  gateway.register({
    lsn: () => 55,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  });
  const ctx = (
    body: unknown,
    url: string,
    params: Readonly<Record<string, string>> = {},
    principal?: string,
    headers?: Readonly<Record<string, string | string[] | undefined>>,
  ): VirtualizationHttpContext => ({
    tenant: 'acme',
    body,
    url: new URL(url),
    params,
    ...(principal === undefined ? {} : { principal }),
    ...(headers === undefined ? {} : { headers }),
  });
  const registered = await invoke(
    routes,
    'POST',
    '/control/connectors',
    ctx(
      {
        id: 'pg',
        kind: 'postgres',
        location: 'postgres://db1',
        pullApproval: 'required',
        pullApprovalQuorum: 1,
        pullApprovalApprovers: ['bob'],
        pullApprovalTtlMs: 5_000,
      },
      'http://localhost/control/connectors',
    ),
  );
  assert.equal(registered.status, 200);
  const missingPrincipal = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx({ table: 'orders' }, 'http://localhost/control/connectors/pg/pull', { id: 'pg' }),
    ),
  );
  assert.equal(missingPrincipal.code, 'E_DVS_BAD_APPROVAL');
  assert.equal(missingPrincipal.status, 422);
  assert.equal(pulls, 0);

  const requested = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/pull',
    ctx(
      { table: 'orders', reason: 'monthly close' },
      'http://localhost/control/connectors/pg/pull',
      { id: 'pg' },
      'alice',
    ),
  );
  assert.equal(requested.status, 202);
  assert.equal(pulls, 0);
  const pending = (requested.results as { approval: Record<string, unknown> }).approval;
  assert.equal(pending['approvalId'], 'dvspull-1');
  assert.equal(pending['state'], 'pending');
  assert.equal(pending['reason'], 'monthly close');
  assert.equal(pending['connectorId'], 'pg');
  assert.equal(pending['connectorKind'], 'postgres');
  assert.equal(pending['table'], 'orders');
  assert.equal(pending['quorum'], 1);
  assert.equal(pending['requestedBy'], 'alice');

  const invalidHeader = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx(
        { table: 'orders' },
        'http://localhost/control/connectors/pg/pull',
        { id: 'pg' },
        'alice',
        { 'x-novadb-dvs-pull-approval': 'bad' },
      ),
    ),
  );
  assert.equal(invalidHeader.code, 'E_DVS_BAD_APPROVAL');
  const missingApproval = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx(
        { table: 'orders' },
        'http://localhost/control/connectors/pg/pull',
        { id: 'pg' },
        'alice',
        { 'x-novadb-dvs-pull-approval': 'dvspull-99' },
      ),
    ),
  );
  assert.equal(missingApproval.code, 'E_DVS_PULL_APPROVAL_NOT_FOUND');
  assert.equal(missingApproval.status, 404);

  const missingDecisionPrincipal = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/pull-approvals/:approvalId/approve',
      ctx(null, 'http://localhost/control/pull-approvals/dvspull-1/approve', {
        approvalId: 'dvspull-1',
      }),
    ),
  );
  assert.equal(missingDecisionPrincipal.code, 'E_DVS_BAD_APPROVAL');
  const selfApproval = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/pull-approvals/:approvalId/approve',
      ctx({ reason: 'mine' }, 'http://localhost/control/pull-approvals/dvspull-1/approve', {
        approvalId: 'dvspull-1',
      }, 'alice'),
    ),
  );
  assert.equal(selfApproval.code, 'E_DVS_PULL_APPROVAL_FORBIDDEN');
  assert.equal(selfApproval.status, 403);

  const approved = await invoke(
    routes,
    'POST',
    '/control/pull-approvals/:approvalId/approve',
    ctx({ reason: 'approved' }, 'http://localhost/control/pull-approvals/dvspull-1/approve', {
      approvalId: 'dvspull-1',
    }, 'bob'),
  );
  assert.equal(approved.status, 200);
  assert.equal((approved.results as { approval: { state: string } }).approval.state, 'approved');

  const listed = await invoke(
    routes,
    'GET',
    '/control/pull-approvals',
    ctx(
      undefined,
      'http://localhost/control/pull-approvals?state=approved&connectorId=pg&table=orders&limit=10&offset=0',
    ),
  );
  assert.equal(listed.status, 200);
  const listedAll = await invoke(
    routes,
    'GET',
    '/control/pull-approvals',
    ctx(undefined, 'http://localhost/control/pull-approvals'),
  );
  assert.equal((listedAll.results as { total: number }).total, 1);
  const page = listed.results as {
    approvals: Record<string, unknown>[];
    total: number;
    limit: number;
    offset: number;
  };
  assert.equal(page.total, 1);
  assert.equal(page.limit, 10);
  assert.equal(page.offset, 0);
  assert.equal(page.approvals[0]?.['approvalId'], 'dvspull-1');
  const fetched = await invoke(
    routes,
    'GET',
    '/control/pull-approvals/:approvalId',
    ctx(undefined, 'http://localhost/control/pull-approvals/dvspull-1', {
      approvalId: 'dvspull-1',
    }),
  );
  assert.equal(
    (fetched.results as { approval: { approvalId: string } }).approval.approvalId,
    'dvspull-1',
  );
  const missingGet = await rejectionCode(() =>
    invoke(
      routes,
      'GET',
      '/control/pull-approvals/:approvalId',
      ctx(undefined, 'http://localhost/control/pull-approvals/dvspull-99', {
        approvalId: 'dvspull-99',
      }),
    ),
  );
  assert.equal(missingGet.code, 'E_DVS_PULL_APPROVAL_NOT_FOUND');

  const pulled = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/pull',
    ctx(
      { table: 'orders' },
      'http://localhost/control/connectors/pg/pull',
      { id: 'pg' },
      'alice',
      { 'x-other': '1', 'X-NovaDB-DVS-Pull-Approval': ['dvspull-1'] },
    ),
  );
  assert.equal(pulled.status, 200);
  assert.equal(pulls, 1);
  const pulledResults = pulled.results as Record<string, unknown>;
  assert.equal(pulledResults['approvalId'], 'dvspull-1');
  assert.deepEqual(pulledResults['rows'], [[7]]);
  const replay = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx(
        { table: 'orders' },
        'http://localhost/control/connectors/pg/pull',
        { id: 'pg' },
        'alice',
        { 'x-novadb-dvs-pull-approval': 'dvspull-1' },
      ),
    ),
  );
  assert.equal(replay.code, 'E_DVS_PULL_APPROVAL_CONFLICT');
  assert.equal(pulls, 1);

  const auditWindow = await invoke(
    routes,
    'GET',
    '/control/pull-approvals/audit',
    ctx(undefined, 'http://localhost/control/pull-approvals/audit?after=1&limit=1&connectorId=pg'),
  );
  assert.equal(
    (auditWindow.results as { audit: { entries: Record<string, unknown>[] } }).audit.entries[0]?.['seq'],
    2,
  );
  const auditJson = await invoke(
    routes,
    'GET',
    '/control/pull-approvals/audit',
    ctx(
      undefined,
      'http://localhost/control/pull-approvals/audit?approvalId=dvspull-1&event=consumed&limit=10',
    ),
  );
  const auditPage = (auditJson.results as { audit: { entries: Record<string, unknown>[]; matched: number } })
    .audit;
  assert.equal(auditPage.matched, 1);
  assert.equal(auditPage.entries[0]?.['event'], 'consumed');
  assert.equal(auditPage.entries[0]?.['state'], 'consumed');
  const auditJsonl = await invoke(
    routes,
    'GET',
    '/control/pull-approvals/audit',
    ctx(undefined, 'http://localhost/control/pull-approvals/audit?format=jsonl'),
  );
  assert.equal(auditJsonl.status, 200);
  assert.equal(auditJsonl.results, null);
  assert.equal(auditJsonl.raw?.contentType, 'application/x-ndjson; charset=utf-8');
  assert.equal(
    auditJsonl.raw?.headers?.['content-disposition'],
    'attachment; filename="dvs-pull-approval-audit.jsonl"',
  );
  assert.equal(auditJsonl.raw?.headers?.['x-nova-applied'], '55');
  assert.equal(auditJsonl.raw?.body.trimEnd().split('\n').length, 3);
  const verified = await invoke(
    routes,
    'GET',
    '/control/pull-approvals/audit/verify',
    ctx(undefined, 'http://localhost/control/pull-approvals/audit/verify'),
  );
  assert.equal((verified.results as { verification: { valid: boolean } }).verification.valid, true);

  for (const url of [
    '/control/pull-approvals?extra=1',
    '/control/pull-approvals?state=bad',
    '/control/pull-approvals?connectorId=',
    `/control/pull-approvals?connectorId=${'x'.repeat(257)}`,
    '/control/pull-approvals?table=bad%20name',
    '/control/pull-approvals?limit=0',
    '/control/pull-approvals?limit=201',
    '/control/pull-approvals?limit=x',
    '/control/pull-approvals?offset=-1',
    '/control/pull-approvals?offset=12345678901',
    '/control/pull-approvals/audit?extra=1',
    '/control/pull-approvals/audit?approvalId=bad',
    '/control/pull-approvals/audit?event=bad',
    '/control/pull-approvals/audit?connectorId=',
    '/control/pull-approvals/audit?connectorId=' + 'x'.repeat(257),
    '/control/pull-approvals/audit?after=-1',
    '/control/pull-approvals/audit?after=12345678901',
    '/control/pull-approvals/audit?limit=0',
    '/control/pull-approvals/audit?limit=201',
    '/control/pull-approvals/audit?limit=x',
    '/control/pull-approvals/audit?format=csv',
    '/control/pull-approvals/audit/verify?extra=1',
    '/control/pull-approvals/dvspull-1?extra=1',
  ]) {
    const pathname = new URL(url, 'http://localhost').pathname;
    const pattern = pathname === '/control/pull-approvals/dvspull-1'
      ? '/control/pull-approvals/:approvalId'
      : pathname;
    const params = pattern === '/control/pull-approvals/:approvalId'
      ? { approvalId: 'dvspull-1' }
      : {};
    const failure = await rejectionCode(() =>
      invoke(routes, 'GET', pattern, ctx(undefined, `http://localhost${url}`, params)),
    );
    assert.equal(failure.code, 'E_VIRTUALIZATION_BAD_REQUEST', url);
    assert.equal(failure.status, 422, url);
  }

  for (const [body, detail] of [
    ['bad', 'approval decision body must be an object'],
    [{ reason: 'ok', extra: 1 }, 'approval decision field extra is not declared'],
    [{ reason: '' }, 'reason must be a non-empty string of at most 512 characters'],
    [{ reason: 'x'.repeat(513) }, 'reason must be a non-empty string of at most 512 characters'],
  ] as const) {
    const failure = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/pull-approvals/:approvalId/approve',
        ctx(body, 'http://localhost/control/pull-approvals/dvspull-1/approve', {
          approvalId: 'dvspull-1',
        }, 'bob'),
      ),
    );
    assert.equal(failure.code, 'E_DVS_BAD_APPROVAL');
    assert.equal(failure.detail, detail);
  }
  const blankReason = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/pull-approvals/:approvalId/reject',
      ctx({ reason: 7 }, 'http://localhost/control/pull-approvals/dvspull-1/reject', {
        approvalId: 'dvspull-1',
      }, 'bob'),
    ),
  );
  assert.equal(blankReason.code, 'E_DVS_BAD_APPROVAL');

  for (const [body, detail] of [
    [{ table: 'orders', reason: 7 }, 'reason must be a non-empty string of at most 512 characters'],
    [{ table: 'orders', reason: '' }, 'reason must be a non-empty string of at most 512 characters'],
    [
      { table: 'orders', reason: 'x'.repeat(513) },
      'reason must be a non-empty string of at most 512 characters',
    ],
  ] as const) {
    const failure = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/pull',
        ctx(body, 'http://localhost/control/connectors/pg/pull', { id: 'pg' }, 'alice'),
      ),
    );
    assert.equal(failure.code, 'E_VIRTUALIZATION_BAD_REQUEST');
    assert.equal(failure.detail, detail);
  }

  const simplified = await invoke(
    routes,
    'PUT',
    '/control/connectors/:id',
    ctx(
      { kind: 'postgres', location: 'postgres://db1', pullApproval: 'required' },
      'http://localhost/control/connectors/pg',
      { id: 'pg' },
    ),
  );
  assert.equal(simplified.status, 200);
  const second = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/pull',
    ctx(
      { table: 'orders' },
      'http://localhost/control/connectors/pg/pull',
      { id: 'pg' },
      'alice',
      { 'x-other': '1' },
    ),
  );
  assert.equal(second.status, 202);
  assert.equal((second.results as { approval: { approvalId: string } }).approval.approvalId, 'dvspull-2');
  const rejected = await invoke(
    routes,
    'POST',
    '/control/pull-approvals/:approvalId/reject',
    ctx({ reason: null }, 'http://localhost/control/pull-approvals/dvspull-2/reject', {
      approvalId: 'dvspull-2',
    }, 'bob'),
  );
  assert.equal((rejected.results as { approval: { state: string } }).approval.state, 'rejected');
  const rejectedPull = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx(
        { table: 'orders' },
        'http://localhost/control/connectors/pg/pull',
        { id: 'pg' },
        'alice',
        { 'x-novadb-dvs-pull-approval': 'dvspull-2' },
      ),
    ),
  );
  assert.equal(rejectedPull.code, 'E_DVS_PULL_APPROVAL_CONFLICT');

  const third = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/pull',
    ctx(
      { table: 'orders' },
      'http://localhost/control/connectors/pg/pull',
      { id: 'pg' },
      'alice',
      { 'x-novadb-dvs-pull-approval': undefined },
    ),
  );
  assert.equal((third.results as { approval: { approvalId: string } }).approval.approvalId, 'dvspull-3');
  const withdrawn = await invoke(
    routes,
    'POST',
    '/control/pull-approvals/:approvalId/withdraw',
    ctx({}, 'http://localhost/control/pull-approvals/dvspull-3/withdraw', {
      approvalId: 'dvspull-3',
    }, 'alice'),
  );
  assert.equal((withdrawn.results as { approval: { state: string } }).approval.state, 'withdrawn');

  const policyNone = await invoke(
    routes,
    'POST',
    '/control/connectors',
    ctx(
      { id: 'pg-plain', kind: 'postgres', location: 'postgres://db2' },
      'http://localhost/control/connectors',
    ),
  );
  assert.equal(policyNone.status, 200);
  const plainPull = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/pull',
    ctx(
      { table: 'orders', reason: null },
      'http://localhost/control/connectors/pg-plain/pull',
      { id: 'pg-plain' },
      'alice',
      { 'x-novadb-dvs-pull-approval': undefined },
    ),
  );
  assert.equal(plainPull.status, 200);
  assert.equal((plainPull.results as Record<string, unknown>)['approvalId'], undefined);
  assert.equal(pulls, 2);

  tick += 10;
  assert.equal(gateway.pullApprovals.list().total, 3);
});

test('virtualization gateway persists data-plane usage and decisions across restarts', async () => {
  const driver: DvsConnectorDriver = {
    kind: 'postgres',
    async pull(_registration, table) {
      return {
        table,
        columns: [{ name: 'n', type: 'bigint' }],
        rows: [[42]],
        watermark: { groupId: 'pg', lsn: 7 },
        replayDigest: 'b'.repeat(64),
      };
    },
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const registry = createConnectorRegistry();
  registry.register({ id: 'pg', kind: 'postgres', location: 'postgres://db' });
  let stored: unknown = null;
  const saves: DvsDataPlaneSnapshot[] = [];
  const persistence = {
    load: () => stored,
    save: (snapshot: DvsDataPlaneSnapshot) => {
      saves.push(snapshot);
      stored = snapshot;
    },
  };
  const drivers = new Map<string, DvsConnectorDriver>([['postgres', driver]]);
  const first = createVirtualizationGateway({ registry, drivers, dataPlanePersistence: persistence });
  const routes = new Map<string, RouteHandler>();
  first.register({
    lsn: () => 5,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  });
  const pulled = await invoke(
    routes,
    'POST',
    '/control/connectors/:id/pull',
    contextOf({ table: 'orders' }, 'http://localhost/control/connectors/pg/pull', { id: 'pg' }),
  );
  const pulledResults = pulled.results as { decisionId: string; rows: unknown[] };
  assert.deepEqual(pulledResults.rows, [[42]]);
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.schema, 1);
  assert.deepEqual(saves[0]!.usage, [
    { connectorId: 'pg', pull: 1, refusals: 0, lastDecisionId: pulledResults.decisionId },
  ]);
  assert.equal(saves[0]!.decisions.length, 1);
  const refused = await rejectionCode(() =>
    invoke(
      routes,
      'POST',
      '/control/connectors/:id/push',
      contextOf({ items: [1] }, 'http://localhost/control/connectors/pg/push', { id: 'pg' }),
    ),
  );
  assert.equal(refused.code, 'E_CAPABILITY_UNSUPPORTED');
  assert.equal(saves.length, 2);
  assert.equal(saves[1]!.usage[0]!.refusals, 1);

  const second = createVirtualizationGateway({
    registry,
    drivers,
    dataPlanePersistence: persistence,
  });
  const restoredRoutes = new Map<string, RouteHandler>();
  second.register({
    lsn: () => 6,
    add(method, pattern, handler) {
      restoredRoutes.set(`${method} ${pattern}`, handler);
    },
  });
  const usage = await invoke(
    restoredRoutes,
    'GET',
    '/control/usage',
    contextOf(undefined, 'http://localhost/control/usage'),
  );
  assert.deepEqual(usage.results, [
    { connectorId: 'pg', pull: 1, refusals: 1, lastDecisionId: pulledResults.decisionId },
  ]);
  const decisions = await invoke(
    restoredRoutes,
    'GET',
    '/control/decisions',
    contextOf(undefined, 'http://localhost/control/decisions'),
  );
  assert.deepEqual(
    (decisions.results as { decisionId: string }[]).map((entry) => entry.decisionId),
    [pulledResults.decisionId],
  );
  const single = await invoke(
    restoredRoutes,
    'GET',
    '/control/decisions/:id',
    contextOf(undefined, `http://localhost/control/decisions/${pulledResults.decisionId}`, {
      id: pulledResults.decisionId,
    }),
  );
  assert.equal((single.results as { table: string }).table, 'orders');
  const again = await invoke(
    restoredRoutes,
    'POST',
    '/control/connectors/:id/pull',
    contextOf({ table: 'orders' }, 'http://localhost/control/connectors/pg/pull', { id: 'pg' }),
  );
  assert.equal((again.results as { decisionId: string }).decisionId, pulledResults.decisionId);
  assert.equal(saves.length, 3);
  assert.equal(saves[2]!.usage[0]!.pull, 2);
  assert.equal(saves[2]!.decisions.length, 1);

  const malformed = createVirtualizationGateway({
    registry,
    drivers,
    dataPlanePersistence: { load: () => ({ schema: 99 }), save: () => undefined },
  });
  assert.equal(malformed.registry.list(undefined).length, 1);
});

test('gateway scopes connectors by tenant and enforces the policy matrix over a real HTTP peer', async () => {
  const peer = await startPeer();
  try {
    peer.setHandler((req, res) => {
      if (req.url === '/capabilities') {
        sendJson(res, { results: { profile: 'full', capabilities: ['query'] }, applied: 1 });
        return;
      }
      if (req.url?.startsWith('/tables/orders/items')) {
        sendJson(res, {
          results: {
            rows: [{ key: 'k1', value: { amount: 10 }, version: 1, lsn: 2 }],
            nextCursor: null,
          },
          applied: 2,
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"code":"E_TABLE_NOT_FOUND"}');
    });
    const gateway = createVirtualizationGateway({
      now: () => 1000,
      policyMatrix: [
        {
          tenant: '*',
          kind: 'novadb',
          pullApproval: 'required',
          pullApprovalQuorum: 2,
          pullApprovalApprovers: ['bob', 'carol'],
          pullApprovalTtlMs: 30_000,
        },
        { tenant: 'acme', kind: 'novadb', pullApproval: 'none' },
        { tenant: 'charlie', kind: 'novadb', pullApproval: 'required' },
      ],
    });
    const routes = new Map<string, RouteHandler>();
    gateway.register({
      lsn: () => 9,
      add(method, pattern, handler) {
        routes.set(`${method} ${pattern}`, handler);
      },
    });
    const ctx = (
      tenant: string,
      body: unknown,
      url: string,
      params: Readonly<Record<string, string>> = {},
      principal?: string,
      headers?: Readonly<Record<string, string | string[] | undefined>>,
    ): VirtualizationHttpContext => ({
      tenant,
      body,
      url: new URL(url),
      params,
      ...(principal === undefined ? {} : { principal }),
      ...(headers === undefined ? {} : { headers }),
    });
    const location = `novadb://127.0.0.1:${peer.port}`;
    const pullUrl = (id: string): string => `http://localhost/control/connectors/${id}/pull`;
    const policyUrl = (id: string): string => `http://localhost/control/connectors/${id}/policy`;
    const register = async (tenant: string, body: Record<string, unknown>): Promise<void> => {
      const reply = await invoke(
        routes,
        'POST',
        '/control/connectors',
        ctx(tenant, body, 'http://localhost/control/connectors'),
      );
      assert.equal(reply.status, 200);
    };
    const crossRegister = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors',
        ctx('bravo', { id: 'bravo-pg', kind: 'postgres', location: 'postgres://b', tenant: 'acme' }, 'http://localhost/control/connectors'),
      ),
    );
    assert.equal(crossRegister.code, 'E_DVS_TENANT_FORBIDDEN');
    await register('acme', { id: 'shared', kind: 'novadb', location });
    await register('acme', { id: 'acme-only', kind: 'novadb', location, tenant: 'acme', priority: 200 });
    await register('acme', { id: 'pg-acme', kind: 'postgres', location: 'postgres://db', tenant: 'acme' });

    const listed = async (tenant: string, query = ''): Promise<string[]> => {
      const reply = await invoke(
        routes,
        'GET',
        '/control/connectors',
        ctx(tenant, undefined, `http://localhost/control/connectors${query}`),
      );
      const connectors = (reply.results as { connectors: Record<string, unknown>[] }).connectors;
      return connectors.map((entry) => String(entry['id']));
    };
    assert.deepEqual(await listed('bravo'), ['shared']);
    assert.deepEqual(await listed('charlie'), ['shared']);
    assert.deepEqual(await listed('acme'), ['acme-only', 'shared', 'pg-acme']);
    assert.deepEqual(await listed('bravo', '?kind=postgres'), []);
    assert.deepEqual(await listed('acme', '?kind=postgres'), ['pg-acme']);

    const matrixReply = await invoke(
      routes,
      'GET',
      '/control/policy-matrix',
      ctx('bravo', undefined, 'http://localhost/control/policy-matrix'),
    );
    const matrixRules = (matrixReply.results as { rules: Record<string, unknown>[] }).rules;
    assert.equal(matrixRules.length, 3);
    assert.deepEqual(matrixRules[0]!['pullApprovalApprovers'], ['bob', 'carol']);
    assert.equal(matrixRules[0]!['pullApprovalQuorum'], 2);
    const matrixQuery = await rejectionCode(() =>
      invoke(
        routes,
        'GET',
        '/control/policy-matrix',
        ctx('bravo', undefined, 'http://localhost/control/policy-matrix?tenant=acme'),
      ),
    );
    assert.equal(matrixQuery.code, 'E_VIRTUALIZATION_BAD_REQUEST');

    const sharedPolicy = await invoke(
      routes,
      'GET',
      '/control/connectors/:id/policy',
      ctx('bravo', undefined, policyUrl('shared'), { id: 'shared' }),
    );
    assert.deepEqual(sharedPolicy.results, {
      connectorId: 'shared',
      kind: 'novadb',
      tenant: 'bravo',
      connectorTenant: '*',
      pullApproval: 'required',
      pullApprovalQuorum: 2,
      pullApprovalApprovers: ['bob', 'carol'],
      pullApprovalTtlMs: 30_000,
      matchedRule: { tenant: '*', kind: 'novadb' },
    });
    const acmePolicy = await invoke(
      routes,
      'GET',
      '/control/connectors/:id/policy',
      ctx('acme', undefined, policyUrl('acme-only'), { id: 'acme-only' }),
    );
    assert.deepEqual(acmePolicy.results, {
      connectorId: 'acme-only',
      kind: 'novadb',
      tenant: 'acme',
      connectorTenant: 'acme',
      pullApproval: 'none',
      pullApprovalQuorum: null,
      pullApprovalApprovers: null,
      pullApprovalTtlMs: null,
      matchedRule: { tenant: 'acme', kind: 'novadb' },
    });
    const unmatchedPolicy = await invoke(
      routes,
      'GET',
      '/control/connectors/:id/policy',
      ctx('acme', undefined, policyUrl('pg-acme'), { id: 'pg-acme' }),
    );
    assert.equal((unmatchedPolicy.results as Record<string, unknown>)['pullApproval'], 'none');
    assert.equal((unmatchedPolicy.results as Record<string, unknown>)['matchedRule'], null);
    const missingPolicy = await rejectionCode(() =>
      invoke(
        routes,
        'GET',
        '/control/connectors/:id/policy',
        ctx('acme', undefined, policyUrl('missing'), { id: 'missing' }),
      ),
    );
    assert.equal(missingPolicy.code, 'E_CONNECTOR_UNKNOWN');
    const policyQuery = await rejectionCode(() =>
      invoke(
        routes,
        'GET',
        '/control/connectors/:id/policy',
        ctx('acme', undefined, `${policyUrl('acme-only')}?x=1`, { id: 'acme-only' }),
      ),
    );
    assert.equal(policyQuery.code, 'E_VIRTUALIZATION_BAD_REQUEST');

    const peerRequestsBefore = peer.requests.length;
    const crossPolicy = await rejectionCode(() =>
      invoke(
        routes,
        'GET',
        '/control/connectors/:id/policy',
        ctx('bravo', undefined, policyUrl('acme-only'), { id: 'acme-only' }),
      ),
    );
    assert.equal(crossPolicy.code, 'E_DVS_TENANT_FORBIDDEN');
    assert.equal(crossPolicy.status, 403);
    const crossHealth = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/health',
        ctx('bravo', undefined, 'http://localhost/control/connectors/acme-only/health', { id: 'acme-only' }),
      ),
    );
    assert.equal(crossHealth.code, 'E_DVS_TENANT_FORBIDDEN');
    const crossPull = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/pull',
        ctx('bravo', { table: 'orders' }, pullUrl('acme-only'), { id: 'acme-only' }),
      ),
    );
    assert.equal(crossPull.code, 'E_DVS_TENANT_FORBIDDEN');
    const crossPush = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/push',
        ctx('bravo', { items: [1] }, 'http://localhost/control/connectors/acme-only/push', {
          id: 'acme-only',
        }),
      ),
    );
    assert.equal(crossPush.code, 'E_DVS_TENANT_FORBIDDEN');
    const crossUpdate = await rejectionCode(() =>
      invoke(
        routes,
        'PUT',
        '/control/connectors/:id',
        ctx('bravo', { kind: 'novadb', location }, 'http://localhost/control/connectors/acme-only', {
          id: 'acme-only',
        }),
      ),
    );
    assert.equal(crossUpdate.code, 'E_DVS_TENANT_FORBIDDEN');
    const crossDelete = await rejectionCode(() =>
      invoke(
        routes,
        'DELETE',
        '/control/connectors/:id',
        ctx('bravo', undefined, 'http://localhost/control/connectors/acme-only', { id: 'acme-only' }),
      ),
    );
    assert.equal(crossDelete.code, 'E_DVS_TENANT_FORBIDDEN');
    assert.equal(peer.requests.length, peerRequestsBefore);

    const pending = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx(
        'bravo',
        { table: 'orders', reason: 'policy matrix close' },
        pullUrl('shared'),
        { id: 'shared' },
        'alice',
      ),
    );
    assert.equal(pending.status, 202);
    const approval = (pending.results as { approval: Record<string, unknown> }).approval;
    assert.equal(approval['approvalId'], 'dvspull-1');
    assert.equal(approval['quorum'], 2);
    assert.deepEqual(approval['approvers'], ['bob', 'carol']);
    assert.equal(approval['expiresAt'], 31_000);
    const firstGrant = await invoke(
      routes,
      'POST',
      '/control/pull-approvals/:approvalId/approve',
      ctx('bravo', { reason: 'ok' }, 'http://localhost/control/pull-approvals/dvspull-1/approve', {
        approvalId: 'dvspull-1',
      }, 'bob'),
    );
    assert.equal((firstGrant.results as { approval: { state: string } }).approval.state, 'pending');
    const secondGrant = await invoke(
      routes,
      'POST',
      '/control/pull-approvals/:approvalId/approve',
      ctx('bravo', {}, 'http://localhost/control/pull-approvals/dvspull-1/approve', {
        approvalId: 'dvspull-1',
      }, 'carol'),
    );
    assert.equal((secondGrant.results as { approval: { state: string } }).approval.state, 'approved');
    const redeemed = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx(
        'bravo',
        { table: 'orders' },
        pullUrl('shared'),
        { id: 'shared' },
        'alice',
        { [DVS_PULL_APPROVAL_HEADER]: 'dvspull-1' },
      ),
    );
    assert.equal(redeemed.status, 200);
    const rows = (redeemed.results as { rows: unknown[][] }).rows;
    assert.equal(rows.length, 1);
    assert.equal((redeemed.results as { approvalId: string }).approvalId, 'dvspull-1');
    const replay = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/:id/pull',
        ctx(
          'bravo',
          { table: 'orders' },
          pullUrl('shared'),
          { id: 'shared' },
          'alice',
          { [DVS_PULL_APPROVAL_HEADER]: 'dvspull-1' },
        ),
      ),
    );
    assert.equal(replay.code, 'E_DVS_PULL_APPROVAL_CONFLICT');

    const defaulted = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx('charlie', { table: 'orders' }, pullUrl('shared'), { id: 'shared' }, 'alice'),
    );
    assert.equal(defaulted.status, 202);
    const defaultedApproval = (defaulted.results as { approval: Record<string, unknown> }).approval;
    assert.equal(defaultedApproval['quorum'], 1);
    assert.equal(defaultedApproval['approvers'], null);
    assert.equal(defaultedApproval['expiresAt'], 601_000);

    const direct = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx('acme', { table: 'orders' }, pullUrl('acme-only'), { id: 'acme-only' }, 'alice'),
    );
    assert.equal(direct.status, 200);
    assert.equal((direct.results as { approvalId?: string }).approvalId, undefined);
    assert.equal((direct.results as { rows: unknown[][] }).rows.length, 1);

    const crossRescope = await rejectionCode(() =>
      invoke(
        routes,
        'PUT',
        '/control/connectors/:id',
        ctx(
          'acme',
          { kind: 'novadb', location, tenant: 'bravo' },
          'http://localhost/control/connectors/acme-only',
          { id: 'acme-only' },
        ),
      ),
    );
    assert.equal(crossRescope.code, 'E_DVS_TENANT_FORBIDDEN');
    const updated = await invoke(
      routes,
      'PUT',
      '/control/connectors/:id',
      ctx('acme', { kind: 'novadb', location }, 'http://localhost/control/connectors/acme-only', {
        id: 'acme-only',
      }),
    );
    assert.equal((updated.results as { connector: Record<string, unknown> }).connector['tenant'], '*');
    assert.deepEqual(await listed('bravo'), ['acme-only', 'shared']);

    const bravoResolve = await rejectionCode(() =>
      invoke(
        routes,
        'POST',
        '/control/connectors/resolve',
        ctx('bravo', { kind: 'postgres' }, 'http://localhost/control/connectors/resolve'),
      ),
    );
    assert.equal(bravoResolve.code, 'E_DVS_TENANT_FORBIDDEN');
    const acmeResolve = await invoke(
      routes,
      'POST',
      '/control/connectors/resolve',
      ctx('acme', { kind: 'postgres' }, 'http://localhost/control/connectors/resolve'),
    );
    assert.deepEqual(acmeResolve.results, {
      selected: 'pg-acme',
      reason: 'priority=100',
      candidates: ['pg-acme'],
    });
    const frozenVisible = await rejectionCode(() =>
      invoke(
        routes,
        'PUT',
        '/control/connectors/:id',
        ctx('bravo', { kind: 'novadb', location }, 'http://localhost/control/connectors/shared', {
          id: 'shared',
        }),
      ),
    );
    assert.equal(frozenVisible.code, 'E_REGISTRY_FROZEN');
    const frozenHidden = await rejectionCode(() =>
      invoke(
        routes,
        'DELETE',
        '/control/connectors/:id',
        ctx('bravo', undefined, 'http://localhost/control/connectors/pg-acme', { id: 'pg-acme' }),
      ),
    );
    assert.equal(frozenHidden.code, 'E_DVS_TENANT_FORBIDDEN');
    const frozenOwn = await rejectionCode(() =>
      invoke(
        routes,
        'DELETE',
        '/control/connectors/:id',
        ctx('acme', undefined, 'http://localhost/control/connectors/pg-acme', { id: 'pg-acme' }),
      ),
    );
    assert.equal(frozenOwn.code, 'E_REGISTRY_FROZEN');
    const afterFreeze = await invoke(
      routes,
      'POST',
      '/control/connectors/:id/pull',
      ctx('acme', { table: 'orders' }, pullUrl('acme-only'), { id: 'acme-only' }, 'alice'),
    );
    assert.equal(afterFreeze.status, 200);
  } finally {
    await peer.close();
  }
});
