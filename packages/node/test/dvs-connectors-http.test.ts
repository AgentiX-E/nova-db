import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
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
  createConnectorRegistry,
  type ConnectorSnapshot,
  type VirtualizationGatewayOptions,
} from '@agentix-e/novadb-extension-dvs';
import { parseUserConfig } from '../src/config.ts';
import {
  DVS_CONNECTOR_AUDIT_ANCHOR_FILE,
  DVS_CONNECTOR_AUDIT_ARCHIVE_FILE,
  DVS_CONNECTOR_REGISTRY_FILE,
  DvsConnectorRegistryStore,
} from '../src/http/dvs-connector-registry.ts';
import { DVS_DATA_PLANE_FILE, DvsDataPlaneStore } from '../src/http/dvs-data-plane.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  base: string;
  dir: string;
  server: NovaServer;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

async function start(
  virtualization?: VirtualizationGatewayOptions,
  configExtras: Record<string, unknown> = {},
): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-http-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...configExtras,
  });
  const server = createNovaServer(
    config,
    virtualization === undefined ? {} : { virtualization },
  );
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    dir,
    server,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function startIn(
  dir: string,
  virtualization?: VirtualizationGatewayOptions,
  configExtras: Record<string, unknown> = {},
): Promise<TestServer> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...configExtras,
  });
  const server = createNovaServer(
    config,
    virtualization === undefined ? {} : { virtualization },
  );
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    dir,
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
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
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

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  assert.equal(result.json['engineWriteDelta'], 0);
  return result.json;
}

async function seedPeer(peer: TestServer): Promise<void> {
  const created = await call(peer.base, 'POST', '/tables', {
    tableName: 'orders',
    key: { partitionKey: 'id' },
  });
  assert.equal(created.status, 202);
  const first = await call(peer.base, 'PUT', '/tables/orders/items/a', { customer: 'ann', amount: 10 });
  assert.equal(first.status, 200);
  const second = await call(peer.base, 'PUT', '/tables/orders/items/b', { customer: 'bob', amount: 5 });
  assert.equal(second.status, 200);
}

interface FakePeer {
  readonly base: string;
  readonly port: number;
  readonly requests: { url: string; authorization: string | undefined }[];
  close(): Promise<void>;
}

async function startFakePeer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<FakePeer> {
  const requests: { url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    res.on('error', () => undefined);
    requests.push({ url: req.url ?? '', authorization: req.headers.authorization });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    base: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('two real nodes expose the DVS connector data plane over HTTP', async () => {
  const peer = await start();
  const local = await start({ requestTimeoutMs: 2000 });
  try {
    await seedPeer(peer);
    const peerPort = new URL(peer.base).port;
    const registered = await call(local.base, 'POST', '/control/connectors', {
      id: 'peer-orders',
      kind: 'novadb',
      location: `novadb://127.0.0.1:${peerPort}`,
    });
    assert.equal(registered.status, 200);
    assert.equal((resultsOf(registered)['connector'] as Record<string, unknown>)['id'], 'peer-orders');

    const listed = await call(local.base, 'GET', '/control/connectors');
    assert.equal(listed.status, 200);
    const connectors = resultsOf(listed)['connectors'] as Record<string, unknown>[];
    assert.equal(connectors.length, 1);
    assert.equal(connectors[0]!['location'], '[redacted]');
    assert.equal(connectors[0]!['credentialsRef'], null);

    const health = await call(local.base, 'POST', '/control/connectors/peer-orders/health');
    assert.equal(health.status, 200);
    assert.deepEqual(resultsOf(health), {
      id: 'peer-orders',
      kind: 'novadb',
      health: { state: 'up', ok: true },
    });

    const pull = await call(local.base, 'POST', '/control/connectors/peer-orders/pull', { table: 'orders' });
    assert.equal(pull.status, 200);
    const snapshot = resultsOf(pull);
    assert.equal(snapshot['connectorId'], 'peer-orders');
    assert.equal(snapshot['table'], 'orders');
    const decisionId = String(snapshot['decisionId']);
    assert.match(decisionId, /^dec-[0-9a-f]{16}$/);
    assert.equal((snapshot['columns'] as unknown[]).length, 4);
    const rows = snapshot['rows'] as unknown[][];
    assert.deepEqual(
      rows.map((row) => (row[0] as { partitionKey: string }).partitionKey),
      ['a', 'b'],
    );
    assert.deepEqual(rows[0]![1], { customer: 'ann', amount: 10 });
    assert.equal((snapshot['watermark'] as Record<string, unknown>)['groupId'], 'novadb');
    assert.ok(typeof (snapshot['watermark'] as Record<string, unknown>)['lsn'] === 'number');
    assert.match(String(snapshot['replayDigest']), /^[0-9a-f]{64}$/);

    const repeat = await call(local.base, 'POST', '/control/connectors/peer-orders/pull', { table: 'orders' });
    assert.equal(resultsOf(repeat)['decisionId'], decisionId);
    assert.equal(resultsOf(repeat)['replayDigest'], snapshot['replayDigest']);

    const decisions = await call(local.base, 'GET', '/control/decisions');
    assert.equal(decisions.status, 200);
    const decisionList = decisions.json?.['results'] as Record<string, unknown>[];
    assert.equal(decisionList.length, 1);
    assert.equal(decisionList[0]!['decisionId'], decisionId);
    assert.equal(decisionList[0]!['operation'], 'pull');
    const single = await call(local.base, 'GET', `/control/decisions/${decisionId}`);
    assert.equal(single.status, 200);
    assert.deepEqual(single.json?.['results'], decisionList[0]);
    assertProblem(await call(local.base, 'GET', '/control/decisions/dec-missing'), 404, 'E_DECISION_UNKNOWN');

    const usage = await call(local.base, 'GET', '/control/usage');
    assert.equal(usage.status, 200);
    assert.deepEqual(usage.json?.['results'], [
      { connectorId: 'peer-orders', pull: 2, refusals: 0, lastDecisionId: decisionId },
    ]);

    assertProblem(
      await call(local.base, 'POST', '/control/connectors/peer-orders/push', { items: [{ amount: 1 }] }),
      409,
      'E_CAPABILITY_UNSUPPORTED',
    );
    assertProblem(
      await call(local.base, 'POST', '/control/connectors/missing/pull', { table: 'orders' }),
      404,
      'E_CONNECTOR_UNKNOWN',
    );
    assertProblem(
      await call(local.base, 'POST', '/control/connectors/peer-orders/pull', { table: 'orders;DROP' }),
      422,
      'E_VIRTUALIZATION_BAD_REQUEST',
    );
    const missingTable = assertProblem(
      await call(local.base, 'POST', '/control/connectors/peer-orders/pull', { table: 'missing' }),
      502,
      'E_PEER_REFUSED',
    );
    assert.equal(missingTable['retryable'], true);
    assertProblem(
      await call(local.base, 'POST', '/control/connectors', {
        id: 'bad-peer',
        kind: 'novadb',
        location: 'novadb://127.0.0.1/path',
      }),
      422,
      'E_VIRTUALIZATION_BAD_REQUEST',
    );
    assertProblem(
      await call(local.base, 'POST', '/control/connectors', {
        id: 'peer-orders',
        kind: 'novadb',
        location: `novadb://127.0.0.1:${peerPort}`,
      }),
      409,
      'E_CONNECTOR_CONFLICT',
    );

    await peer.close();
    const downHealth = await call(local.base, 'POST', '/control/connectors/peer-orders/health');
    assert.equal(downHealth.status, 200);
    const down = resultsOf(downHealth)['health'] as Record<string, unknown>;
    assert.equal(down['state'], 'down');
    assert.equal(down['ok'], false);
    assert.ok(typeof down['reason'] === 'string');
    assertProblem(
      await call(local.base, 'POST', '/control/connectors/peer-orders/pull', { table: 'orders' }),
      502,
      'E_CONNECTOR_UNREACHABLE',
    );

    const updated = await call(local.base, 'PUT', '/control/connectors/peer-orders', {
      id: 'peer-orders',
      kind: 'novadb',
      location: `novadb://127.0.0.1:${peerPort}`,
      priority: 220,
    });
    assert.equal(updated.status, 200);
    assert.equal((resultsOf(updated)['connector'] as Record<string, unknown>)['priority'], 220);
    assertProblem(
      await call(local.base, 'PUT', '/control/connectors/missing', {
        kind: 'novadb',
        location: `novadb://127.0.0.1:${peerPort}`,
      }),
      404,
      'E_CONNECTOR_UNKNOWN',
    );
    const removed = await call(local.base, 'DELETE', '/control/connectors/peer-orders');
    assert.equal(removed.status, 200);
    assert.deepEqual(resultsOf(removed), { id: 'peer-orders', removed: true });
    assertProblem(
      await call(local.base, 'DELETE', '/control/connectors/peer-orders'),
      404,
      'E_CONNECTOR_UNKNOWN',
    );
  } finally {
    await local.close();
    try {
      await peer.close();
    } catch {
      // The peer may already be closed by the assertion flow.
    }
  }
});

test('node forwards virtualization token source and timeout options to the gateway', async () => {
  const fake = await startFakePeer((req, res) => {
    if (req.url === '/capabilities') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results: { profile: 'test', capabilities: ['query'] }, applied: 1 }));
      return;
    }
    if (req.url?.startsWith('/tables/slow/items')) {
      setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ results: { rows: [], nextCursor: null }, applied: 1 }));
        }
      }, 100);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        results: {
          rows: [{ key: 'k', value: { ok: true }, version: 1, lsn: 4 }],
          nextCursor: null,
        },
        applied: 4,
      }),
    );
  });
  const local = await start({
    requestTimeoutMs: 30,
    tokenSource: {
      getAccessToken(registration) {
        return `token-${registration.id}`;
      },
    },
  });
  try {
    const registered = await call(local.base, 'POST', '/control/connectors', {
      id: 'fake-peer',
      kind: 'novadb',
      location: `novadb://127.0.0.1:${fake.port}`,
    });
    assert.equal(registered.status, 200);
    const pull = await call(local.base, 'POST', '/control/connectors/fake-peer/pull', { table: 'orders' });
    assert.equal(pull.status, 200);
    assert.equal(resultsOf(pull)['replayDigest'] !== undefined, true);
    assert.deepEqual(
      fake.requests.map((request) => request.authorization),
      ['Bearer token-fake-peer'],
    );
    const slow = assertProblem(
      await call(local.base, 'POST', '/control/connectors/fake-peer/pull', { table: 'slow' }),
      502,
      'E_CONNECTOR_UNREACHABLE',
    );
    assert.equal(slow['retryable'], true);
  } finally {
    await local.close();
    await fake.close();
  }
});


test('dvs connector registry store persists snapshots atomically and appends the audit archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-store-'));
  try {
    const filePath = join(dir, 'nested', DVS_CONNECTOR_REGISTRY_FILE);
    const store = new DvsConnectorRegistryStore({ filePath });
    assert.equal(store.load(), null);
    const registry = createConnectorRegistry({ now: () => 1000 });
    registry.register({ id: 'pg', kind: 'postgres', location: 'pg://a' });
    const first = registry.snapshot();
    store.save(first);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), first);
    assert.deepEqual(store.load(), first);

    const archivePath = join(dir, 'nested', DVS_CONNECTOR_AUDIT_ARCHIVE_FILE);
    const anchorPath = join(dir, 'nested', DVS_CONNECTOR_AUDIT_ANCHOR_FILE);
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

    registry.update('pg', { id: 'pg', kind: 'postgres', location: 'pg://b', priority: 150 });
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

    const restarted = new DvsConnectorRegistryStore({ filePath });
    restarted.save(second);
    assert.equal(readFileSync(archivePath, 'utf8').trimEnd().split('\n').length, 2);

    const custom = new DvsConnectorRegistryStore({
      filePath: join(dir, 'other.json'),
      archiveFilePath: join(dir, 'custom', 'audit.jsonl'),
      anchorFilePath: join(dir, 'custom', 'audit.anchor.json'),
    });
    custom.save(second);
    assert.equal(existsSync(join(dir, 'custom', 'audit.jsonl')), true);
    assert.equal(existsSync(join(dir, 'custom', 'audit.anchor.json')), true);

    const noArchive = new DvsConnectorRegistryStore({
      filePath: join(dir, 'plain.json'),
      archiveFilePath: null,
    });
    noArchive.save(second);
    assert.equal(existsSync(join(dir, DVS_CONNECTOR_AUDIT_ARCHIVE_FILE)), false);
    const noAnchor = new DvsConnectorRegistryStore({
      filePath: join(dir, 'plain-anchor.json'),
      anchorFilePath: null,
    });
    noAnchor.save(second);
    assert.equal(existsSync(join(dir, DVS_CONNECTOR_AUDIT_ANCHOR_FILE)), false);

    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.equal(new DvsConnectorRegistryStore({ filePath: corruptPath }).load(), null);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new DvsConnectorRegistryStore({ filePath: join(blocker, DVS_CONNECTOR_REGISTRY_FILE) });
    blocked.save(second);
    assert.equal(blocked.load(), null);

    const directoryTarget = join(dir, 'target-dir');
    mkdirSync(directoryTarget, { recursive: true });
    const failedSave = new DvsConnectorRegistryStore({
      filePath: directoryTarget,
      archiveFilePath: join(dir, 'failed', 'audit.jsonl'),
      anchorFilePath: join(dir, 'failed', 'audit.anchor.json'),
    });
    failedSave.save(second);
    assert.equal(existsSync(join(dir, 'failed', 'audit.jsonl')), false);

    const anchorOnly = new DvsConnectorRegistryStore({ filePath: join(dir, 'anchor-only.json') });
    anchorOnly.save({
      schema: 1,
      frozen: false,
      connectors: [],
      audit: {
        entries: [],
        anchor: { seq: 3, hash: 'a'.repeat(64) },
        intact: true,
      },
    });
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, DVS_CONNECTOR_AUDIT_ANCHOR_FILE), 'utf8')),
      { schema: 1, seq: 3, hash: 'a'.repeat(64) },
    );

    const memory = new DvsConnectorRegistryStore();
    assert.equal(memory.load(), null);
    memory.save(second);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dvs connectors persist registry, freeze state and audit across node restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-restart-'));
  let first: TestServer | null = null;
  let second: TestServer | null = null;
  try {
    first = await startIn(dir, {});
    assert.equal(
      (await call(first.base, 'POST', '/control/connectors', {
        id: 'pg',
        kind: 'postgres',
        location: 'pg://a',
      })).status,
      200,
    );
    assert.equal(
      (await call(first.base, 'PUT', '/control/connectors/pg', {
        kind: 'postgres',
        location: 'pg://b',
        priority: 150,
      })).status,
      200,
    );
    const beforeFreeze = await call(first.base, 'GET', '/control/connectors/audit');
    const beforeAudit = resultsOf(beforeFreeze)['audit'] as { matched: number };
    assert.equal(beforeAudit.matched, 2);
    const resolved = await call(first.base, 'POST', '/control/connectors/resolve', { kind: 'postgres' });
    assert.equal(resolved.status, 200);
    assert.equal((resultsOf(resolved)['selected'] as string), 'pg');
    const blockedBefore = await call(first.base, 'PUT', '/control/connectors/pg', {
      kind: 'postgres',
      location: 'pg://c',
    });
    assertProblem(blockedBefore, 409, 'E_REGISTRY_FROZEN');
    const jsonl = await call(first.base, 'GET', '/control/connectors/audit?format=jsonl');
    assert.equal(jsonl.status, 200);
    assert.equal(jsonl.json, null);
    assert.equal(jsonl.text.trimEnd().split('\n').length, 2);
    const verified = await call(first.base, 'GET', '/control/connectors/audit/verify');
    assert.equal((resultsOf(verified)['verification'] as { valid: boolean }).valid, true);
    await first.close();
    first = null;

    second = await startIn(dir, {});
    const listed = await call(second.base, 'GET', '/control/connectors');
    const connectors = resultsOf(listed)['connectors'] as Array<{ id: string; location: string }>;
    assert.deepEqual(connectors.map((entry) => entry.id), ['pg']);
    assert.equal(connectors[0]!.location, '[redacted]');
    const blockedAfter = await call(second.base, 'PUT', '/control/connectors/pg', {
      kind: 'postgres',
      location: 'pg://c',
    });
    assertProblem(blockedAfter, 409, 'E_REGISTRY_FROZEN');
    const restored = await call(second.base, 'GET', '/control/connectors/audit');
    const restoredAudit = resultsOf(restored)['audit'] as {
      matched: number;
      head: { seq: number; hash: string };
      intact: boolean;
    };
    assert.equal(restoredAudit.matched, 2);
    assert.equal(restoredAudit.intact, true);
    assert.equal(restoredAudit.head.seq, 2);
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, DVS_CONNECTOR_AUDIT_ANCHOR_FILE), 'utf8')),
      { schema: 1, seq: 2, hash: restoredAudit.head.hash },
    );
    assert.equal(
      readFileSync(join(dir, DVS_CONNECTOR_AUDIT_ARCHIVE_FILE), 'utf8').trimEnd().split('\n').length,
      2,
    );
    const verifiedAgain = await call(second.base, 'GET', '/control/connectors/audit/verify');
    assert.equal((resultsOf(verifiedAgain)['verification'] as { valid: boolean }).valid, true);
    await second.close();
    second = null;

    writeFileSync(join(dir, DVS_CONNECTOR_REGISTRY_FILE), '{broken', 'utf8');
    const third = await startIn(dir, {});
    const empty = await call(third.base, 'GET', '/control/connectors');
    assert.deepEqual(resultsOf(empty)['connectors'], []);
    await third.close();
  } finally {
    if (first !== null) await first.close();
    if (second !== null) await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dvs gateway accepts an injected persistence override and ignores a supplied registry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-persist-override-'));
  try {
    const snapshot: ConnectorSnapshot = {
      schema: 1,
      frozen: false,
      connectors: [],
      audit: { anchor: null, entries: [], intact: true },
    };
    const saved: ConnectorSnapshot[] = [];
    const server = await start({
      connectorPersistence: {
        load: () => snapshot,
        save: (next) => saved.push(next),
      },
    });
    try {
      const created = await call(server.base, 'POST', '/control/connectors', {
        id: 'pg',
        kind: 'postgres',
        location: 'pg://a',
      });
      assert.equal(created.status, 200);
      assert.equal(saved.length, 1);
      assert.equal(saved[0]!.audit.entries.length, 1);
      assert.equal(existsSync(join(server.dir, DVS_CONNECTOR_REGISTRY_FILE)), false);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dvs pull approvals gate real HTTP pulls, persist and survive node restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-pull-http-'));
  const peer = await start();
  let local: TestServer | null = null;
  let restarted: TestServer | null = null;
  try {
    await seedPeer(peer);
    local = await startIn(dir, {});
    const peerPort = new URL(peer.base).port;
    const registered = await call(local.base, 'POST', '/control/connectors', {
      id: 'peer-orders',
      kind: 'novadb',
      location: `novadb://127.0.0.1:${peerPort}`,
      pullApproval: 'required',
      pullApprovalQuorum: 1,
      pullApprovalApprovers: ['bob'],
      pullApprovalTtlMs: 60_000,
    });
    assert.equal(registered.status, 200);
    const connector = resultsOf(registered)['connector'] as Record<string, unknown>;
    assert.equal(connector['pullApproval'], 'required');
    assert.equal(connector['pullApprovalQuorum'], 1);
    assert.deepEqual(connector['pullApprovalApprovers'], ['bob']);
    assert.equal(connector['pullApprovalTtlMs'], 60_000);

    const pending = await call(
      local.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders', reason: 'monthly close' },
      { 'x-novadb-principal': 'alice' },
    );
    assert.equal(pending.status, 202);
    const pendingApproval = resultsOf(pending)['approval'] as Record<string, unknown>;
    assert.equal(pendingApproval['approvalId'], 'dvspull-1');
    assert.equal(pendingApproval['state'], 'pending');
    assert.equal(pendingApproval['requestedBy'], 'alice');
    assert.equal(pendingApproval['reason'], 'monthly close');

    const selfApproval = await call(
      local.base,
      'POST',
      '/control/pull-approvals/dvspull-1/approve',
      { reason: 'self' },
      { 'x-novadb-principal': 'alice' },
    );
    assertProblem(selfApproval, 403, 'E_DVS_PULL_APPROVAL_FORBIDDEN');
    const approved = await call(
      local.base,
      'POST',
      '/control/pull-approvals/dvspull-1/approve',
      { reason: 'approved' },
      { 'x-novadb-principal': 'bob' },
    );
    assert.equal(approved.status, 200);
    assert.equal((resultsOf(approved)['approval'] as Record<string, unknown>)['state'], 'approved');

    const listed = await call(local.base, 'GET', '/control/pull-approvals?state=approved');
    assert.equal(listed.status, 200);
    assert.equal(resultsOf(listed)['total'], 1);
    const fetched = await call(local.base, 'GET', '/control/pull-approvals/dvspull-1');
    assert.equal(fetched.status, 200);
    assert.equal(
      (resultsOf(fetched)['approval'] as Record<string, unknown>)['approvalId'],
      'dvspull-1',
    );

    const pulled = await call(
      local.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      { 'x-novadb-principal': 'alice', 'x-novadb-dvs-pull-approval': 'dvspull-1' },
    );
    assert.equal(pulled.status, 200);
    const snapshot = resultsOf(pulled);
    assert.equal(snapshot['approvalId'], 'dvspull-1');
    assert.equal(snapshot['connectorId'], 'peer-orders');
    assert.equal((snapshot['rows'] as unknown[]).length, 2);
    assert.match(String(snapshot['replayDigest']), /^[0-9a-f]{64}$/);

    const replay = await call(
      local.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      { 'x-novadb-principal': 'alice', 'x-novadb-dvs-pull-approval': 'dvspull-1' },
    );
    assertProblem(replay, 409, 'E_DVS_PULL_APPROVAL_CONFLICT');
    const consumed = await call(local.base, 'GET', '/control/pull-approvals?state=consumed');
    assert.equal(resultsOf(consumed)['total'], 1);
    const verified = await call(local.base, 'GET', '/control/pull-approvals/audit/verify');
    assert.equal((resultsOf(verified)['verification'] as { valid: boolean }).valid, true);
    const auditJson = await call(
      local.base,
      'GET',
      '/control/pull-approvals/audit?approvalId=dvspull-1',
    );
    assert.equal((resultsOf(auditJson)['audit'] as { matched: number }).matched, 3);

    const auditJsonl = await fetch(`${local.base}/control/pull-approvals/audit?format=jsonl`);
    assert.equal(auditJsonl.status, 200);
    assert.match(auditJsonl.headers.get('content-type') ?? '', /^application\/x-ndjson/);
    assert.equal(
      auditJsonl.headers.get('content-disposition'),
      'attachment; filename="dvs-pull-approval-audit.jsonl"',
    );
    const auditLines = (await auditJsonl.text()).trimEnd().split('\n');
    assert.equal(auditLines.length, 3);
    assert.equal((JSON.parse(auditLines[2]!) as { event: string }).event, 'consumed');

    const approvalFile = join(dir, 'dvs-pull-approvals.json');
    const archiveFile = join(dir, 'dvs-pull-approval-audit.jsonl');
    const anchorFile = join(dir, 'dvs-pull-approval-audit.anchor.json');
    assert.equal(statSync(approvalFile).mode & 0o777, 0o600);
    assert.equal(statSync(archiveFile).mode & 0o777, 0o600);
    assert.equal(statSync(anchorFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(archiveFile, 'utf8').trimEnd().split('\n').length, 3);
    const firstSnapshot = JSON.parse(readFileSync(approvalFile, 'utf8')) as {
      schema: number;
      approvals: { approvalId: string; state: string }[];
    };
    assert.equal(firstSnapshot.schema, 1);
    assert.equal(firstSnapshot.approvals[0]?.state, 'consumed');
    assert.deepEqual(JSON.parse(readFileSync(anchorFile, 'utf8')), {
      schema: 1,
      seq: 3,
      hash: (JSON.parse(auditLines[2]!) as { hash: string }).hash,
    });
    const badQuery = await call(local.base, 'GET', '/control/pull-approvals?extra=1');
    assertProblem(badQuery, 422, 'E_VIRTUALIZATION_BAD_REQUEST');
    await local.close();
    local = null;

    restarted = await startIn(dir, {});
    const restoredList = await call(restarted.base, 'GET', '/control/pull-approvals');
    assert.equal(resultsOf(restoredList)['total'], 1);
    const restoredApproval = (resultsOf(restoredList)['approvals'] as Record<string, unknown>[])[0]!;
    assert.equal(restoredApproval['state'], 'consumed');
    const restoredVerify = await call(restarted.base, 'GET', '/control/pull-approvals/audit/verify');
    assert.equal((resultsOf(restoredVerify)['verification'] as { valid: boolean }).valid, true);

    const secondPending = await call(
      restarted.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      { 'x-novadb-principal': 'alice' },
    );
    assert.equal(secondPending.status, 202);
    assert.equal(
      (resultsOf(secondPending)['approval'] as Record<string, unknown>)['approvalId'],
      'dvspull-2',
    );
    const secondApproved = await call(
      restarted.base,
      'POST',
      '/control/pull-approvals/dvspull-2/approve',
      {},
      { 'x-novadb-principal': 'bob' },
    );
    assert.equal(secondApproved.status, 200);
    const secondPull = await call(
      restarted.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      { 'x-novadb-principal': 'alice', 'x-novadb-dvs-pull-approval': 'dvspull-2' },
    );
    assert.equal(secondPull.status, 200);
    assert.equal(resultsOf(secondPull)['approvalId'], 'dvspull-2');
    assert.equal(readFileSync(archiveFile, 'utf8').trimEnd().split('\n').length, 6);
    assert.deepEqual(JSON.parse(readFileSync(anchorFile, 'utf8')), {
      schema: 1,
      seq: 6,
      hash: (JSON.parse(readFileSync(archiveFile, 'utf8').trimEnd().split('\n')[5]!) as { hash: string })
        .hash,
    });
    const finalVerify = await call(restarted.base, 'GET', '/control/pull-approvals/audit/verify');
    assert.equal((resultsOf(finalVerify)['verification'] as { valid: boolean }).valid, true);
  } finally {
    if (local !== null) await local.close();
    if (restarted !== null) await restarted.close();
    await peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('node forwards virtualization pull approval defaults to the durable approval store', async () => {
  const server = await start({
    pullApprovalQuorum: 2,
    pullApprovalTtlMs: 45_000,
    pullApprovalApprovers: ['bob', 'carol'],
  });
  try {
    const registered = await call(server.base, 'POST', '/control/connectors', {
      id: 'peer',
      kind: 'novadb',
      location: 'novadb://127.0.0.1:1',
      pullApproval: 'required',
    });
    assert.equal(registered.status, 200);
    const requested = await call(
      server.base,
      'POST',
      '/control/connectors/peer/pull',
      { table: 'orders' },
      { 'x-novadb-principal': 'alice' },
    );
    assert.equal(requested.status, 202);
    const approval = resultsOf(requested)['approval'] as Record<string, unknown>;
    assert.equal(approval['quorum'], 2);
    const requestedAt = approval['requestedAt'] as number;
    const expiresAt = approval['expiresAt'] as number;
    assert.equal(expiresAt - requestedAt, 45_000);
    const first = await call(
      server.base,
      'POST',
      `/control/pull-approvals/${String(approval['approvalId'])}/approve`,
      { reason: 'first' },
      { 'x-novadb-principal': 'bob' },
    );
    assert.equal(first.status, 200);
    assert.equal((resultsOf(first)['approval'] as Record<string, unknown>)['state'], 'pending');
    const outsider = await call(
      server.base,
      'POST',
      `/control/pull-approvals/${String(approval['approvalId'])}/approve`,
      {},
      { 'x-novadb-principal': 'mallory' },
    );
    assertProblem(outsider, 403, 'E_DVS_PULL_APPROVAL_FORBIDDEN');
    const second = await call(
      server.base,
      'POST',
      `/control/pull-approvals/${String(approval['approvalId'])}/approve`,
      {},
      { 'x-novadb-principal': 'carol' },
    );
    assert.equal(second.status, 200);
    assert.equal((resultsOf(second)['approval'] as Record<string, unknown>)['state'], 'approved');
  } finally {
    await server.close();
  }
});

test('dvs data plane store persists snapshots atomically and tolerates bad files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-data-plane-store-'));
  try {
    const memory = new DvsDataPlaneStore();
    assert.equal(memory.load(), null);
    const sample = {
      schema: 1 as const,
      usage: [
        { connectorId: 'pg', pull: 1, refusals: 0, lastDecisionId: 'dec-0123456789abcdef' },
      ],
      decisions: [
        {
          decisionId: 'dec-0123456789abcdef',
          operation: 'pull' as const,
          connectorId: 'pg',
          kind: 'postgres',
          table: 'orders',
          priority: 100,
        },
      ],
    };
    memory.save(sample);

    const filePath = join(dir, 'state', DVS_DATA_PLANE_FILE);
    const store = new DvsDataPlaneStore({ filePath });
    assert.equal(store.load(), null);
    store.save(sample);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    assert.equal(readFileSync(filePath, 'utf8').endsWith('\n'), true);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), sample);
    assert.deepEqual(store.load(), sample);

    const corruptPath = join(dir, 'corrupt.json');
    writeFileSync(corruptPath, '{not json', 'utf8');
    assert.equal(new DvsDataPlaneStore({ filePath: corruptPath }).load(), null);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new DvsDataPlaneStore({ filePath: join(blocker, DVS_DATA_PLANE_FILE) });
    blocked.save(sample);
    assert.equal(blocked.load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dvs data-plane usage and decisions survive node restarts over real HTTP', async () => {
  const peer = await start();
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-data-plane-restart-'));
  let local = await startIn(dir);
  try {
    await seedPeer(peer);
    const peerPort = new URL(peer.base).port;
    const registered = await call(local.base, 'POST', '/control/connectors', {
      id: 'peer-orders',
      kind: 'novadb',
      location: `novadb://127.0.0.1:${peerPort}`,
    });
    assert.equal(registered.status, 200);
    const pulled = await call(local.base, 'POST', '/control/connectors/peer-orders/pull', {
      table: 'orders',
    });
    assert.equal(pulled.status, 200);
    const decisionId = String(resultsOf(pulled)['decisionId']);
    assert.match(decisionId, /^dec-[0-9a-f]{16}$/);
    assertProblem(
      await call(local.base, 'POST', '/control/connectors/peer-orders/push', {
        items: [{ amount: 1 }],
      }),
      409,
      'E_CAPABILITY_UNSUPPORTED',
    );
    assert.equal(existsSync(join(dir, DVS_DATA_PLANE_FILE)), true);
    await local.close();

    local = await startIn(dir);
    const usage = await call(local.base, 'GET', '/control/usage');
    assert.equal(usage.status, 200);
    assert.deepEqual(usage.json?.['results'], [
      { connectorId: 'peer-orders', pull: 1, refusals: 1, lastDecisionId: decisionId },
    ]);
    const decisions = await call(local.base, 'GET', '/control/decisions');
    assert.equal(decisions.status, 200);
    const decisionList = decisions.json?.['results'] as Record<string, unknown>[];
    assert.equal(decisionList.length, 1);
    assert.equal(decisionList[0]!['decisionId'], decisionId);
    assert.deepEqual([decisionList[0]!['operation'], decisionList[0]!['table'], decisionList[0]!['priority']], [
      'pull',
      'orders',
      100,
    ]);
    const single = await call(local.base, 'GET', `/control/decisions/${decisionId}`);
    assert.equal(single.status, 200);
    assert.deepEqual(single.json?.['results'], decisionList[0]);
    const again = await call(local.base, 'POST', '/control/connectors/peer-orders/pull', {
      table: 'orders',
    });
    assert.equal(again.status, 200);
    assert.equal(resultsOf(again)['decisionId'], decisionId);
    const usageAfter = await call(local.base, 'GET', '/control/usage');
    assert.deepEqual(usageAfter.json?.['results'], [
      { connectorId: 'peer-orders', pull: 2, refusals: 1, lastDecisionId: decisionId },
    ]);
    const decisionsAfter = await call(local.base, 'GET', '/control/decisions');
    assert.equal((decisionsAfter.json?.['results'] as unknown[]).length, 1);
  } finally {
    await local.close();
    await peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dvs tenant scoping and policy matrix gate real HTTP pulls and survive restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-dvs-policy-http-'));
  const peer = await start();
  let local: TestServer | null = null;
  let restarted: TestServer | null = null;
  const policyMatrix = [
    {
      tenant: '*',
      kind: 'novadb',
      pullApproval: 'required',
      pullApprovalQuorum: 2,
      pullApprovalApprovers: ['bob', 'carol'],
      pullApprovalTtlMs: 60_000,
    },
    { tenant: 'acme', kind: 'novadb', pullApproval: 'none' },
  ];
  try {
    await seedPeer(peer);
    const peerPort = new URL(peer.base).port;
    const location = `novadb://127.0.0.1:${peerPort}`;
    local = await startIn(dir, { requestTimeoutMs: 2000, policyMatrix });
    const registered = await call(local.base, 'POST', '/control/connectors', {
      id: 'shared-orders',
      kind: 'novadb',
      location,
    });
    assert.equal(registered.status, 200);
    assert.equal((resultsOf(registered)['connector'] as Record<string, unknown>)['tenant'], '*');
    const scoped = await call(
      local.base,
      'POST',
      '/control/connectors',
      {
        id: 'acme-orders',
        kind: 'novadb',
        location,
        tenant: 'acme',
        priority: 200,
      },
      { 'x-nova-tenant': 'acme' },
    );
    assert.equal(scoped.status, 200);
    assert.equal((resultsOf(scoped)['connector'] as Record<string, unknown>)['tenant'], 'acme');

    const bravoList = await call(local.base, 'GET', '/control/connectors', undefined, {
      'x-nova-tenant': 'bravo',
    });
    assert.deepEqual(
      (resultsOf(bravoList)['connectors'] as Record<string, unknown>[]).map((entry) => entry['id']),
      ['shared-orders'],
    );
    const acmeList = await call(local.base, 'GET', '/control/connectors', undefined, {
      'x-nova-tenant': 'acme',
    });
    assert.deepEqual(
      (resultsOf(acmeList)['connectors'] as Record<string, unknown>[]).map((entry) => entry['id']),
      ['acme-orders', 'shared-orders'],
    );

    const matrix = await call(local.base, 'GET', '/control/policy-matrix');
    assert.equal(matrix.status, 200);
    const rules = resultsOf(matrix)['rules'] as Record<string, unknown>[];
    assert.equal(rules.length, 2);
    assert.deepEqual(rules[0]!['pullApprovalApprovers'], ['bob', 'carol']);

    const sharedPolicy = await call(local.base, 'GET', '/control/connectors/shared-orders/policy', undefined, {
      'x-nova-tenant': 'bravo',
    });
    assert.equal(sharedPolicy.status, 200);
    assert.deepEqual(resultsOf(sharedPolicy), {
      connectorId: 'shared-orders',
      kind: 'novadb',
      tenant: 'bravo',
      connectorTenant: '*',
      pullApproval: 'required',
      pullApprovalQuorum: 2,
      pullApprovalApprovers: ['bob', 'carol'],
      pullApprovalTtlMs: 60_000,
      matchedRule: { tenant: '*', kind: 'novadb' },
    });
    const acmePolicy = await call(local.base, 'GET', '/control/connectors/acme-orders/policy', undefined, {
      'x-nova-tenant': 'acme',
    });
    assert.equal(acmePolicy.status, 200);
    assert.equal(resultsOf(acmePolicy)['pullApproval'], 'none');
    assert.deepEqual(resultsOf(acmePolicy)['matchedRule'], { tenant: 'acme', kind: 'novadb' });

    assertProblem(
      await call(local.base, 'GET', '/control/connectors/acme-orders/policy', undefined, {
        'x-nova-tenant': 'bravo',
      }),
      403,
      'E_DVS_TENANT_FORBIDDEN',
    );
    assertProblem(
      await call(local.base, 'POST', '/control/connectors/acme-orders/health', undefined, {
        'x-nova-tenant': 'bravo',
      }),
      403,
      'E_DVS_TENANT_FORBIDDEN',
    );
    assertProblem(
      await call(local.base, 'POST', '/control/connectors/acme-orders/pull', { table: 'orders' }, {
        'x-nova-tenant': 'bravo',
      }),
      403,
      'E_DVS_TENANT_FORBIDDEN',
    );
    assertProblem(
      await call(local.base, 'POST', '/control/connectors/acme-orders/push', { items: [{ amount: 1 }] }, {
        'x-nova-tenant': 'bravo',
      }),
      403,
      'E_DVS_TENANT_FORBIDDEN',
    );
    assertProblem(
      await call(local.base, 'PUT', '/control/connectors/acme-orders', { kind: 'novadb', location }, {
        'x-nova-tenant': 'bravo',
      }),
      403,
      'E_DVS_TENANT_FORBIDDEN',
    );
    assertProblem(
      await call(local.base, 'DELETE', '/control/connectors/acme-orders', undefined, {
        'x-nova-tenant': 'bravo',
      }),
      403,
      'E_DVS_TENANT_FORBIDDEN',
    );
    const resolved = await call(
      local.base,
      'POST',
      '/control/connectors/resolve',
      { kind: 'novadb' },
      { 'x-nova-tenant': 'acme' },
    );
    assert.equal(resolved.status, 200);
    assert.deepEqual(resultsOf(resolved), {
      selected: 'acme-orders',
      reason: 'priority=200',
      candidates: ['acme-orders', 'shared-orders'],
    });

    const pending = await call(
      local.base,
      'POST',
      '/control/connectors/shared-orders/pull',
      { table: 'orders', reason: 'policy matrix close' },
      { 'x-nova-tenant': 'bravo', 'x-novadb-principal': 'alice' },
    );
    assert.equal(pending.status, 202);
    const pendingApproval = resultsOf(pending)['approval'] as Record<string, unknown>;
    assert.equal(pendingApproval['approvalId'], 'dvspull-1');
    assert.equal(pendingApproval['state'], 'pending');
    assert.equal(pendingApproval['quorum'], 2);
    assert.deepEqual(pendingApproval['approvers'], ['bob', 'carol']);
    const firstGrant = await call(
      local.base,
      'POST',
      '/control/pull-approvals/dvspull-1/approve',
      { reason: 'first' },
      { 'x-nova-tenant': 'bravo', 'x-novadb-principal': 'bob' },
    );
    assert.equal(firstGrant.status, 200);
    assert.equal((resultsOf(firstGrant)['approval'] as Record<string, unknown>)['state'], 'pending');
    const secondGrant = await call(
      local.base,
      'POST',
      '/control/pull-approvals/dvspull-1/approve',
      { reason: 'second' },
      { 'x-nova-tenant': 'bravo', 'x-novadb-principal': 'carol' },
    );
    assert.equal(secondGrant.status, 200);
    assert.equal((resultsOf(secondGrant)['approval'] as Record<string, unknown>)['state'], 'approved');
    const redeemed = await call(
      local.base,
      'POST',
      '/control/connectors/shared-orders/pull',
      { table: 'orders' },
      {
        'x-nova-tenant': 'bravo',
        'x-novadb-principal': 'alice',
        'x-novadb-dvs-pull-approval': 'dvspull-1',
      },
    );
    assert.equal(redeemed.status, 200);
    assert.equal(resultsOf(redeemed)['approvalId'], 'dvspull-1');
    assert.equal((resultsOf(redeemed)['rows'] as unknown[]).length, 2);

    const direct = await call(
      local.base,
      'POST',
      '/control/connectors/acme-orders/pull',
      { table: 'orders' },
      { 'x-nova-tenant': 'acme', 'x-novadb-principal': 'alice' },
    );
    assert.equal(direct.status, 200);
    assert.equal(resultsOf(direct)['approvalId'], undefined);
    assert.equal((resultsOf(direct)['rows'] as unknown[]).length, 2);
    assert.match(
      readFileSync(join(dir, DVS_CONNECTOR_REGISTRY_FILE), 'utf8'),
      /"tenant":"acme"/,
    );
    await local.close();
    local = null;

    restarted = await startIn(dir, { requestTimeoutMs: 2000, policyMatrix });
    const restoredBravo = await call(restarted.base, 'GET', '/control/connectors', undefined, {
      'x-nova-tenant': 'bravo',
    });
    assert.deepEqual(
      (resultsOf(restoredBravo)['connectors'] as Record<string, unknown>[]).map((entry) => entry['id']),
      ['shared-orders'],
    );
    const restoredAcme = await call(restarted.base, 'GET', '/control/connectors', undefined, {
      'x-nova-tenant': 'acme',
    });
    assert.deepEqual(
      (resultsOf(restoredAcme)['connectors'] as Record<string, unknown>[]).map((entry) => entry['id']),
      ['acme-orders', 'shared-orders'],
    );
    const restoredPolicy = await call(
      restarted.base,
      'GET',
      '/control/connectors/shared-orders/policy',
      undefined,
      { 'x-nova-tenant': 'bravo' },
    );
    assert.equal(resultsOf(restoredPolicy)['pullApproval'], 'required');
    assert.deepEqual(resultsOf(restoredPolicy)['matchedRule'], { tenant: '*', kind: 'novadb' });
    const restoredScopedPull = await call(
      restarted.base,
      'POST',
      '/control/connectors/acme-orders/pull',
      { table: 'orders' },
      { 'x-nova-tenant': 'acme', 'x-novadb-principal': 'alice' },
    );
    assert.equal(restoredScopedPull.status, 200);
    assert.equal((resultsOf(restoredScopedPull)['rows'] as unknown[]).length, 2);
  } finally {
    if (local !== null) await local.close();
    if (restarted !== null) await restarted.close();
    await peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
