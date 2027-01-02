import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  DEFAULT_GCP_HEALTH_PROBE_LIMIT,
  GCP_HEALTH_PROBES_SCHEMA,
  MAX_GCP_HEALTH_LATENCY_MS,
  MAX_GCP_HEALTH_MESSAGE_LENGTH,
  MAX_GCP_HEALTH_PROBE_LIMIT,
  MAX_GCP_HEALTH_PROBES,
  NovaError,
  clampGcpHealthMessage,
  createGcpGateway,
  createGcpHealthHistory,
  parseGcpHealthProbeSnapshot,
  type GcpGateway,
  type GcpGatewayHost,
  type GcpHealthHistoryPersistence,
  type GcpHealthProbeSnapshot,
  type GcpHttpContext,
  type GcpHttpReply,
} from '../src/index.ts';

interface Capture {
  call(
    key: string,
    body?: unknown,
    params?: Readonly<Record<string, string>>,
    url?: string,
  ): Promise<GcpHttpReply>;
}

function capture(gateway: GcpGateway, lsn = 17): Capture {
  const routes = new Map<string, (ctx: GcpHttpContext) => GcpHttpReply | Promise<GcpHttpReply>>();
  const host: GcpGatewayHost = {
    lsn: () => lsn,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, handler);
    },
  };
  gateway.register(host);
  return {
    async call(key, body, params = {}, url = 'http://localhost/') {
      return routes.get(key)!({ tenant: 'acme', body, params, url: new URL(url) });
    },
  };
}

function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: 1000,
    connectorId: 'lake',
    connectorKind: 'gcs',
    ok: true,
    latencyMs: 12,
    message: null,
    ...overrides,
  };
}

async function startFakeUpstream(): Promise<{
  endpoint: string;
  close(): Promise<void>;
}> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      if ((req.url ?? '').includes('/storage/v1/b/fail-lake')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":"bucket down"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    },
  };
}

test('health history constants and message clamping keep the public contract', () => {
  assert.equal(GCP_HEALTH_PROBES_SCHEMA, 1);
  assert.equal(MAX_GCP_HEALTH_PROBES, 64);
  assert.equal(DEFAULT_GCP_HEALTH_PROBE_LIMIT, 20);
  assert.equal(MAX_GCP_HEALTH_PROBE_LIMIT, 200);
  assert.equal(MAX_GCP_HEALTH_MESSAGE_LENGTH, 512);
  assert.equal(MAX_GCP_HEALTH_LATENCY_MS, 3600000);
  assert.equal(clampGcpHealthMessage(null), null);
  assert.equal(clampGcpHealthMessage('ok'), 'ok');
  const exact = 'x'.repeat(MAX_GCP_HEALTH_MESSAGE_LENGTH);
  assert.equal(clampGcpHealthMessage(exact), exact);
  const long = 'y'.repeat(MAX_GCP_HEALTH_MESSAGE_LENGTH + 10);
  assert.equal(clampGcpHealthMessage(long), 'y'.repeat(MAX_GCP_HEALTH_MESSAGE_LENGTH));
});

test('parseGcpHealthProbeSnapshot accepts only complete schema 1 records', () => {
  assert.deepEqual(parseGcpHealthProbeSnapshot(null), []);
  assert.deepEqual(parseGcpHealthProbeSnapshot([]), []);
  assert.deepEqual(parseGcpHealthProbeSnapshot('snapshot'), []);
  assert.deepEqual(parseGcpHealthProbeSnapshot({ schema: 2, probes: [record()] }), []);
  assert.deepEqual(parseGcpHealthProbeSnapshot({ schema: 1, probes: 'nope' }), []);
  assert.deepEqual(parseGcpHealthProbeSnapshot({ schema: 1 }), []);

  const valid = parseGcpHealthProbeSnapshot({
    schema: 1,
    probes: [
      record(),
      record({ connectorId: 'events', connectorKind: 'pubsub', ok: false, latencyMs: 0, message: 'down' }),
    ],
  });
  assert.equal(valid.length, 2);
  assert.equal(valid[0]!.connectorKind, 'gcs');
  assert.equal(valid[1]!.message, 'down');
  assert.equal(Object.isFrozen(valid), true);
  assert.equal(Object.isFrozen(valid[0]), true);

  const malformed: unknown[] = [
    null,
    'row',
    [],
    record({ at: '1000' }),
    record({ at: -1 }),
    record({ at: 1.5 }),
    record({ at: Number.MAX_SAFE_INTEGER + 1 }),
    record({ connectorId: 'Bad' }),
    record({ connectorId: '' }),
    record({ connectorId: 'x'.repeat(65) }),
    record({ connectorKind: 'firestore' }),
    record({ ok: 'yes' }),
    record({ latencyMs: -1 }),
    record({ latencyMs: 1.5 }),
    record({ latencyMs: MAX_GCP_HEALTH_LATENCY_MS + 1 }),
    record({ latencyMs: '12' }),
    record({ message: 7 }),
    record({ message: 'z'.repeat(MAX_GCP_HEALTH_MESSAGE_LENGTH + 1) }),
  ];
  for (const entry of malformed) {
    assert.deepEqual(
      parseGcpHealthProbeSnapshot({ schema: 1, probes: [entry] }),
      [],
      JSON.stringify(entry),
    );
  }
  const boundary = parseGcpHealthProbeSnapshot({
    schema: 1,
    probes: [record({ at: 0, latencyMs: MAX_GCP_HEALTH_LATENCY_MS, message: 'm'.repeat(512) })],
  });
  assert.equal(boundary.length, 1);

  const many = Array.from({ length: MAX_GCP_HEALTH_PROBES + 5 }, (_, index) =>
    record({ at: index, connectorId: 'lake' }),
  );
  const capped = parseGcpHealthProbeSnapshot({ schema: 1, probes: many });
  assert.equal(capped.length, MAX_GCP_HEALTH_PROBES);
  assert.equal(capped[0]!.at, 0);
  assert.equal(capped[MAX_GCP_HEALTH_PROBES - 1]!.at, MAX_GCP_HEALTH_PROBES - 1);
});

test('createGcpHealthHistory records, bounds, pages and persists probes', () => {
  const saved: GcpHealthProbeSnapshot[] = [];
  const history = createGcpHealthHistory({
    onChange: (snapshot) => saved.push(snapshot),
  });
  assert.equal(history.size(), 0);
  assert.deepEqual(history.snapshot(), { schema: 1, probes: [] });
  const first = history.record({
    at: 100,
    connectorId: 'lake',
    connectorKind: 'gcs',
    ok: true,
    latencyMs: 4,
    message: null,
  });
  assert.equal(first.at, 100);
  history.record({
    at: 200,
    connectorId: 'events',
    connectorKind: 'pubsub',
    ok: false,
    latencyMs: 9,
    message: 'e'.repeat(600),
  });
  history.record({
    at: 300,
    connectorId: 'lake',
    connectorKind: 'gcs',
    ok: false,
    latencyMs: 0,
    message: 'slow',
  });
  assert.equal(history.size(), 3);
  assert.equal(saved.length, 3);
  assert.equal(saved[2]!.probes.length, 3);
  assert.equal(saved[2]!.schema, 1);
  assert.equal(history.snapshot().probes[1]!.message!.length, MAX_GCP_HEALTH_MESSAGE_LENGTH);

  const page = history.list();
  assert.equal(page.matched, 3);
  assert.deepEqual(page.probes.map((probe) => probe.at), [300, 200, 100]);
  assert.equal(page.probes[1]!.ok, false);

  const filtered = history.list({ connectorId: 'lake' });
  assert.equal(filtered.matched, 2);
  assert.deepEqual(filtered.probes.map((probe) => probe.at), [300, 100]);

  const limited = history.list({ limit: 1 });
  assert.equal(limited.matched, 3);
  assert.deepEqual(limited.probes.map((probe) => probe.at), [300]);

  const missing = history.list({ connectorId: 'nope' });
  assert.equal(missing.matched, 0);
  assert.deepEqual(missing.probes, []);
});

test('createGcpHealthHistory trims to capacity and restores persisted probes', () => {
  const trimmed = createGcpHealthHistory({ capacity: 2 });
  for (const [index, id] of ['a', 'b', 'c'].entries()) {
    trimmed.record({
      at: index,
      connectorId: id,
      connectorKind: 'gcs',
      ok: true,
      latencyMs: 1,
      message: null,
    });
  }
  assert.equal(trimmed.size(), 2);
  assert.deepEqual(trimmed.snapshot().probes.map((probe) => probe.connectorId), ['b', 'c']);

  for (const invalid of [0, -1, 1.5, MAX_GCP_HEALTH_PROBES + 1]) {
    const fallback = createGcpHealthHistory({ capacity: invalid });
    for (let index = 0; index <= MAX_GCP_HEALTH_PROBES; index += 1) {
      fallback.record({
        at: index,
        connectorId: 'lake',
        connectorKind: 'gcs',
        ok: true,
        latencyMs: 0,
        message: null,
      });
    }
    assert.equal(fallback.size(), MAX_GCP_HEALTH_PROBES, String(invalid));
  }

  const stored = {
    schema: 1,
    probes: [
      record({ at: 1 }),
      record({ at: 2 }),
      record({ at: 3 }),
    ],
  };
  const restored = createGcpHealthHistory({ snapshot: stored, capacity: 1 });
  assert.equal(restored.size(), 1);
  assert.deepEqual(restored.snapshot().probes.map((probe) => probe.at), [3]);
  assert.deepEqual(createGcpHealthHistory({ snapshot: { schema: 9 } }).snapshot(), {
    schema: 1,
    probes: [],
  });
});

test('gateway probes record latency, outcomes and restore persisted history', async () => {
  const fake = await startFakeUpstream();
  try {
    const saved: GcpHealthProbeSnapshot[] = [];
    const ticks = [1000, 1005, 2000, 2042, 3000, 3001];
    let tick = 0;
    const persistence: GcpHealthHistoryPersistence = {
      load: () => null,
      save: (snapshot) => saved.push(snapshot),
    };
    const gateway = createGcpGateway({
      endpoint: fake.endpoint,
      tokenSource: null,
      healthHistoryPersistence: persistence,
      now: () => ticks[tick++] ?? 9999,
    });
    const host = capture(gateway);
    await host.call('POST /admin/gcp/connectors', {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake',
    });
    await host.call('POST /admin/gcp/connectors', {
      id: 'fail-lake',
      kind: 'gcs',
      location: 'gs://fail-lake',
    });

    const healthy = await gateway.probeHealth('lake');
    assert.equal(healthy.ok, true);
    const unhealthy = await gateway.probeHealth('fail-lake');
    assert.equal(unhealthy.ok, false);
    assert.equal(typeof unhealthy.message, 'string');
    const routed = await host.call('GET /gcp/connectors/:id/health', undefined, { id: 'lake' });
    assert.equal((routed.results as Record<string, unknown>)['ok'], true);

    const page = gateway.healthHistory.list();
    assert.equal(page.matched, 3);
    assert.deepEqual(
      page.probes.map((probe) => [probe.connectorId, probe.ok, probe.at, probe.latencyMs]),
      [
        ['lake', true, 3001, 1],
        ['fail-lake', false, 2042, 42],
        ['lake', true, 1005, 5],
      ],
    );
    assert.ok(page.probes[1]!.message !== null);
    assert.equal(saved.length, 3);
    assert.equal(saved[2]!.schema, 1);

    await assert.rejects(
      () => gateway.probeHealth('nope'),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_NOT_FOUND' && error.status === 404,
    );
    assert.equal(gateway.healthHistory.size(), 3);

    const restored = createGcpGateway({
      endpoint: fake.endpoint,
      tokenSource: null,
      healthHistoryPersistence: { load: () => saved[2], save: () => undefined },
    });
    assert.deepEqual(
      restored.healthHistory.list().probes.map((probe) => probe.connectorId),
      ['lake', 'fail-lake', 'lake'],
    );
    const tampered = createGcpGateway({
      healthHistoryPersistence: { load: () => ({ schema: 1, probes: [{ nope: true }] }), save: () => undefined },
    });
    assert.equal(tampered.healthHistory.size(), 0);

    const memory = createGcpGateway({ endpoint: fake.endpoint, tokenSource: null });
    memory.registry.register({ id: 'lake', kind: 'gcs', location: 'gs://acme-lake' });
    await memory.probeHealth('lake');
    assert.equal(memory.healthHistory.size(), 1);
  } finally {
    await fake.close();
  }
});

test('health history route answers closed queries and rejects malformed ones', async () => {
  let clock = 500;
  const gateway = createGcpGateway({ now: () => (clock += 1) });
  gateway.registry.register({ id: 'lake', kind: 'gcs', location: 'gs://acme-lake' });
  gateway.registry.register({ id: 'events', kind: 'pubsub', location: 'pubsub://acme-analytics/orders' });
  gateway.healthHistory.record({
    at: 10,
    connectorId: 'lake',
    connectorKind: 'gcs',
    ok: true,
    latencyMs: 3,
    message: null,
  });
  gateway.healthHistory.record({
    at: 20,
    connectorId: 'events',
    connectorKind: 'pubsub',
    ok: false,
    latencyMs: 8,
    message: 'down',
  });
  const host = capture(gateway, 12);

  const all = await host.call('GET /admin/gcp/connectors/health-history');
  assert.equal(all.status, 200);
  assert.equal(all.applied, 12);
  const history = (all.results as { history: { probes: Array<{ connectorId: string }>; matched: number } }).history;
  assert.equal(history.matched, 2);
  assert.deepEqual(history.probes.map((probe) => probe.connectorId), ['events', 'lake']);

  const filtered = await host.call(
    'GET /admin/gcp/connectors/health-history',
    undefined,
    {},
    'http://localhost/admin/gcp/connectors/health-history?connectorId=lake&limit=1',
  );
  const filteredHistory = (
    filtered.results as { history: { probes: Array<{ connectorId: string }>; matched: number } }
  ).history;
  assert.equal(filteredHistory.matched, 1);
  assert.deepEqual(filteredHistory.probes.map((probe) => probe.connectorId), ['lake']);

  const badUrls = [
    '?unknown=1',
    '?connectorId=',
    `?connectorId=${'x'.repeat(65)}`,
    '?connectorId=Bad',
    '?limit=0',
    '?limit=201',
    '?limit=abc',
    '?limit=1.5',
    '?limit=-1',
  ];
  for (const suffix of badUrls) {
    await assert.rejects(
      () =>
        host.call(
          'GET /admin/gcp/connectors/health-history',
          undefined,
          {},
          `http://localhost/admin/gcp/connectors/health-history${suffix}`,
        ),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_BAD_CONNECTORS' &&
        error.status === 422,
      suffix,
    );
  }
});
