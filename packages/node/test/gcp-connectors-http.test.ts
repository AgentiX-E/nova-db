import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GcpConnectorSnapshot, GcpGatewayOptions } from '@agentix-e/novadb-extension-gcp';
import { parseUserConfig } from '../src/config.ts';
import {
  GCP_CONNECTOR_REGISTRY_FILE,
  GcpConnectorRegistryStore,
} from '../src/http/gcp-connector-registry.ts';
import { createNovaServer, type NovaServer, type NovaServerOptions } from '../src/http/server.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

interface FakeGcp {
  base: string;
  requests: Array<{
    method: string;
    url: string;
    authorization: string;
    contentType: string;
    body: string;
  }>;
  close(): Promise<void>;
}

async function startFakeGcp(): Promise<FakeGcp> {
  const requests: FakeGcp['requests'] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured = {
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: String(req.headers['authorization'] ?? ''),
        contentType: String(req.headers['content-type'] ?? ''),
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);
      const reply = (status: number, body: string, contentType = 'application/json'): void => {
        res.writeHead(status, { 'content-type': contentType });
        res.end(body);
      };
      if (captured.url.includes('/storage/v1/b/fail-lake')) {
        reply(500, 'bucket down');
        return;
      }
      if (captured.url.includes('alt=media')) {
        reply(200, 'hello-from-gcs', 'text/plain');
        return;
      }
      if (captured.url.includes('/upload/storage/v1/b/acme-lake/o?')) {
        reply(200, '{}');
        return;
      }
      if (captured.url.includes('/storage/v1/b/acme-lake/o')) {
        reply(200, JSON.stringify({ items: [{ name: 'events/a', size: '3', updated: 'u' }] }));
        return;
      }
      if (captured.url.includes('/storage/v1/b/acme-lake')) {
        reply(200, '{}');
        return;
      }
      if (captured.url.endsWith('/queries')) {
        reply(
          200,
          JSON.stringify({
            jobComplete: true,
            schema: { fields: [{ name: 'n' }] },
            rows: [{ f: [{ v: 2 }] }],
          }),
        );
        return;
      }
      if (captured.url.endsWith('/insertAll')) {
        reply(200, '{}');
        return;
      }
      if (captured.url.endsWith(':publish')) {
        reply(200, JSON.stringify({ messageIds: ['m-1'] }));
        return;
      }
      reply(200, '{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function startServerAt(
  dir: string,
  config: Record<string, unknown> = {},
  options: NovaServerOptions = {},
): Promise<TestServer> {
  const parsed = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...config,
  });
  const server = createNovaServer(parsed, options);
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
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: response.status, json, text };
}

test('gcp connector registry store persists snapshots atomically and tolerates bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-registry-store-'));
  try {
    const memory = new GcpConnectorRegistryStore();
    assert.equal(memory.load(), null);
    memory.save({ schema: 1, connectors: [] });

    const filePath = join(dir, 'nested', 'state', GCP_CONNECTOR_REGISTRY_FILE);
    const store = new GcpConnectorRegistryStore({ filePath });
    assert.equal(store.load(), null);
    const snapshot: GcpConnectorSnapshot = {
      schema: 1,
      connectors: [
        {
          id: 'lake',
          kind: 'gcs',
          location: 'gs://acme-lake',
          credentialsRef: 'gcp://default',
          priority: 100,
        },
      ],
    };
    store.save(snapshot);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    assert.equal(readFileSync(filePath, 'utf8').endsWith('\n'), true);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), snapshot);
    assert.deepEqual(store.load(), snapshot);

    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.equal(new GcpConnectorRegistryStore({ filePath: corruptPath }).load(), null);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new GcpConnectorRegistryStore({
      filePath: join(blocker, GCP_CONNECTOR_REGISTRY_FILE),
    });
    blocked.save(snapshot);
    assert.equal(blocked.load(), null);

    const directoryTarget = join(dir, GCP_CONNECTOR_REGISTRY_FILE);
    mkdirSync(directoryTarget, { recursive: true });
    const directoryStore = new GcpConnectorRegistryStore({ filePath: directoryTarget });
    directoryStore.save(snapshot);
    assert.equal(directoryStore.load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gcp connectors register, resolve and serve data plane over real HTTP', async () => {
  const fake = await startFakeGcp();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-http-'));
  const server = await startServerAt(dir, {}, {
    gcp: {
      endpoint: fake.base,
      tokenSource: {
        async getAccessToken(): Promise<string> {
          return 'node-token';
        },
      },
    },
  });
  try {
    const created = await call(server.base, 'POST', '/admin/gcp/connectors', {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake/events/',
      priority: 120,
    });
    assert.equal(created.status, 200);
    const connector = (created.json?.['results'] as { connector: Record<string, unknown> }).connector;
    assert.equal(connector['id'], 'lake');
    assert.equal(connector['credentialsRef'], 'gcp://default');
    assert.equal(connector['priority'], 120);
    assert.equal(existsSync(join(dir, GCP_CONNECTOR_REGISTRY_FILE)), true);

    await call(server.base, 'POST', '/admin/gcp/connectors', {
      id: 'events',
      kind: 'pubsub',
      location: 'pubsub://acme-analytics/orders-events',
    });
    await call(server.base, 'POST', '/admin/gcp/connectors', {
      id: 'orders',
      kind: 'bigquery',
      location: 'bigquery://acme-analytics/analytics/orders',
    });
    await call(server.base, 'POST', '/admin/gcp/connectors', {
      id: 'fail-lake',
      kind: 'gcs',
      location: 'gs://fail-lake',
    });

    const listed = await call(server.base, 'GET', '/admin/gcp/connectors');
    const connectors = (listed.json?.['results'] as { connectors: Array<{ id: string }> }).connectors;
    assert.deepEqual(
      connectors.map((entry) => entry.id),
      ['orders', 'lake', 'fail-lake', 'events'],
    );

    const resolved = await call(server.base, 'POST', '/admin/gcp/connectors/resolve', { kind: 'gcs' });
    assert.deepEqual(resolved.json?.['results'], {
      selected: 'lake',
      reason: 'priority=120',
      candidates: ['lake', 'fail-lake'],
    });
    const unknownKind = await call(server.base, 'POST', '/admin/gcp/connectors/resolve', { kind: 'trino' });
    assert.equal(unknownKind.status, 404);
    assert.equal(unknownKind.json?.['code'], 'E_CONNECTOR_KIND_UNKNOWN');

    const duplicate = await call(server.base, 'POST', '/admin/gcp/connectors', {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake',
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json?.['code'], 'E_GCP_CONNECTOR_CONFLICT');
    const malformed = await call(server.base, 'POST', '/admin/gcp/connectors', {
      id: 'bad',
      kind: 'gcs',
      location: 'gs://ab',
    });
    assert.equal(malformed.status, 422);
    assert.equal(malformed.json?.['code'], 'E_GCP_BAD_CONNECTORS');

    const pulled = await call(server.base, 'POST', '/gcp/connectors/lake/pull', {
      query: { name: 'events/one.json' },
    });
    assert.equal(pulled.status, 200);
    assert.equal(
      (pulled.json?.['results'] as { rows: Array<{ content: string }> }).rows[0]!.content,
      'hello-from-gcs',
    );
    assert.equal(fake.requests[0]!.authorization, 'Bearer node-token');
    assert.equal(fake.requests[0]!.url, '/storage/v1/b/acme-lake/o/events%2Fone.json?alt=media');

    const listedRows = await call(server.base, 'POST', '/gcp/connectors/lake/pull', {});
    assert.deepEqual(listedRows.json?.['results'], {
      rows: [{ name: 'events/a', size: 3, updated: 'u' }],
      nextCursor: null,
      degraded: false,
    });

    const pushed = await call(server.base, 'POST', '/gcp/connectors/lake/push', {
      items: [{ name: 'notes/one.txt', content: 'hello' }],
    });
    assert.equal(pushed.status, 200);
    assert.deepEqual(pushed.json?.['results'], { applied: 1, degraded: false });
    assert.equal(typeof pushed.json?.['applied'], 'number');

    const bigquery = await call(server.base, 'POST', '/gcp/connectors/orders/pull', {
      query: { sql: 'SELECT 2 AS n' },
    });
    assert.deepEqual(bigquery.json?.['results'], {
      rows: [{ n: 2 }],
      nextCursor: null,
      degraded: false,
    });
    const inserted = await call(server.base, 'POST', '/gcp/connectors/orders/push', {
      items: [{ id: 1 }],
    });
    assert.deepEqual(inserted.json?.['results'], { applied: 1, degraded: false });

    const published = await call(server.base, 'POST', '/gcp/connectors/events/push', {
      items: [{ data: 'one' }],
    });
    assert.deepEqual(published.json?.['results'], { applied: 1, degraded: false });
    const publishRequest = fake.requests.at(-1)!;
    assert.equal(publishRequest.authorization, 'Bearer node-token');
    assert.equal(publishRequest.url, '/v1/projects/acme-analytics/topics/orders-events:publish');

    const healthy = await call(server.base, 'GET', '/gcp/connectors/lake/health');
    assert.deepEqual(healthy.json?.['results'], {
      ok: true,
      capabilities: ['batch-read', 'batch-write'],
      message: null,
    });
    const unhealthy = await call(server.base, 'GET', '/gcp/connectors/fail-lake/health');
    const unhealthyResults = unhealthy.json?.['results'] as Record<string, unknown>;
    assert.equal(unhealthyResults['ok'], false);
    assert.equal(String(unhealthyResults['message']).includes('500'), true);

    const missing = await call(server.base, 'POST', '/gcp/connectors/nope/pull', {});
    assert.equal(missing.status, 404);
    assert.equal(missing.json?.['code'], 'E_GCP_CONNECTOR_NOT_FOUND');
    const upstreamFailure = await call(server.base, 'POST', '/gcp/connectors/fail-lake/push', {
      items: [{ name: 'x', content: 'y' }],
    });
    assert.equal(upstreamFailure.status, 502);
    assert.equal(upstreamFailure.json?.['code'], 'E_GCP_CONNECTOR_FAILED');
    assert.equal(upstreamFailure.json?.['retryable'], true);

    const updated = await call(server.base, 'PUT', '/admin/gcp/connectors/lake', {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake/events/',
      priority: 250,
    });
    assert.equal(updated.status, 200);
    const updatedConnector = (updated.json?.['results'] as { connector: { priority: number; location: string } }).connector;
    assert.equal(updatedConnector.priority, 250);
    assert.equal(updatedConnector.location, 'gs://acme-lake/events/');
    const removed = await call(server.base, 'DELETE', '/admin/gcp/connectors/fail-lake');
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.json?.['results'], { id: 'fail-lake', removed: true });
    const missingDelete = await call(server.base, 'DELETE', '/admin/gcp/connectors/fail-lake');
    assert.equal(missingDelete.status, 404);
    assert.equal(missingDelete.json?.['code'], 'E_GCP_CONNECTOR_NOT_FOUND');
    const listedAfter = await call(server.base, 'GET', '/admin/gcp/connectors');
    const afterRemoval = (listedAfter.json?.['results'] as { connectors: Array<{ id: string }> }).connectors;
    assert.deepEqual(afterRemoval.map((entry) => entry.id), ['orders', 'lake', 'events']);
  } finally {
    await fake.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gcp connectors persist across restarts and tolerate corrupt files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-restart-'));
  const fake = await startFakeGcp();
  try {
    const first = await startServerAt(dir, {}, {
      gcp: {
        endpoint: fake.base,
        tokenSource: null,
      },
    });
    const registered = await call(first.base, 'POST', '/admin/gcp/connectors', {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake',
    });
    assert.equal(registered.status, 200);
    const stored = JSON.parse(
      readFileSync(join(dir, GCP_CONNECTOR_REGISTRY_FILE), 'utf8'),
    ) as GcpConnectorSnapshot;
    assert.equal(stored.schema, 1);
    assert.deepEqual(stored.connectors.map((entry) => entry.id), ['lake']);
    await first.close();

    const second = await startServerAt(dir, {}, { gcp: { endpoint: fake.base, tokenSource: null } });
    const listed = await call(second.base, 'GET', '/admin/gcp/connectors');
    const connectors = (listed.json?.['results'] as { connectors: Array<{ id: string }> }).connectors;
    assert.deepEqual(connectors.map((entry) => entry.id), ['lake']);
    const health = await call(second.base, 'GET', '/gcp/connectors/lake/health');
    assert.equal((health.json?.['results'] as Record<string, unknown>)['ok'], true);
    assert.equal(fake.requests.at(-1)!.authorization, '');
    await second.close();

    writeFileSync(join(dir, GCP_CONNECTOR_REGISTRY_FILE), '{broken', 'utf8');
    const third = await startServerAt(dir, {}, { gcp: { endpoint: fake.base } });
    const empty = await call(third.base, 'GET', '/admin/gcp/connectors');
    assert.deepEqual((empty.json?.['results'] as { connectors: unknown[] }).connectors, []);
    await third.close();
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gcp extension honours injected persistence and stays absent when disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-disabled-'));
  const saved: GcpConnectorSnapshot[] = [];
  const persistenceOptions: GcpGatewayOptions = {
    connectorPersistence: {
      load: () => ({
        schema: 1,
        connectors: [
          {
            id: 'restored-lake',
            kind: 'gcs',
            location: 'gs://acme-lake',
            credentialsRef: 'gcp://default',
            priority: 100,
          },
        ],
      }),
      save: (snapshot) => saved.push(snapshot),
    },
  };
  const enabled = await startServerAt(dir, {}, { gcp: persistenceOptions });
  try {
    const restored = await call(enabled.base, 'GET', '/admin/gcp/connectors');
    const connectors = (restored.json?.['results'] as { connectors: Array<{ id: string }> }).connectors;
    assert.deepEqual(connectors.map((entry) => entry.id), ['restored-lake']);
    const created = await call(enabled.base, 'POST', '/admin/gcp/connectors', {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake',
    });
    assert.equal(created.status, 200);
    assert.equal(saved.length, 1);
    assert.equal(existsSync(join(dir, GCP_CONNECTOR_REGISTRY_FILE)), false);
  } finally {
    await enabled.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const disabledDir = mkdtempSync(join(tmpdir(), 'novadb-gcp-off-'));
  const disabled = await startServerAt(disabledDir, { extensions: { gcp: false } });
  try {
    const missing = await call(disabled.base, 'GET', '/admin/gcp/connectors');
    assert.equal(missing.status, 404);
    const capabilities = await call(disabled.base, 'GET', '/capabilities');
    const caps = (capabilities.json?.['results'] as { capabilities: string[] }).capabilities;
    assert.equal(caps.includes('gcp'), false);
  } finally {
    await disabled.close();
    rmSync(disabledDir, { recursive: true, force: true });
  }
});
