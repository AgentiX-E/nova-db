import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { parseSseFrames } from '@agentix-e/novadb-extension-workbench';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
  text: string;
}

const SESSION_WORKBENCH = {
  link: {
    maxHops: 2,
    channels: [
      { channel: 'selection.class', type: 'id' },
      { channel: 'filter.region', type: 'filter' },
    ],
  },
  transports: { offered: ['sse', 'long-poll', 'websocket'], accept: [], require: [], mode: 'strict' },
  audit: { enabled: true },
};

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-session-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: SESSION_WORKBENCH,
    ...overrides,
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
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
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0 && (response.headers.get('content-type') ?? '').includes('json')) {
    json = JSON.parse(text) as Record<string, unknown>;
  } else if (text.length > 0 && text.startsWith('{')) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, headers: response.headers, json, text };
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertEnvelope(result: HttpResult): Record<string, unknown> {
  const body = asRecord(result.json);
  assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return body;
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status);
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  const body = asRecord(result.json);
  assert.equal(body.code, code);
  return body;
}

async function seedSales(base: string): Promise<void> {
  const created = await call(base, 'POST', '/tables', {
    tableName: 'sales',
    key: { partitionKey: 'region' },
  });
  assert.equal(created.status, 202);
  for (const [region, revenue] of [
    ['East', 120],
    ['West', 80],
    ['North', 60],
  ] as const) {
    const put = await call(base, 'PUT', `/tables/sales/items/${region}`, { region, revenue });
    assert.equal(put.status, 200);
  }
}

async function compileBoard(base: string): Promise<{ viewId: string; queryRef: string }> {
  await seedSales(base);
  const compiled = await call(base, 'POST', '/workbench/charts/compile', {
    question: 'Revenue by region',
    query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
  });
  assert.equal(compiled.status, 200);
  const results = asRecord(assertEnvelope(compiled).results);
  const view = asRecord(results.view);
  return { viewId: String(view.viewId), queryRef: String(asRecord(view.payload).queryRef) };
}

test('workbench transports negotiate capabilities over HTTP with distinct failure codes', async () => {
  const ts = await start();
  try {
    const defaults = await call(ts.base, 'GET', '/workbench/transports');
    assert.equal(defaults.status, 200);
    const defaultResults = asRecord(assertEnvelope(defaults).results);
    assert.equal(asRecord(defaultResults.transport).name, 'sse');
    assert.equal(defaultResults.considered, 3);
    assert.equal('degraded' in defaultResults, false);
    const catalog = asRecord(defaultResults.catalog);
    assert.deepEqual(catalog.eventFamilies, ['core', 'extension']);
    assert.equal((catalog.transports as unknown[]).length, 3);
    assert.ok((catalog.offered as string[]).includes('transport.resume'));

    const chosen = await call(
      ts.base,
      'GET',
      '/workbench/transports?accept=long-poll&require=transport.proxy&prefer=transport.proxy',
    );
    assert.equal(chosen.status, 200);
    const chosenResults = asRecord(assertEnvelope(chosen).results);
    assert.equal(asRecord(chosenResults.transport).name, 'long-poll');
    assert.equal(chosenResults.considered, 1);

    const degraded = await call(
      ts.base,
      'GET',
      '/workbench/transports?accept=websocket&require=transport.resume&mode=degrade',
    );
    assert.equal(degraded.status, 200);
    const degradedResults = asRecord(assertEnvelope(degraded).results);
    assert.equal(asRecord(degradedResults.transport).name, 'websocket');
    assert.deepEqual(degradedResults.degraded, { unsatisfied: ['transport.resume'], considered: 1 });

    assertProblem(
      await call(ts.base, 'GET', '/workbench/transports?accept=websocket&require=transport.resume'),
      409,
      'E_TRANSPORT_CAPABILITY_UNSATISFIED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/transports?accept=bogus'),
      409,
      'E_TRANSPORT_UNKNOWN',
    );
    assertProblem(await call(ts.base, 'GET', '/workbench/transports?mode=loose'), 409, 'E_TRANSPORT_MALFORMED');
    assertProblem(await call(ts.base, 'GET', '/workbench/transports?x=1'), 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
  }
});

test('workbench link endpoints publish typed values, rebase epochs and isolate tenants', async () => {
  const ts = await start();
  try {
    const initial = await call(ts.base, 'GET', '/workbench/link');
    assert.equal(initial.status, 200);
    const initialResults = asRecord(assertEnvelope(initial).results);
    assert.deepEqual(initialResults, {
      epoch: 0,
      seq: 0,
      channels: [
        { channel: 'filter.region', type: 'filter', value: null },
        { channel: 'selection.class', type: 'id', value: null },
      ],
    });

    const published = await call(ts.base, 'POST', '/workbench/link', {
      channel: 'selection.class',
      value: 'cust-1',
      viewId: 'view-a',
    });
    assert.equal(published.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(published).results), {
      seq: 1,
      channel: 'selection.class',
      value: 'cust-1',
      delivered: [],
      skipped: [],
      errors: [],
    });
    const filtered = await call(ts.base, 'POST', '/workbench/link', {
      channel: 'filter.region',
      value: { tier: 'gold', region: 'east' },
      viewId: 'view-b',
    });
    assert.equal(filtered.status, 200);
    const filteredResults = asRecord(assertEnvelope(filtered).results);
    assert.deepEqual(filteredResults.value, { region: 'east', tier: 'gold' });
    assert.equal(filteredResults.seq, 2);

    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', {
        channel: 'filter.region',
        value: { tier: null },
        viewId: 'view-b',
      }),
      409,
      'E_LINK_TYPE_MISMATCH',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', { channel: 'missing.channel', value: 1, viewId: 'v' }),
      409,
      'E_LINK_UNKNOWN_CHANNEL',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', { channel: 'selection.class', viewId: 'v' }),
      409,
      'E_LINK_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', {
        channel: 'selection.class',
        value: 'x',
        viewId: 'v',
        extra: true,
      }),
      409,
      'E_LINK_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', { channel: 'selection.class', value: 'x', viewId: '' }),
      409,
      'E_LINK_BAD_INPUT',
    );
    assertProblem(await call(ts.base, 'POST', '/workbench/link', []), 409, 'E_LINK_BAD_INPUT');
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', {
        channel: 'selection.class',
        value: 'x',
        viewId: 'v',
        epoch: -1,
      }),
      409,
      'E_LINK_STALE_EPOCH',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', {
        channel: 'selection.class',
        value: 'x',
        viewId: 'v',
        epoch: 1,
      }),
      409,
      'E_LINK_EPOCH_AHEAD',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', {
        channel: 'selection.class',
        value: 'x',
        viewId: 'v',
        epoch: 1.5,
      }),
      409,
      'E_LINK_BAD_INPUT',
    );

    const rebased = await call(ts.base, 'POST', '/workbench/link/rebase', { epoch: 2 });
    assert.equal(rebased.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(rebased).results), {
      from: 0,
      epoch: 2,
      cleared: ['filter.region', 'selection.class'],
      seq: 2,
    });
    const afterRebase = asRecord(assertEnvelope(await call(ts.base, 'GET', '/workbench/link')).results);
    assert.equal(afterRebase.epoch, 2);
    assert.equal(afterRebase.seq, 2);
    assert.deepEqual(
      (afterRebase.channels as Record<string, unknown>[]).map((channel) => channel.value),
      [null, null],
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link/rebase', { epoch: 2 }),
      409,
      'E_LINK_STALE_EPOCH',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link/rebase', { epoch: 3, extra: true }),
      409,
      'E_LINK_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link/rebase', { epoch: '2' }),
      409,
      'E_LINK_BAD_INPUT',
    );
    assertProblem(await call(ts.base, 'POST', '/workbench/link/rebase', []), 409, 'E_LINK_BAD_INPUT');
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', {
        channel: 'selection.class',
        value: 'x',
        viewId: 'v',
        epoch: 1,
      }),
      409,
      'E_LINK_STALE_EPOCH',
    );

    const tenant = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'tenant-b',
      displayName: 'Tenant B',
      quota: { concurrency: 8, rows: 1000, bytes: 1_048_576 },
    });
    assert.equal(tenant.status, 201);
    const isolated = await call(ts.base, 'GET', '/workbench/link', undefined, { 'x-nova-tenant': 'tenant-b' });
    assert.equal(isolated.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(isolated).results), { epoch: 0, seq: 0, channels: [
      { channel: 'filter.region', type: 'filter', value: null },
      { channel: 'selection.class', type: 'id', value: null },
    ] });
  } finally {
    await ts.close();
  }
});

test('workbench audit logs stream digests and replay recomputes them over HTTP', async () => {
  const ts = await start();
  try {
    const empty = await call(ts.base, 'GET', '/workbench/audit');
    assert.equal(empty.status, 200);
    const emptyResults = asRecord(assertEnvelope(empty).results);
    assert.equal(emptyResults.sessionId, 'session-default');
    assert.equal(emptyResults.length, 0);
    assert.equal(emptyResults.head, '0'.repeat(64));
    assert.deepEqual(emptyResults.verification, { ok: true });
    assert.deepEqual(emptyResults.entries, []);

    const { viewId, queryRef } = await compileBoard(ts.base);
    const stream = await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}`);
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get('x-workbench-transport'), 'sse');
    const events = parseSseFrames(stream.text);
    assert.equal(events.length, 8);
    assert.match(stream.text, /^id: 1\nevent: RUN_STARTED\ndata: /);

    const audited = await call(ts.base, 'GET', '/workbench/audit');
    const auditResults = asRecord(assertEnvelope(audited).results);
    assert.equal(auditResults.length, 1);
    assert.deepEqual(auditResults.verification, { ok: true });
    const entry = asRecord((auditResults.entries as Record<string, unknown>[])[0]);
    assert.equal(entry.seq, 1);
    assert.equal(entry.tick, 0);
    assert.equal(entry.op, 'view.stream');
    assert.equal(entry.target, viewId);
    assert.deepEqual(entry.roles, []);
    assert.equal(entry.prev, '0'.repeat(64));
    assert.match(String(entry.digest), /^[0-9a-f]{64}$/);
    assert.match(String(entry.hash), /^[0-9a-f]{64}$/);
    assert.equal(auditResults.head, entry.hash);

    const replay = await call(ts.base, 'POST', '/workbench/replay');
    assert.equal(replay.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(replay).results), {
      ok: true,
      applied: 1,
      trail: [{ seq: 1, tick: 0, op: 'view.stream', target: viewId, digest: entry.digest }],
      head: entry.hash,
    });

    const withRoles = await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}`, undefined, {
      'x-novadb-roles': 'analyst, auditor',
    });
    assert.equal(withRoles.status, 200);
    const rolesAudit = asRecord(assertEnvelope(await call(ts.base, 'GET', '/workbench/audit')).results);
    assert.equal(rolesAudit.length, 2);
    assert.deepEqual((rolesAudit.entries as Record<string, unknown>[])[1]?.roles, ['analyst', 'auditor']);
    const replayTwo = await call(ts.base, 'POST', '/workbench/replay');
    assert.equal(asRecord(assertEnvelope(replayTwo).results).applied, 2);

    const frames = stream.text.split('\n\n');
    const resumed = await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}`, undefined, {
      'last-event-id': '3',
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.text, frames.slice(3).join('\n\n'));
    assert.deepEqual(parseSseFrames(resumed.text).map((event) => event.seq), [4, 5, 6, 7, 8]);
    for (const marker of ['0', 'abc', '99']) {
      assertProblem(
        await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}`, undefined, { 'last-event-id': marker }),
        409,
        'E_RESUME_UNAVAILABLE',
      );
    }

    assertProblem(
      await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}&transport=websocket`),
      409,
      'E_TRANSPORT_NOT_ACCEPTABLE',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}&transport=bogus`),
      409,
      'E_TRANSPORT_UNKNOWN',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}&mode=loose`),
      409,
      'E_TRANSPORT_MALFORMED',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}&accept=websocket&require=transport.resume`),
      409,
      'E_TRANSPORT_CAPABILITY_UNSATISFIED',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}&x=1`),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(await call(ts.base, 'GET', '/workbench/audit?x=1'), 400, 'E_VALIDATION_FAILED');

    const tenant = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'tenant-b',
      displayName: 'Tenant B',
      quota: { concurrency: 8, rows: 1000, bytes: 1_048_576 },
    });
    assert.equal(tenant.status, 201);
    const otherAudit = asRecord(
      assertEnvelope(await call(ts.base, 'GET', '/workbench/audit', undefined, { 'x-nova-tenant': 'tenant-b' }))
        .results,
    );
    assert.equal(otherAudit.sessionId, 'session-tenant-b');
    assert.equal(otherAudit.length, 0);
    const otherReplay = await call(ts.base, 'POST', '/workbench/replay', undefined, {
      'x-nova-tenant': 'tenant-b',
    });
    assert.deepEqual(asRecord(assertEnvelope(otherReplay).results), {
      ok: true,
      applied: 0,
      trail: [],
      head: '0'.repeat(64),
    });

    const data = await call(ts.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}`);
    assert.equal(data.status, 200);
  } finally {
    await ts.close();
  }
});

test('workbench session defaults keep audit routes hidden and transports deployment-scoped', async () => {
  const ts = await start({ workbench: undefined });
  try {
    assertProblem(await call(ts.base, 'GET', '/workbench/audit'), 404, 'E_NOT_FOUND');
    assertProblem(await call(ts.base, 'POST', '/workbench/replay'), 404, 'E_NOT_FOUND');

    const link = await call(ts.base, 'GET', '/workbench/link');
    assert.equal(link.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(link).results), { epoch: 0, seq: 0, channels: [] });
    assertProblem(
      await call(ts.base, 'POST', '/workbench/link', { channel: 'selection.class', value: 'x', viewId: 'v' }),
      409,
      'E_LINK_UNKNOWN_CHANNEL',
    );

    const transports = await call(ts.base, 'GET', '/workbench/transports');
    assert.equal(transports.status, 200);
    const results = asRecord(assertEnvelope(transports).results);
    assert.equal(asRecord(results.transport).name, 'sse');
    assert.equal(results.considered, 2);
    assertProblem(
      await call(ts.base, 'GET', '/workbench/transports?accept=websocket'),
      409,
      'E_TRANSPORT_UNKNOWN',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/transports?require=transport.bidirectional'),
      409,
      'E_TRANSPORT_CAPABILITY_UNSATISFIED',
    );
  } finally {
    await ts.close();
  }
});
