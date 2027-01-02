import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MAX_DVS_PUSH_ITEMS,
  NovaError,
  createConnectorRegistry,
  createVirtualizationGateway,
} from '../src/index.ts';
import type {
  ConnectorRegistration,
  ConnectorSnapshot,
  DvsConnectorDriver,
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
        credentialsRef: null,
        priority: 100,
        capabilities: ['read'],
      },
      {
        id: 'pg-1',
        kind: 'postgres',
        location: '[redacted]',
        credentialsRef: '[redacted]',
        priority: 100,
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
