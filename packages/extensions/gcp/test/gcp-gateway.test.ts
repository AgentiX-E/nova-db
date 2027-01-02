import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  NovaError,
  createGcpGateway,
  defineGcpExtension,
  type GcpConnectorDriver,
  type GcpConnectorSnapshot,
  type GcpGateway,
  type GcpGatewayHost,
  type GcpHttpContext,
  type GcpHttpReply,
  type GcpTokenSource,
} from '../src/index.ts';

interface RouteCapture {
  readonly routes: ReadonlyMap<string, (ctx: GcpHttpContext) => GcpHttpReply | Promise<GcpHttpReply>>;
  call(
    key: string,
    body: unknown,
    params?: Readonly<Record<string, string>>,
    url?: string,
  ): Promise<GcpHttpReply>;
}

function capture(gateway: GcpGateway, lsn = 31): RouteCapture {
  const routes = new Map<
    string,
    (ctx: GcpHttpContext) => GcpHttpReply | Promise<GcpHttpReply>
  >();
  const host: GcpGatewayHost = {
    lsn: () => lsn,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  return {
    routes,
    async call(key, body, params = {}, url = 'http://localhost/') {
      return routes.get(key)!({ tenant: 'acme', body, params, url: new URL(url) });
    },
  };
}

interface FakeRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

async function startFakeGcp(): Promise<{
  endpoint: string;
  requests: FakeRequest[];
  close(): Promise<void>;
}> {
  const requests: FakeRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured: FakeRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);
      const reply = (status: number, body: string, contentType = 'application/json'): void => {
        if (res.writableEnded) return;
        res.writeHead(status, { 'content-type': contentType });
        res.end(body);
      };
      if (captured.url.includes('slow')) {
        setTimeout(() => reply(200, '{}'), 150);
        return;
      }
      if (captured.url.includes('boom')) {
        reply(500, 'server exploded');
        return;
      }
      if (captured.url.includes('/storage/v1/b/fail-lake') && !captured.url.includes('/o')) {
        reply(500, 'bucket down');
        return;
      }
      if (captured.url.includes('alt=media')) {
        reply(200, 'payload', 'text/plain');
        return;
      }
      if (captured.url.includes('/upload/storage/v1/b/acme-lake/o?')) {
        reply(200, '{}');
        return;
      }
      if (captured.url.includes('/storage/v1/b/acme-lake/o')) {
        reply(
          200,
          JSON.stringify({
            items: [{ name: 'events/a', size: '1', updated: '2027-01-01T00:00:00Z' }],
          }),
        );
        return;
      }
      if (captured.url.includes('/storage/v1/b/acme-lake')) {
        reply(200, '{}');
        return;
      }
      reply(200, '{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

test('gateway registers, lists, resolves and persists connectors', async () => {
  const saved: GcpConnectorSnapshot[] = [];
  const initial = {
    schema: 1,
    connectors: [
      { id: 'lake', kind: 'gcs', location: 'gs://acme-lake', credentialsRef: 'gcp://default', priority: 100 },
    ],
  };
  const gateway = createGcpGateway({
    connectorPersistence: {
      load: () => initial,
      save: (snapshot) => saved.push(snapshot),
    },
  });
  assert.equal(gateway.registry.size(), 1);
  const host = capture(gateway);

  const listed = await host.call('GET /admin/gcp/connectors', undefined);
  assert.equal(listed.status, 200);
  assert.equal(listed.applied, 31);
  assert.deepEqual(
    (listed.results as { connectors: Array<{ id: string; capabilities: string[] }> }).connectors.map(
      (entry) => [entry.id, entry.capabilities.length],
    ),
    [['lake', 2]],
  );

  const created = await host.call('POST /admin/gcp/connectors', {
    id: 'orders',
    kind: 'bigquery',
    location: 'bigquery://acme-analytics/analytics/orders',
    priority: 150,
  });
  const connector = (created.results as { connector: Record<string, unknown> }).connector;
  assert.equal(connector['id'], 'orders');
  assert.equal(connector['kind'], 'bigquery');
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.schema, 2);
  assert.deepEqual(saved[0]!.connectors.map((entry) => entry.id), ['orders', 'lake']);

  await assert.rejects(
    () => host.call('POST /admin/gcp/connectors', { id: 'lake', kind: 'gcs', location: 'gs://acme-lake' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_CONFLICT',
  );
  const resolved = await host.call('POST /admin/gcp/connectors/resolve', { kind: 'gcs' });
  assert.deepEqual(resolved.results, {
    selected: 'lake',
    reason: 'priority=100',
    candidates: ['lake'],
  });
  await assert.rejects(
    () => host.call('POST /admin/gcp/connectors/resolve', { kind: '' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_CONNECTORS',
  );
  const updated = await host.call(
    'PUT /admin/gcp/connectors/:id',
    { kind: 'gcs', location: 'gs://acme-lake/next/', priority: 250 },
    { id: 'lake' },
  );
  assert.equal(updated.status, 200);
  assert.equal(updated.applied, 31);
  const updatedConnector = (updated.results as { connector: Record<string, unknown> }).connector;
  assert.equal(updatedConnector['location'], 'gs://acme-lake/next/');
  assert.equal(updatedConnector['priority'], 250);
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[1]!.connectors.map((entry) => entry.id), ['orders', 'lake']);
  const removed = await host.call('DELETE /admin/gcp/connectors/:id', undefined, { id: 'orders' });
  assert.equal(removed.status, 200);
  assert.equal(removed.applied, 31);
  assert.deepEqual(removed.results, { id: 'orders', removed: true });
  assert.equal(saved.length, 3);
  assert.deepEqual(saved[2]!.connectors.map((entry) => entry.id), ['lake']);
  await assert.rejects(
    () => host.call('DELETE /admin/gcp/connectors/:id', undefined, { id: 'orders' }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND',
  );

  const memoryOnly = createGcpGateway();
  assert.equal(memoryOnly.registry.size(), 0);
  assert.equal(Object.isFrozen(defineGcpExtension({})), true);
});

test('gateway data plane pulls, pushes and reports health over real HTTP', async () => {
  const fake = await startFakeGcp();
  try {
    const gateway = createGcpGateway({
      endpoint: fake.endpoint,
      tokenSource: {
        async getAccessToken(): Promise<string> {
          return 'gw-token';
        },
      },
    });
    const host = capture(gateway);
    await host.call('POST /admin/gcp/connectors', { id: 'lake', kind: 'gcs', location: 'gs://acme-lake/events/' });
    await host.call('POST /admin/gcp/connectors', { id: 'fail', kind: 'gcs', location: 'gs://fail-lake' });

    const download = await host.call(
      'POST /gcp/connectors/:id/pull',
      { query: { name: 'events/one.json' } },
      { id: 'lake' },
    );
    assert.equal(download.status, 200);
    assert.equal(download.applied, 31);
    assert.deepEqual(download.results, {
      rows: [{ name: 'events/one.json', content: 'payload', contentType: 'text/plain' }],
      nextCursor: null,
      degraded: false,
    });
    assert.equal(fake.requests[0]!.headers['authorization'], 'Bearer gw-token');
    assert.equal(fake.requests[0]!.url, '/storage/v1/b/acme-lake/o/events%2Fone.json?alt=media');

    const listed = await host.call('POST /gcp/connectors/:id/pull', {}, { id: 'lake' });
    assert.deepEqual(listed.results, {
      rows: [{ name: 'events/a', size: 1, updated: '2027-01-01T00:00:00Z' }],
      nextCursor: null,
      degraded: false,
    });
    assert.equal(fake.requests[1]!.url, '/storage/v1/b/acme-lake/o?prefix=events%2F');

    const cursored = await host.call(
      'POST /gcp/connectors/:id/pull',
      { query: { prefix: 'other/' }, cursor: 'page-2' },
      { id: 'lake' },
    );
    assert.equal(cursored.status, 200);
    assert.equal(fake.requests[2]!.url, '/storage/v1/b/acme-lake/o?prefix=other%2F&pageToken=page-2');

    const pushed = await host.call(
      'POST /gcp/connectors/:id/push',
      { items: [{ name: 'notes/one.txt', content: 'hello' }] },
      { id: 'lake' },
    );
    assert.equal(pushed.applied, 31);
    assert.deepEqual(pushed.results, { applied: 1, degraded: false });
    assert.equal(
      fake.requests[3]!.url,
      '/upload/storage/v1/b/acme-lake/o?uploadType=media&name=notes%2Fone.txt',
    );

    const healthy = await host.call('GET /gcp/connectors/:id/health', undefined, { id: 'lake' });
    assert.deepEqual(healthy.results, {
      ok: true,
      capabilities: ['batch-read', 'batch-write'],
      message: null,
    });
    const unhealthy = await host.call('GET /gcp/connectors/:id/health', undefined, { id: 'fail' });
    const unhealthyBody = unhealthy.results as Record<string, unknown>;
    assert.equal(unhealthyBody['ok'], false);
    assert.equal(String(unhealthyBody['message']).includes('500'), true);
    assert.deepEqual(unhealthyBody['capabilities'], ['batch-read', 'batch-write']);

    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/pull', {}, { id: 'nope' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND',
    );
    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/push', {}, { id: 'nope' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND',
    );
    await assert.rejects(
      () => host.call('GET /gcp/connectors/:id/health', undefined, { id: 'nope' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND',
    );

    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/pull', null, { id: 'lake' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/pull', { cursor: 5 }, { id: 'lake' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/pull', { cursor: '' }, { id: 'lake' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/push', null, { id: 'lake' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/push', [], { id: 'lake' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/push', {}, { id: 'lake' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () =>
        host.call(
          'POST /gcp/connectors/:id/pull',
          { query: { name: 'boom' } },
          { id: 'lake' },
        ),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_CONNECTOR_FAILED' &&
        error.status === 502,
    );

    const slowGateway = createGcpGateway({
      endpoint: fake.endpoint,
      requestTimeoutMs: 20,
      tokenSource: null,
    });
    const slowHost = capture(slowGateway);
    await slowHost.call('POST /admin/gcp/connectors', { id: 'slow-lake', kind: 'gcs', location: 'gs://acme-lake' });
    await assert.rejects(
      () => slowHost.call('POST /gcp/connectors/:id/pull', { query: { name: 'slow' } }, { id: 'slow-lake' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_FAILED',
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
  } finally {
    await fake.close();
  }
});

test('gateway extension hooks override drivers, wrap tokens and report refusals', async () => {
  const fake = await startFakeGcp();
  try {
    const seenBases: Array<GcpTokenSource | null> = [];
    const writeOnly: GcpConnectorDriver = {
      kind: 'pubsub',
      async push(items) {
        return { applied: (items as unknown[]).length, degraded: false };
      },
      async health() {
        return { ok: true, message: null };
      },
    };
    const throwing: GcpConnectorDriver = {
      kind: 'bigquery',
      async pull() {
        throw new Error('plain boom');
      },
      async push() {
        throw new NovaError('E_GCP_BAD_QUERY', 'driver refused');
      },
      async health() {
        throw 'string failure';
      },
    };
    const pullOnly: GcpConnectorDriver = {
      kind: 'gcs',
      async pull() {
        return { rows: [], nextCursor: null, degraded: false };
      },
      async health() {
        return { ok: false, message: 'degraded' };
      },
    };
    const baseToken: GcpTokenSource = {
      async getAccessToken(): Promise<string> {
        return 'base';
      },
    };
    const gateway = createGcpGateway({
      endpoint: fake.endpoint,
      tokenSource: baseToken,
      extension: defineGcpExtension({
        credentials: (base) => {
          seenBases.push(base);
          return {
            async getAccessToken(): Promise<string> {
              return `wrapped:${base === null ? 'none' : await base.getAccessToken()}`;
            },
          };
        },
        overrides: { pubsub: writeOnly, bigquery: throwing },
      }),
    });
    const host = capture(gateway);
    await host.call('POST /admin/gcp/connectors', { id: 'lake', kind: 'gcs', location: 'gs://acme-lake' });
    await host.call('POST /admin/gcp/connectors', { id: 'events', kind: 'pubsub', location: 'pubsub://acme-analytics/orders-events' });
    await host.call('POST /admin/gcp/connectors', { id: 'bq', kind: 'bigquery', location: 'bigquery://acme-analytics/analytics/orders' });
    assert.equal(seenBases.length, 1);
    assert.equal(seenBases[0], baseToken);

    const health = await host.call('GET /gcp/connectors/:id/health', undefined, { id: 'lake' });
    assert.deepEqual(health.results, {
      ok: true,
      capabilities: ['batch-read', 'batch-write'],
      message: null,
    });
    assert.equal(fake.requests.length, 1);
    assert.equal(fake.requests[0]!.headers['authorization'], 'Bearer wrapped:base');

    const pushed = await host.call('POST /gcp/connectors/:id/push', { items: [{ data: 'x' }] }, { id: 'events' });
    assert.deepEqual(pushed.results, { applied: 1, degraded: false });
    assert.equal(fake.requests.length, 1);

    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/pull', {}, { id: 'events' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_CAPABILITY_UNSUPPORTED' &&
        error.status === 403,
    );
    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/pull', {}, { id: 'bq' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_CONNECTOR_FAILED' &&
        (error.detail ?? '').includes('plain boom'),
    );
    await assert.rejects(
      () => host.call('POST /gcp/connectors/:id/push', { items: [{ id: 1 }] }, { id: 'bq' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    const broken = await host.call('GET /gcp/connectors/:id/health', undefined, { id: 'bq' });
    const brokenBody = broken.results as Record<string, unknown>;
    assert.equal(brokenBody['ok'], false);
    assert.equal(brokenBody['message'], 'string failure');
    assert.deepEqual(brokenBody['capabilities'], ['batch-read', 'batch-write']);

    const anonymous = createGcpGateway({
      extension: defineGcpExtension({
        credentials: (base) => {
          seenBases.push(base);
          return {
            async getAccessToken(): Promise<string> {
              return `anonymous:${base === null ? 'none' : 'present'}`;
            },
          };
        },
        overrides: { gcs: pullOnly },
      }),
    });
    const anonymousHost = capture(anonymous);
    await anonymousHost.call('POST /admin/gcp/connectors', { id: 'lake', kind: 'gcs', location: 'gs://acme-lake' });
    const degraded = await anonymousHost.call('GET /gcp/connectors/:id/health', undefined, { id: 'lake' });
    assert.deepEqual(degraded.results, {
      ok: false,
      capabilities: ['batch-read', 'batch-write'],
      message: 'degraded',
    });
    await assert.rejects(
      () => anonymousHost.call('POST /gcp/connectors/:id/push', { items: [{ name: 'a', content: 'b' }] }, { id: 'lake' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_CAPABILITY_UNSUPPORTED',
    );
    const pulled = await anonymousHost.call('POST /gcp/connectors/:id/pull', {}, { id: 'lake' });
    assert.deepEqual(pulled.results, { rows: [], nextCursor: null, degraded: false });
    assert.equal(seenBases.length, 2);
    assert.equal(seenBases[0], baseToken);
    assert.equal(seenBases[1], null);
  } finally {
    await fake.close();
  }
});

test('gateway exposes connector audit pages, jsonl export and verification', async () => {
  const gateway = createGcpGateway();
  const host = capture(gateway);
  await host.call('POST /admin/gcp/connectors', {
    id: 'lake',
    kind: 'gcs',
    location: 'gs://acme-lake',
  });
  await host.call(
    'PUT /admin/gcp/connectors/:id',
    { kind: 'gcs', location: 'gs://acme-lake/next/', priority: 150 },
    { id: 'lake' },
  );
  await host.call('POST /admin/gcp/connectors', {
    id: 'events',
    kind: 'pubsub',
    location: 'pubsub://acme-analytics/orders-events',
  });
  await host.call('DELETE /admin/gcp/connectors/:id', undefined, { id: 'events' });

  const listed = await host.call(
    'GET /admin/gcp/connectors/audit',
    undefined,
    {},
    'http://localhost/admin/gcp/connectors/audit?limit=2',
  );
  const audit = (listed.results as { audit: Record<string, unknown> }).audit;
  assert.equal(audit['matched'], 4);
  assert.equal((audit['entries'] as unknown[]).length, 2);
  assert.equal(audit['nextAfter'], 2);
  const auditHead = audit['head'] as { seq: number; hash: string };
  assert.equal(auditHead.seq, 4);
  assert.match(auditHead.hash, /^[0-9a-f]{64}$/);
  assert.equal(audit['intact'], true);

  const filtered = await host.call(
    'GET /admin/gcp/connectors/audit',
    undefined,
    {},
    'http://localhost/admin/gcp/connectors/audit?action=remove&connectorId=events&after=2',
  );
  const filteredAudit = (filtered.results as { audit: { entries: Array<Record<string, unknown>> } }).audit;
  assert.equal(filteredAudit.entries.length, 1);
  assert.equal(filteredAudit.entries[0]!['action'], 'remove');
  assert.equal(filteredAudit.entries[0]!['connectorId'], 'events');

  const jsonl = await host.call(
    'GET /admin/gcp/connectors/audit',
    undefined,
    {},
    'http://localhost/admin/gcp/connectors/audit?format=jsonl&limit=1',
  );
  assert.equal(jsonl.status, 200);
  assert.equal(jsonl.results, null);
  assert.equal(jsonl.raw?.contentType, 'application/x-ndjson; charset=utf-8');
  assert.equal(
    jsonl.raw?.headers?.['content-disposition'],
    'attachment; filename="gcp-connector-audit.jsonl"',
  );
  assert.equal(jsonl.raw?.headers?.['x-nova-applied'], '31');
  assert.equal(jsonl.raw?.body.trimEnd().split('\n').length, 1);
  assert.equal((JSON.parse(jsonl.raw!.body.trim()) as { seq: number }).seq, 1);

  const verified = await host.call(
    'GET /admin/gcp/connectors/audit/verify',
    undefined,
    {},
    'http://localhost/admin/gcp/connectors/audit/verify',
  );
  const verification = (verified.results as { verification: Record<string, unknown> }).verification;
  assert.equal(verification['valid'], true);
  assert.equal(verification['checked'], 4);
  assert.equal((verification['head'] as { seq: number }).seq, 4);

  const badUrls = [
    'http://localhost/admin/gcp/connectors/audit?unknown=1',
    'http://localhost/admin/gcp/connectors/audit?action=drop',
    'http://localhost/admin/gcp/connectors/audit?connectorId=',
    `http://localhost/admin/gcp/connectors/audit?connectorId=${'x'.repeat(65)}`,
    'http://localhost/admin/gcp/connectors/audit?after=-1',
    'http://localhost/admin/gcp/connectors/audit?after=12345678901',
    'http://localhost/admin/gcp/connectors/audit?limit=abc',
    'http://localhost/admin/gcp/connectors/audit?limit=0',
    'http://localhost/admin/gcp/connectors/audit?limit=201',
    'http://localhost/admin/gcp/connectors/audit?format=xml',
    'http://localhost/admin/gcp/connectors/audit/verify?limit=1',
  ];
  for (const url of badUrls) {
    const key = url.includes('/verify')
      ? 'GET /admin/gcp/connectors/audit/verify'
      : 'GET /admin/gcp/connectors/audit';
    await assert.rejects(
      () => host.call(key, undefined, {}, url),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_BAD_CONNECTORS' &&
        error.status === 422,
      url,
    );
  }
});

test('gateway persists credential descriptors and probes connector health', async () => {
  const saved: unknown[] = [];
  const gateway = createGcpGateway({
    credentialPersistence: {
      load: () => ({ provider: 'environment', expireAfterMs: 60000 }),
      save: (config) => saved.push(config),
    },
  });
  const host = capture(gateway);
  const initial = await host.call('GET /admin/gcp/credentials', undefined);
  assert.equal((initial.results as Record<string, unknown>)['provider'], 'environment');
  assert.equal((initial.results as Record<string, unknown>)['source'], 'configured');
  const updated = await host.call('POST /admin/gcp/credentials', {
    provider: 'metadata',
    expireAfterMs: 30000,
  });
  assert.equal((updated.results as Record<string, unknown>)['provider'], 'metadata');
  assert.deepEqual(saved, [{ provider: 'metadata', expireAfterMs: 30000 }]);

  const tampered = createGcpGateway({
    credentialPersistence: {
      load: () => ({ provider: 'metadata', privateKey: 'leak' }),
      save: () => {},
    },
  });
  const tamperedHost = capture(tampered);
  const restored = await tamperedHost.call('GET /admin/gcp/credentials', undefined);
  assert.deepEqual(restored.results, {
    chain: ['environment', 'service-account', 'metadata'],
    provider: 'default',
    source: 'default-chain',
    expireAfterMs: 900000,
    secretsInConfig: false,
  });

  const fake = await startFakeGcp();
  try {
    const live = createGcpGateway({ endpoint: fake.endpoint, tokenSource: null });
    live.registry.register({ id: 'lake', kind: 'gcs', location: 'gs://acme-lake' });
    live.registry.register({ id: 'fail', kind: 'gcs', location: 'gs://fail-lake' });
    const healthy = await live.probeHealth('lake');
    assert.deepEqual(healthy, {
      ok: true,
      capabilities: ['batch-read', 'batch-write'],
      message: null,
    });
    const unhealthy = await live.probeHealth('fail');
    assert.equal(unhealthy.ok, false);
    assert.deepEqual(unhealthy.capabilities, ['batch-read', 'batch-write']);
    assert.equal(String(unhealthy.message).includes('500'), true);
    await assert.rejects(
      () => live.probeHealth('nope'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND',
    );
  } finally {
    await fake.close();
  }
});
