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
import {
  createGcpConnectorRegistry,
  type GcpConnectorSnapshot,
  type GcpGatewayOptions,
} from '@agentix-e/novadb-extension-gcp';
import { parseUserConfig } from '../src/config.ts';
import {
  GCP_CONNECTOR_AUDIT_ANCHOR_FILE,
  GCP_CONNECTOR_AUDIT_ARCHIVE_FILE,
  GCP_CONNECTOR_REGISTRY_FILE,
  GCP_CREDENTIALS_FILE,
  GCP_HEALTH_PROBES_FILE,
  GcpConnectorRegistryStore,
  GcpCredentialsStore,
  GcpHealthHistoryStore,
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

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  const results = result.json['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results));
  return results as Record<string, unknown>;
}

test('gcp connector registry store persists snapshots atomically and tolerates bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-registry-store-'));
  try {
    const memory = new GcpConnectorRegistryStore();
    assert.equal(memory.load(), null);
    memory.save({ schema: 2, connectors: [], audit: { anchor: null, entries: [], intact: true } });

    const filePath = join(dir, 'nested', 'state', GCP_CONNECTOR_REGISTRY_FILE);
    const store = new GcpConnectorRegistryStore({ filePath });
    assert.equal(store.load(), null);
    const snapshot: GcpConnectorSnapshot = {
      schema: 2,
      connectors: [
        {
          id: 'lake',
          kind: 'gcs',
          location: 'gs://acme-lake',
          credentialsRef: 'gcp://default',
          priority: 100,
        },
      ],
      audit: { anchor: null, entries: [], intact: true },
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

    const history = await call(server.base, 'GET', '/admin/gcp/connectors/health-history');
    assert.equal(history.status, 200, history.text);
    const historyPage = (history.json?.['results'] as {
      history: { probes: Array<Record<string, unknown>>; matched: number };
    }).history;
    assert.equal(historyPage.matched, 2);
    assert.deepEqual(
      historyPage.probes.map((probe) => [probe['connectorId'], probe['connectorKind'], probe['ok']]),
      [
        ['fail-lake', 'gcs', false],
        ['lake', 'gcs', true],
      ],
    );
    assert.equal(typeof historyPage.probes[0]!['at'], 'number');
    assert.equal(typeof historyPage.probes[0]!['latencyMs'], 'number');
    assert.equal(String(historyPage.probes[0]!['message']).includes('500'), true);
    assert.equal(historyPage.probes[1]!['message'], null);
    const filteredHistory = await call(
      server.base,
      'GET',
      '/admin/gcp/connectors/health-history?connectorId=lake&limit=1',
    );
    const filteredPage = (filteredHistory.json?.['results'] as {
      history: { probes: Array<Record<string, unknown>>; matched: number };
    }).history;
    assert.equal(filteredPage.matched, 1);
    assert.deepEqual(
      filteredPage.probes.map((probe) => probe['connectorId']),
      ['lake'],
    );
    for (const suffix of [
      '?unknown=1',
      '?connectorId=',
      '?connectorId=Bad',
      '?limit=0',
      '?limit=201',
      '?limit=abc',
    ]) {
      const bad = await call(server.base, 'GET', `/admin/gcp/connectors/health-history${suffix}`);
      assert.equal(bad.status, 422, suffix);
      assert.equal(bad.json?.['code'], 'E_GCP_BAD_CONNECTORS', suffix);
    }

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
    assert.equal(stored.schema, 2);
    assert.deepEqual(stored.connectors.map((entry) => entry.id), ['lake']);
    await first.close();

    const second = await startServerAt(dir, {}, { gcp: { endpoint: fake.base, tokenSource: null } });
    const listed = await call(second.base, 'GET', '/admin/gcp/connectors');
    const connectors = (listed.json?.['results'] as { connectors: Array<{ id: string }> }).connectors;
    assert.deepEqual(connectors.map((entry) => entry.id), ['lake']);
    const health = await call(second.base, 'GET', '/gcp/connectors/lake/health');
    assert.equal((health.json?.['results'] as Record<string, unknown>)['ok'], true);
    assert.equal(fake.requests.at(-1)!.authorization, '');
    const storedHistory = JSON.parse(
      readFileSync(join(dir, GCP_HEALTH_PROBES_FILE), 'utf8'),
    ) as { schema: number; probes: Array<{ connectorId: string; ok: boolean }> };
    assert.equal(storedHistory.schema, 1);
    assert.deepEqual(storedHistory.probes.map((probe) => probe.connectorId), ['lake']);
    assert.equal(storedHistory.probes[0]!.ok, true);
    await second.close();

    writeFileSync(join(dir, GCP_CONNECTOR_REGISTRY_FILE), '{broken', 'utf8');
    const third = await startServerAt(dir, {}, { gcp: { endpoint: fake.base } });
    const empty = await call(third.base, 'GET', '/admin/gcp/connectors');
    assert.deepEqual((empty.json?.['results'] as { connectors: unknown[] }).connectors, []);
    const persistedHistory = await call(third.base, 'GET', '/admin/gcp/connectors/health-history');
    const persistedPage = (persistedHistory.json?.['results'] as {
      history: { probes: Array<{ connectorId: string }>; matched: number };
    }).history;
    assert.equal(persistedPage.matched, 1);
    assert.deepEqual(
      persistedPage.probes.map((probe) => probe.connectorId),
      ['lake'],
    );
    await third.close();
    writeFileSync(join(dir, GCP_HEALTH_PROBES_FILE), '{"schema":2,"probes":[]}', 'utf8');
    const fourth = await startServerAt(dir, {}, { gcp: { endpoint: fake.base } });
    try {
      const ignored = await call(fourth.base, 'GET', '/admin/gcp/connectors/health-history');
      assert.equal(
        ((ignored.json?.['results'] as { history: { matched: number } }).history).matched,
        0,
      );
    } finally {
      await fourth.close();
    }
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


test('gcp connector registry store appends the immutable audit archive and anchor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-store-archive-'));
  try {
    const filePath = join(dir, 'state', GCP_CONNECTOR_REGISTRY_FILE);
    const store = new GcpConnectorRegistryStore({ filePath });
    const registry = createGcpConnectorRegistry({ now: () => 1000 });
    registry.register({ id: 'lake', kind: 'gcs', location: 'gs://acme-lake' });
    const first = registry.snapshot();
    assert.equal(first.audit.entries.length, 1);
    store.save(first);
    const archivePath = join(dir, 'state', GCP_CONNECTOR_AUDIT_ARCHIVE_FILE);
    const anchorPath = join(dir, 'state', GCP_CONNECTOR_AUDIT_ANCHOR_FILE);
    assert.equal(statSync(archivePath).mode & 0o777, 0o600);
    assert.equal(statSync(anchorPath).mode & 0o777, 0o600);
    const firstLines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(firstLines.length, 1);
    assert.deepEqual(JSON.parse(firstLines[0]!), first.audit.entries[0]);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 1,
      hash: first.audit.entries[0]!.hash,
    });

    registry.update('lake', { id: 'lake', kind: 'gcs', location: 'gs://acme-lake/next/' });
    const second = registry.snapshot();
    store.save(second);
    const secondLines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    assert.equal(secondLines.length, 2);
    assert.deepEqual(JSON.parse(secondLines[1]!), second.audit.entries[1]);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: 1,
      seq: 2,
      hash: second.audit.entries[1]!.hash,
    });

    const restarted = new GcpConnectorRegistryStore({ filePath });
    restarted.save(second);
    assert.equal(readFileSync(archivePath, 'utf8').trimEnd().split('\n').length, 2);

    const customStore = new GcpConnectorRegistryStore({
      filePath: join(dir, 'other.json'),
      archiveFilePath: join(dir, 'custom', 'audit.jsonl'),
      anchorFilePath: join(dir, 'custom', 'audit.anchor.json'),
    });
    customStore.save(second);
    assert.equal(existsSync(join(dir, 'custom', 'audit.jsonl')), true);
    assert.equal(existsSync(join(dir, 'custom', 'audit.anchor.json')), true);

    const noArchive = new GcpConnectorRegistryStore({
      filePath: join(dir, 'plain.json'),
      archiveFilePath: null,
    });
    noArchive.save(second);
    assert.equal(existsSync(join(dir, GCP_CONNECTOR_AUDIT_ARCHIVE_FILE)), false);
    const noAnchor = new GcpConnectorRegistryStore({
      filePath: join(dir, 'plain-anchor.json'),
      anchorFilePath: null,
    });
    noAnchor.save(second);
    assert.equal(existsSync(join(dir, GCP_CONNECTOR_AUDIT_ANCHOR_FILE)), false);

    const directoryTarget = join(dir, 'target-dir');
    mkdirSync(directoryTarget, { recursive: true });
    const failedSave = new GcpConnectorRegistryStore({
      filePath: directoryTarget,
      archiveFilePath: join(dir, 'failed', 'audit.jsonl'),
      anchorFilePath: join(dir, 'failed', 'audit.anchor.json'),
    });
    failedSave.save(second);
    assert.equal(existsSync(join(dir, 'failed', 'audit.jsonl')), false);

    const memory = new GcpConnectorRegistryStore();
    memory.save(second);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gcp connectors audit route and archive continue across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-http-audit-'));
  let first: TestServer | null = null;
  let second: TestServer | null = null;
  try {
    first = await startServerAt(dir, {}, { gcp: {} });
    const created = await call(first.base, 'POST', '/admin/gcp/connectors', {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake',
    });
    assert.equal(created.status, 200);
    const updated = await call(first.base, 'PUT', '/admin/gcp/connectors/lake', {
      kind: 'gcs',
      location: 'gs://acme-lake/next/',
    });
    assert.equal(updated.status, 200);
    const removed = await call(first.base, 'POST', '/admin/gcp/connectors', {
      id: 'events',
      kind: 'pubsub',
      location: 'pubsub://acme-analytics/orders-events',
    });
    assert.equal(removed.status, 200);
    assert.equal((await call(first.base, 'DELETE', '/admin/gcp/connectors/events')).status, 200);

    const listed = await call(first.base, 'GET', '/admin/gcp/connectors/audit?action=update');
    const audit = resultsOf(listed)['audit'] as {
      entries: Array<Record<string, unknown>>;
      matched: number;
    };
    assert.equal(audit.matched, 1);
    assert.equal(audit.entries[0]!['action'], 'update');
    assert.equal(audit.entries[0]!['connectorId'], 'lake');

    const jsonl = await call(first.base, 'GET', '/admin/gcp/connectors/audit?format=jsonl');
    assert.equal(jsonl.status, 200);
    assert.equal(jsonl.json, null);
    assert.equal(jsonl.text.trimEnd().split('\n').length, 4);
    const verified = await call(first.base, 'GET', '/admin/gcp/connectors/audit/verify');
    const verification = resultsOf(verified)['verification'] as { valid: boolean; checked: number };
    assert.equal(verification.valid, true);
    assert.equal(verification.checked, 4);
    await first.close();
    first = null;

    second = await startServerAt(dir, {}, { gcp: {} });
    const restored = await call(second.base, 'GET', '/admin/gcp/connectors/audit');
    const restoredAudit = resultsOf(restored)['audit'] as { matched: number; head: { seq: number } };
    assert.equal(restoredAudit.matched, 4);
    assert.equal(restoredAudit.head.seq, 4);
    const recreated = await call(second.base, 'POST', '/admin/gcp/connectors', {
      id: 'events',
      kind: 'pubsub',
      location: 'pubsub://acme-analytics/orders-events',
    });
    assert.equal(recreated.status, 200);
    const continued = await call(second.base, 'GET', '/admin/gcp/connectors/audit');
    const continuedAudit = resultsOf(continued)['audit'] as {
      matched: number;
      head: { seq: number; hash: string };
    };
    assert.equal(continuedAudit.matched, 5);
    assert.equal(continuedAudit.head.seq, 5);
    const archiveLines = readFileSync(
      join(dir, GCP_CONNECTOR_AUDIT_ARCHIVE_FILE),
      'utf8',
    ).trimEnd().split('\n');
    assert.equal(archiveLines.length, 5);
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, GCP_CONNECTOR_AUDIT_ANCHOR_FILE), 'utf8')),
      { schema: 1, seq: 5, hash: continuedAudit.head.hash },
    );
    const verifiedAgain = await call(second.base, 'GET', '/admin/gcp/connectors/audit/verify');
    assert.equal((resultsOf(verifiedAgain)['verification'] as { valid: boolean }).valid, true);
    await second.close();
    second = null;
  } finally {
    if (first !== null) await first.close();
    if (second !== null) await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gcp credentials store persists descriptors atomically and tolerates bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-credentials-store-'));
  try {
    const memory = new GcpCredentialsStore();
    assert.equal(memory.load(), null);
    memory.save({ provider: 'environment', expireAfterMs: 60000 });

    const filePath = join(dir, 'state', GCP_CREDENTIALS_FILE);
    const store = new GcpCredentialsStore({ filePath });
    assert.equal(store.load(), null);
    const config = { provider: 'environment' as const, expireAfterMs: 60000 };
    store.save(config);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    assert.equal(readFileSync(filePath, 'utf8').endsWith('\n'), true);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), config);
    assert.deepEqual(store.load(), config);

    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.equal(new GcpCredentialsStore({ filePath: corruptPath }).load(), null);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new GcpCredentialsStore({ filePath: join(blocker, GCP_CREDENTIALS_FILE) });
    blocked.save(config);
    assert.equal(blocked.load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gcp health history store persists probe snapshots atomically and tolerates bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-health-store-'));
  try {
    const memory = new GcpHealthHistoryStore();
    assert.equal(memory.load(), null);
    memory.save({ schema: 1, probes: [] });

    const filePath = join(dir, 'state', GCP_HEALTH_PROBES_FILE);
    const store = new GcpHealthHistoryStore({ filePath });
    assert.equal(store.load(), null);
    const snapshot = {
      schema: 1 as const,
      probes: [
        {
          at: 1000,
          connectorId: 'lake',
          connectorKind: 'gcs' as const,
          ok: true,
          latencyMs: 5,
          message: null,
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
    assert.equal(new GcpHealthHistoryStore({ filePath: corruptPath }).load(), null);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new GcpHealthHistoryStore({ filePath: join(blocker, GCP_HEALTH_PROBES_FILE) });
    blocked.save(snapshot);
    assert.equal(blocked.load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gcp credential descriptors persist across restarts and ignore tampered storage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gcp-credentials-http-'));
  let first: TestServer | null = null;
  let second: TestServer | null = null;
  try {
    first = await startServerAt(dir);
    const defaultDescriptor = await call(first.base, 'GET', '/admin/gcp/credentials');
    assert.deepEqual(defaultDescriptor.json?.['results'], {
      chain: ['environment', 'service-account', 'metadata'],
      provider: 'default',
      source: 'default-chain',
      expireAfterMs: 900000,
      secretsInConfig: false,
    });
    const updated = await call(first.base, 'POST', '/admin/gcp/credentials', {
      provider: 'service-account',
      expireAfterMs: 120000,
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, GCP_CREDENTIALS_FILE), 'utf8')), {
      provider: 'service-account',
      expireAfterMs: 120000,
    });
    await first.close();
    first = null;

    second = await startServerAt(dir);
    const restored = await call(second.base, 'GET', '/admin/gcp/credentials');
    const restoredResults = restored.json?.['results'] as Record<string, unknown>;
    assert.equal(restoredResults['provider'], 'service-account');
    assert.equal(restoredResults['source'], 'configured');
    assert.equal(restoredResults['expireAfterMs'], 120000);
    await second.close();
    second = null;

    writeFileSync(
      join(dir, GCP_CREDENTIALS_FILE),
      JSON.stringify({ provider: 'metadata', privateKey: 'leak' }),
      'utf8',
    );
    const third = await startServerAt(dir);
    try {
      const tampered = await call(third.base, 'GET', '/admin/gcp/credentials');
      assert.equal((tampered.json?.['results'] as Record<string, unknown>)['provider'], 'default');
      assert.equal((tampered.json?.['results'] as Record<string, unknown>)['source'], 'default-chain');
    } finally {
      await third.close();
    }
  } finally {
    if (first !== null) await first.close();
    if (second !== null) await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
