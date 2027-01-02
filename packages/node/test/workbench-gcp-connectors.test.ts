import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGcpConnectorRegistry } from '@agentix-e/novadb-extension-gcp';
import { parseUserConfig } from '../src/config.ts';
import {
  createNovaServer,
  type NovaServer,
  type NovaServerOptions,
} from '../src/http/server.ts';
import {
  GCP_CONNECTOR_REGISTRY_FILE,
  GCP_CREDENTIALS_FILE,
  GCP_HEALTH_PROBES_FILE,
  GcpConnectorRegistryStore,
  GcpCredentialsStore,
  GcpHealthHistoryStore,
} from '../src/http/gcp-connector-registry.ts';
import { observeGcpConnectorPlaneFiles } from '../src/http/workbench-gcp-connectors.ts';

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
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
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

const DEFAULT_CREDENTIALS = {
  chain: ['environment', 'service-account', 'metadata'],
  provider: 'default',
  source: 'default-chain',
  expireAfterMs: 900000,
  secretsInConfig: false,
};

test('workbench gcp projection reads durable files, redacts locations and reports audit chain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-gcp-files-'));
  try {
    const registryFile = join(dir, GCP_CONNECTOR_REGISTRY_FILE);
    const empty = observeGcpConnectorPlaneFiles({ registryFile });
    assert.deepEqual(empty, {
      credentials: DEFAULT_CREDENTIALS,
      bindings: [],
      probes: [],
      connectors: [],
      audit: { entries: 0, head: null, anchor: null, valid: true },
      entries: [],
    });

    const store = new GcpConnectorRegistryStore({ filePath: registryFile });
    const registry = createGcpConnectorRegistry({
      snapshot: store.load(),
      onChange: (snapshot) => store.save(snapshot),
    });
    registry.register({
      id: 'events',
      kind: 'pubsub',
      location: 'pubsub://acme-analytics/orders-events',
      credentialsRef: 'gcp://analytics',
      priority: 100,
    });
    registry.register({
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake',
      credentialsRef: 'gcp://analytics',
      priority: 250,
    });
    registry.register({
      id: 'bq-main',
      kind: 'bigquery',
      location: 'bigquery://acme-analytics/analytics/orders',
      priority: 150,
    });
    registry.update('lake', {
      id: 'lake',
      kind: 'gcs',
      location: 'gs://acme-lake-2',
      credentialsRef: 'gcp://lake',
      priority: 50,
    });
    registry.remove('bq-main');

    const observed = observeGcpConnectorPlaneFiles({ registryFile });
    assert.deepEqual(observed.credentials, DEFAULT_CREDENTIALS);
    assert.deepEqual(observed.bindings, [
      {
        binding: 'named-1',
        kind: 'named',
        connectors: ['events'],
        provider: 'default',
        source: 'default-chain',
      },
      {
        binding: 'named-2',
        kind: 'named',
        connectors: ['lake'],
        provider: 'default',
        source: 'default-chain',
      },
    ]);
    assert.deepEqual(observed.probes, []);
    assert.deepEqual(observed.connectors, [
      {
        id: 'lake',
        kind: 'gcs',
        location: '[redacted]',
        credentialsRef: '[redacted]',
        priority: 50,
        capabilities: ['batch-read', 'batch-write'],
      },
      {
        id: 'events',
        kind: 'pubsub',
        location: '[redacted]',
        credentialsRef: '[redacted]',
        priority: 100,
        capabilities: ['stream', 'batch-read', 'batch-write'],
      },
    ]);
    assert.deepEqual(
      observed.entries.map((entry) => [entry.seq, entry.action, entry.connectorId, entry.connectorKind]),
      [
        [1, 'register', 'events', 'pubsub'],
        [2, 'register', 'lake', 'gcs'],
        [3, 'register', 'bq-main', 'bigquery'],
        [4, 'update', 'lake', 'gcs'],
        [5, 'remove', 'bq-main', 'bigquery'],
      ],
    );
    for (const entry of observed.entries) {
      assert.equal(typeof entry.at, 'number');
      assert.match(entry.digest, /^[0-9a-f]{64}$/);
      assert.match(entry.hash, /^[0-9a-f]{64}$/);
    }
    const last = observed.entries[4]!;
    assert.deepEqual(observed.audit, {
      entries: 5,
      head: { seq: 5, hash: last.hash },
      anchor: null,
      valid: true,
    });

    writeFileSync(registryFile, 'not json\n', 'utf8');
    assert.deepEqual(observeGcpConnectorPlaneFiles({ registryFile }), {
      credentials: DEFAULT_CREDENTIALS,
      bindings: [],
      probes: [],
      connectors: [],
      audit: { entries: 0, head: null, anchor: null, valid: true },
      entries: [],
    });
    writeFileSync(registryFile, '{"schema":99}\n', 'utf8');
    assert.deepEqual(observeGcpConnectorPlaneFiles({ registryFile }), {
      credentials: DEFAULT_CREDENTIALS,
      bindings: [],
      probes: [],
      connectors: [],
      audit: { entries: 0, head: null, anchor: null, valid: true },
      entries: [],
    });
    writeFileSync(
      registryFile,
      `${JSON.stringify({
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
      })}\n`,
      'utf8',
    );
    const legacy = observeGcpConnectorPlaneFiles({ registryFile });
    assert.equal(legacy.connectors.length, 1);
    assert.equal(legacy.connectors[0]!.location, '[redacted]');
    assert.deepEqual(legacy.entries, []);
    assert.deepEqual(legacy.audit, {
      entries: 0,
      head: null,
      anchor: null,
      valid: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench gcp projection reads persisted credential descriptors and refuses tampered files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-gcp-creds-'));
  try {
    const registryFile = join(dir, GCP_CONNECTOR_REGISTRY_FILE);
    const credentialsFile = join(dir, GCP_CREDENTIALS_FILE);
    const store = new GcpCredentialsStore({ filePath: credentialsFile });
    store.save({ provider: 'environment', expireAfterMs: 60000 });
    const configured = observeGcpConnectorPlaneFiles({ registryFile, credentialsFile });
    assert.deepEqual(configured.credentials, {
      chain: ['environment', 'service-account', 'metadata'],
      provider: 'environment',
      source: 'configured',
      expireAfterMs: 60000,
      secretsInConfig: false,
    });

    writeFileSync(credentialsFile, 'not json\n', 'utf8');
    assert.deepEqual(
      observeGcpConnectorPlaneFiles({ registryFile, credentialsFile }).credentials,
      DEFAULT_CREDENTIALS,
    );
    writeFileSync(
      credentialsFile,
      `${JSON.stringify({ provider: 'environment', privateKey: 'leak' })}\n`,
      'utf8',
    );
    assert.deepEqual(
      observeGcpConnectorPlaneFiles({ registryFile, credentialsFile }).credentials,
      DEFAULT_CREDENTIALS,
    );
    writeFileSync(
      credentialsFile,
      `${JSON.stringify({ provider: 'metadata', expireAfterMs: 30000 })}\n`,
      'utf8',
    );
    assert.equal(
      observeGcpConnectorPlaneFiles({ registryFile, credentialsFile }).credentials.provider,
      'metadata',
    );

    const healthHistoryFile = join(dir, GCP_HEALTH_PROBES_FILE);
    const historyStore = new GcpHealthHistoryStore({ filePath: healthHistoryFile });
    historyStore.save({
      schema: 1,
      probes: [
        {
          at: 500,
          connectorId: 'lake',
          connectorKind: 'gcs',
          ok: true,
          latencyMs: 7,
          message: null,
        },
      ],
    });
    const withProbes = observeGcpConnectorPlaneFiles({
      registryFile,
      credentialsFile,
      healthHistoryFile,
    });
    assert.deepEqual(withProbes.probes, [
      {
        at: 500,
        connectorId: 'lake',
        connectorKind: 'gcs',
        ok: true,
        latencyMs: 7,
        message: null,
      },
    ]);
    writeFileSync(healthHistoryFile, 'not json\n', 'utf8');
    assert.deepEqual(
      observeGcpConnectorPlaneFiles({ registryFile, credentialsFile, healthHistoryFile }).probes,
      [],
    );
    writeFileSync(healthHistoryFile, `${JSON.stringify({ schema: 1, probes: [{ bad: true }] })}\n`, 'utf8');
    assert.deepEqual(
      observeGcpConnectorPlaneFiles({ registryFile, credentialsFile, healthHistoryFile }).probes,
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench gcp health route probes live connector drivers over real HTTP', async () => {
  const requests: string[] = [];
  const fake = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    requests.push(url);
    if (url.includes('/storage/v1/b/fail-lake')) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('bucket down');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-gcp-health-'));
  const running = await startServer(
    dir,
    { gcp: { endpoint: `http://127.0.0.1:${address.port}`, tokenSource: null } },
  );
  try {
    for (const body of [
      { id: 'lake', kind: 'gcs', location: 'gs://acme-lake' },
      { id: 'fail', kind: 'gcs', location: 'gs://fail-lake' },
    ]) {
      const created = await call(running.base, 'POST', '/admin/gcp/connectors', body);
      assert.equal(created.status, 200, created.text);
    }

    const healthy = await call(running.base, 'GET', '/workbench/gcp/connectors/lake/health');
    assert.equal(healthy.status, 200, healthy.text);
    assert.deepEqual(resultsOf(healthy), {
      id: 'lake',
      ok: true,
      capabilities: ['batch-read', 'batch-write'],
      message: null,
    });
    const unhealthy = await call(running.base, 'GET', '/workbench/gcp/connectors/fail/health');
    assert.equal(unhealthy.status, 200, unhealthy.text);
    const unhealthyResults = resultsOf(unhealthy);
    assert.equal(unhealthyResults['ok'], false);
    assert.deepEqual(unhealthyResults['capabilities'], ['batch-read', 'batch-write']);
    assert.equal(String(unhealthyResults['message']).includes('500'), true);
    assert.equal(requests[0], '/storage/v1/b/acme-lake');
    assert.equal(requests[1], '/storage/v1/b/fail-lake');

    const history = resultsOf(
      await call(running.base, 'GET', '/workbench/gcp/connector-health-history'),
    );
    assert.equal(history['available'], true);
    assert.equal(history['matched'], 2);
    const probes = history['probes'] as Array<Record<string, unknown>>;
    assert.deepEqual(
      probes.map((probe) => [probe['connectorId'], probe['connectorKind'], probe['ok']]),
      [
        ['fail', 'gcs', false],
        ['lake', 'gcs', true],
      ],
    );
    assert.equal(typeof probes[0]!['at'], 'number');
    assert.equal(typeof probes[0]!['latencyMs'], 'number');
    assert.equal(String(probes[0]!['message']).includes('500'), true);
    assert.equal(probes[1]!['message'], null);
    const filteredHistory = resultsOf(
      await call(running.base, 'GET', '/workbench/gcp/connector-health-history?connectorId=lake'),
    );
    assert.equal(filteredHistory['matched'], 1);
    assert.deepEqual(
      (filteredHistory['probes'] as Array<Record<string, unknown>>).map((probe) => probe['connectorId']),
      ['lake'],
    );
    const storedProbes = JSON.parse(readFileSync(join(dir, GCP_HEALTH_PROBES_FILE), 'utf8')) as {
      schema: number;
      probes: unknown[];
    };
    assert.equal(storedProbes.schema, 1);
    assert.equal(storedProbes.probes.length, 2);
    const badHistoryQuery = await call(
      running.base,
      'GET',
      '/workbench/gcp/connector-health-history?extra=1',
    );
    assert.equal(badHistoryQuery.status, 400, badHistoryQuery.text);
    assert.equal(badHistoryQuery.body['code'], 'E_VALIDATION_FAILED');
    const badHistoryLimit = await call(
      running.base,
      'GET',
      '/workbench/gcp/connector-health-history?limit=0',
    );
    assert.equal(badHistoryLimit.status, 422, badHistoryLimit.text);
    assert.equal(badHistoryLimit.body['code'], 'E_VIEW_BAD_INPUT');

    const missing = await call(running.base, 'GET', '/workbench/gcp/connectors/nope/health');
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.body['code'], 'E_GCP_CONNECTOR_NOT_FOUND');
    const badId = await call(running.base, 'GET', '/workbench/gcp/connectors/Bad_Id/health');
    assert.equal(badId.status, 422, badId.text);
    assert.equal(badId.body['code'], 'E_VIEW_BAD_INPUT');
    const badQuery = await call(
      running.base,
      'GET',
      '/workbench/gcp/connectors/lake/health?verbose=1',
    );
    assert.equal(badQuery.status, 400, badQuery.text);
    assert.equal(badQuery.body['code'], 'E_VALIDATION_FAILED');
  } finally {
    await running.close();
    fake.closeAllConnections();
    await new Promise<void>((resolve) => fake.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench gcp routes observe real HTTP connectors and audit history across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-gcp-http-'));
  try {
    let running = await startServer(dir);
    let actions: unknown[][] = [];
    try {
      const registrations = [
        {
          method: 'POST',
          path: '/admin/gcp/connectors',
          body: {
            id: 'events',
            kind: 'pubsub',
            location: 'pubsub://acme-analytics/orders-events',
            credentialsRef: 'gcp://analytics',
            priority: 100,
          },
        },
        {
          method: 'POST',
          path: '/admin/gcp/connectors',
          body: {
            id: 'lake',
            kind: 'gcs',
            location: 'gs://acme-lake',
            credentialsRef: 'gcp://analytics',
            priority: 250,
          },
        },
        {
          method: 'POST',
          path: '/admin/gcp/connectors',
          body: {
            id: 'bq-main',
            kind: 'bigquery',
            location: 'bigquery://acme-analytics/analytics/orders',
            priority: 150,
          },
        },
      ] as const;
      for (const registration of registrations) {
        const created = await call(
          running.base,
          registration.method,
          registration.path,
          registration.body,
        );
        assert.equal(created.status, 200, created.text);
      }
      const updated = await call(running.base, 'PUT', '/admin/gcp/connectors/lake', {
        id: 'lake',
        kind: 'gcs',
        location: 'gs://acme-lake-2',
        credentialsRef: 'gcp://lake',
        priority: 50,
      });
      assert.equal(updated.status, 200, updated.text);
      const removed = await call(running.base, 'DELETE', '/admin/gcp/connectors/bq-main');
      assert.equal(removed.status, 200, removed.text);

      const expectedBindings = [
        {
          binding: 'named-1',
          kind: 'named',
          connectors: ['events'],
          provider: 'default',
          source: 'default-chain',
        },
        {
          binding: 'named-2',
          kind: 'named',
          connectors: ['lake'],
          provider: 'default',
          source: 'default-chain',
        },
      ];
      const defaultCredentials = await call(running.base, 'GET', '/workbench/gcp/credentials');
      assert.equal(defaultCredentials.status, 200, defaultCredentials.text);
      assert.deepEqual(resultsOf(defaultCredentials), {
        available: true,
        credentials: DEFAULT_CREDENTIALS,
        bindings: expectedBindings,
      });
      const emptyHistory = await call(
        running.base,
        'GET',
        '/workbench/gcp/connector-health-history',
      );
      assert.equal(emptyHistory.status, 200, emptyHistory.text);
      assert.deepEqual(resultsOf(emptyHistory), {
        available: true,
        probes: [],
        matched: 0,
      });
      const configured = await call(running.base, 'POST', '/admin/gcp/credentials', {
        provider: 'environment',
        expireAfterMs: 60000,
      });
      assert.equal(configured.status, 200, configured.text);
      assert.equal(
        JSON.parse(readFileSync(join(dir, GCP_CREDENTIALS_FILE), 'utf8')).provider,
        'environment',
      );
      const configuredCredentials = await call(running.base, 'GET', '/workbench/gcp/credentials');
      assert.deepEqual(resultsOf(configuredCredentials), {
        available: true,
        credentials: {
          chain: ['environment', 'service-account', 'metadata'],
          provider: 'environment',
          source: 'configured',
          expireAfterMs: 60000,
          secretsInConfig: false,
        },
        bindings: [
          {
            binding: 'named-1',
            kind: 'named',
            connectors: ['events'],
            provider: 'environment',
            source: 'configured',
          },
          {
            binding: 'named-2',
            kind: 'named',
            connectors: ['lake'],
            provider: 'environment',
            source: 'configured',
          },
        ],
      });
      const badCredentialsQuery = await call(
        running.base,
        'GET',
        '/workbench/gcp/credentials?provider=metadata',
      );
      assert.equal(badCredentialsQuery.status, 400, badCredentialsQuery.text);
      assert.equal(badCredentialsQuery.body['code'], 'E_VALIDATION_FAILED');

      const connectors = await call(running.base, 'GET', '/workbench/gcp/connectors');
      assert.equal(connectors.status, 200, connectors.text);
      const connectorResults = resultsOf(connectors);
      assert.equal(connectorResults['available'], true);
      assert.deepEqual(connectorResults['connectors'], [
        {
          id: 'lake',
          kind: 'gcs',
          location: '[redacted]',
          credentialsRef: '[redacted]',
          priority: 50,
          capabilities: ['batch-read', 'batch-write'],
        },
        {
          id: 'events',
          kind: 'pubsub',
          location: '[redacted]',
          credentialsRef: '[redacted]',
          priority: 100,
          capabilities: ['stream', 'batch-read', 'batch-write'],
        },
      ]);
      const auditSummary = connectorResults['connectorAudit'] as Record<string, unknown>;
      assert.equal(auditSummary['entries'], 5);
      assert.equal(auditSummary['valid'], true);
      assert.equal(auditSummary['anchor'], null);
      assert.equal((auditSummary['head'] as { seq: number }).seq, 5);

      const verified = await call(running.base, 'GET', '/admin/gcp/connectors/audit/verify');
      assert.equal(verified.status, 200, verified.text);
      const verification = resultsOf(verified)['verification'] as Record<string, unknown>;
      assert.equal(verification['valid'], true);
      assert.equal(verification['checked'], 5);

      const audit = await call(running.base, 'GET', '/workbench/gcp/connector-audit');
      assert.equal(audit.status, 200, audit.text);
      const auditResults = resultsOf(audit);
      assert.equal(auditResults['available'], true);
      assert.equal(auditResults['matched'], 5);
      assert.equal(auditResults['nextAfter'], null);
      const entries = auditResults['entries'] as Array<Record<string, unknown>>;
      actions = entries.map((entry) => [entry['seq'], entry['action'], entry['connectorId']]);
      assert.deepEqual(actions, [
        [1, 'register', 'events'],
        [2, 'register', 'lake'],
        [3, 'register', 'bq-main'],
        [4, 'update', 'lake'],
        [5, 'remove', 'bq-main'],
      ]);
      for (const entry of entries) {
        assert.match(String(entry['digest']), /^[0-9a-f]{64}$/);
        assert.match(String(entry['hash']), /^[0-9a-f]{64}$/);
        assert.equal('prev' in entry, false);
      }

      const filtered = resultsOf(
        await call(running.base, 'GET', '/workbench/gcp/connector-audit?action=update'),
      );
      assert.equal(filtered['matched'], 1);
      assert.deepEqual(
        (filtered['entries'] as Array<{ seq: number }>).map((entry) => entry.seq),
        [4],
      );

      const paged = resultsOf(
        await call(running.base, 'GET', '/workbench/gcp/connector-audit?connectorId=lake&limit=1'),
      );
      assert.equal(paged['matched'], 2);
      assert.equal(paged['nextAfter'], 2);
      assert.deepEqual(
        (paged['entries'] as Array<{ seq: number }>).map((entry) => entry.seq),
        [2],
      );

      const nextPage = resultsOf(
        await call(
          running.base,
          'GET',
          '/workbench/gcp/connector-audit?connectorId=lake&after=2&limit=1',
        ),
      );
      assert.equal(nextPage['matched'], 1);
      assert.equal(nextPage['nextAfter'], null);
      assert.deepEqual(
        (nextPage['entries'] as Array<{ seq: number }>).map((entry) => entry.seq),
        [4],
      );

      const emptyPage = resultsOf(
        await call(running.base, 'GET', '/workbench/gcp/connector-audit?after=99'),
      );
      assert.deepEqual(emptyPage['entries'], []);
      assert.equal(emptyPage['matched'], 0);

      const badList = await call(running.base, 'GET', '/workbench/gcp/connectors?limit=1');
      assert.equal(badList.status, 400, badList.text);
      assert.equal(badList.body['code'], 'E_VALIDATION_FAILED');
      const badAuditValue = await call(running.base, 'GET', '/workbench/gcp/connector-audit?after=x');
      assert.equal(badAuditValue.status, 422, badAuditValue.text);
      assert.equal(badAuditValue.body['code'], 'E_VIEW_BAD_INPUT');
      const badAuditKey = await call(running.base, 'GET', '/workbench/gcp/connector-audit?extra=1');
      assert.equal(badAuditKey.status, 400, badAuditKey.text);
      assert.equal(badAuditKey.body['code'], 'E_VALIDATION_FAILED');
    } finally {
      await running.close();
    }

    running = await startServer(dir);
    try {
      const connectors = resultsOf(await call(running.base, 'GET', '/workbench/gcp/connectors'));
      assert.equal(connectors['available'], true);
      assert.deepEqual(
        (connectors['connectors'] as Array<{ id: string }>).map((entry) => entry.id),
        ['lake', 'events'],
      );
      const audit = resultsOf(await call(running.base, 'GET', '/workbench/gcp/connector-audit'));
      assert.equal(audit['matched'], 5);
      assert.deepEqual(
        (audit['entries'] as Array<Record<string, unknown>>).map((entry) => [
          entry['seq'],
          entry['action'],
          entry['connectorId'],
        ]),
        actions,
      );
      const credentials = resultsOf(await call(running.base, 'GET', '/workbench/gcp/credentials'));
      assert.equal(
        (credentials['credentials'] as Record<string, unknown>)['provider'],
        'environment',
      );
      assert.equal((credentials['credentials'] as Record<string, unknown>)['source'], 'configured');
    } finally {
      await running.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench gcp routes report unavailable without the gcp extension', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-gcp-off-'));
  try {
    const running = await startServer(
      dir,
      {},
      { extensions: { gcp: false, workbench: true } },
    );
    try {
      const connectors = await call(running.base, 'GET', '/workbench/gcp/connectors');
      assert.equal(connectors.status, 200, connectors.text);
      assert.deepEqual(resultsOf(connectors), {
        available: false,
        connectors: [],
        connectorAudit: { entries: 0, head: null, anchor: null, valid: true },
      });
      const audit = await call(running.base, 'GET', '/workbench/gcp/connector-audit');
      assert.equal(audit.status, 200, audit.text);
      assert.deepEqual(resultsOf(audit), {
        available: false,
        entries: [],
        matched: 0,
        nextAfter: null,
      });
      const credentials = await call(running.base, 'GET', '/workbench/gcp/credentials');
      assert.equal(credentials.status, 200, credentials.text);
      assert.deepEqual(resultsOf(credentials), {
        available: false,
        credentials: null,
        bindings: [],
      });
      const history = await call(running.base, 'GET', '/workbench/gcp/connector-health-history');
      assert.equal(history.status, 200, history.text);
      assert.deepEqual(resultsOf(history), { available: false, probes: [], matched: 0 });
      const health = await call(running.base, 'GET', '/workbench/gcp/connectors/lake/health');
      assert.equal(health.status, 503, health.text);
      assert.equal(health.body['code'], 'E_VIEW_BACKEND_UNAVAILABLE');
    } finally {
      await running.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
