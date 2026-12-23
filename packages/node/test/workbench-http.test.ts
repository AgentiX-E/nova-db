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

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-http-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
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

test('workbench HTTP gateway serves capabilities, charts, data refs, views, adapters, UI and SSE', async () => {
  const ts = await start();
  try {
    const caps = await call(ts.base, 'GET', '/capabilities');
    assert.equal(caps.status, 200);
    const capResults = asRecord(assertEnvelope(caps).results);
    assert.ok((capResults.capabilities as string[]).includes('workbench'));

    const workbenchCaps = await call(ts.base, 'GET', '/workbench/capabilities');
    assert.equal(workbenchCaps.status, 200);
    const capsResults = asRecord(assertEnvelope(workbenchCaps).results);
    assert.deepEqual(capsResults.supportedMajors, [1]);
    assert.deepEqual(capsResults.offered, ['render.a11y', 'render.layout', 'render.window']);
    assert.deepEqual(capsResults.coreCapabilities, [
      'render.actions',
      'render.window',
      'render.layout',
      'render.a11y',
    ]);
    assert.equal((capsResults.renderers as unknown[]).length, 4);
    assert.equal(asRecord(capsResults.contract).name, 'novadb.workbench.view');

    const renderers = await call(ts.base, 'GET', '/workbench/renderers');
    assert.equal(renderers.status, 200);
    assert.equal((asRecord(assertEnvelope(renderers).results).renderers as unknown[]).length, 4);
    assertProblem(
      await call(ts.base, 'POST', '/workbench/renderers', { name: 'third-party' }),
      403,
      'E_THIRD_PARTY_RENDERER_DISABLED',
    );

    const contract = await call(ts.base, 'GET', '/workbench/charts/contract');
    assert.equal(contract.status, 200);
    const contractResults = asRecord(assertEnvelope(contract).results);
    assert.equal(contractResults.hostContractDigest, 'aeedf9e7');
    assert.equal(contractResults.marks, 22);
    assert.equal(contractResults.presentedFrom, 'server');

    const adapters = await call(ts.base, 'GET', '/workbench/adapters');
    assert.equal(adapters.status, 200);
    assert.deepEqual(
      (asRecord(assertEnvelope(adapters).results).adapters as Record<string, unknown>[]).map(
        (adapter) => adapter.name,
      ),
      ['json', 'openui'],
    );

    const manifest = await call(ts.base, 'GET', '/workbench/ui/manifest');
    assert.equal(manifest.status, 200);
    const manifestResults = asRecord(assertEnvelope(manifest).results);
    assert.deepEqual(manifestResults.omitted, ['chart-server']);
    assert.equal((manifestResults.renderers as unknown[]).length, 3);

    await seedSales(ts.base);

    const compiled = await call(ts.base, 'POST', '/workbench/charts/compile', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    assert.equal(compiled.status, 200);
    const compiledResults = asRecord(assertEnvelope(compiled).results);
    assert.equal(compiledResults.numericProps, 0);
    const view = asRecord(compiledResults.view);
    const queryRef = String(asRecord(view.payload).queryRef);
    const viewId = String(view.viewId);
    assert.match(viewId, /^view-chart-board-[0-9a-f]{12}$/);

    assertProblem(
      await call(ts.base, 'POST', '/workbench/charts/compile', {
        question: 'Revenue by region',
        query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
        sql: 'SELECT 1',
      }),
      422,
      'E_VIEW_GUARD_REJECTED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/charts/compile', { question: '', query: {} }),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/charts/compile', {
        question: 'Revenue',
        query: { lang: 'sql', tables: ['sales'], text: "SELECT region, revenue FROM sales WHERE region = 'missing'" },
      }),
      422,
      'E_VIEW_EMPTY_RESULT',
    );

    const data = await call(ts.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}`);
    assert.equal(data.status, 200);
    const dataResults = asRecord(assertEnvelope(data).results);
    assert.equal(dataResults.rowCount, 3);
    assert.deepEqual(dataResults.columns, ['region', 'revenue']);
    const sortedData = await call(
      ts.base,
      'GET',
      `/workbench/data/${encodeURIComponent(queryRef)}?sort=revenue&order=desc`,
    );
    assert.equal(sortedData.status, 200);
    const sortedResults = asRecord(assertEnvelope(sortedData).results);
    assert.deepEqual(sortedResults.sort, { column: 'revenue', order: 'desc' });
    assert.deepEqual(
      (sortedResults.rows as Record<string, unknown>[]).map((row) => row.region),
      ['East', 'West', 'North'],
    );
    const ascData = await call(ts.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}?sort=region`);
    assert.equal(ascData.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(ascData).results).sort, { column: 'region', order: 'asc' });
    assertProblem(
      await call(ts.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}?order=asc`),
      409,
      'E_DATA_SORT_MALFORMED',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}?sort=`),
      409,
      'E_DATA_SORT_MALFORMED',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}?sort=revenue&order=up`),
      409,
      'E_DATA_SORT_MALFORMED',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}?sort=missing`),
      409,
      'E_DATA_SORT_UNKNOWN_COLUMN',
    );
    assertProblem(await call(ts.base, 'GET', '/workbench/data/query:missing'), 404, 'E_NOT_FOUND');
    assertProblem(await call(ts.base, 'GET', `/workbench/data/${encodeURIComponent(queryRef)}?x=1`), 400, 'E_VALIDATION_FAILED');

    const list = await call(ts.base, 'GET', '/workbench/views');
    assert.equal(list.status, 200);
    const views = asRecord(assertEnvelope(list).results).views as Record<string, unknown>[];
    assert.equal(views.length, 1);
    assert.equal(views[0]?.viewId, viewId);
    assert.equal(views[0]?.kind, 'chart.board');
    assertProblem(await call(ts.base, 'GET', '/workbench/views?extra=1'), 400, 'E_VALIDATION_FAILED');

    const read = await call(ts.base, 'GET', `/workbench/views/${viewId}?require=render.a11y&mode=strict`, undefined, {
      'x-novadb-roles': ' analyst , applicant ',
    });
    assert.equal(read.status, 200);
    const readResults = asRecord(assertEnvelope(read).results);
    assert.equal(readResults.renderer, 'chart-board');
    assert.deepEqual(readResults.redactions, { fields: [], rowsRemoved: 0 });
    assert.equal('degraded' in readResults, false);
    assert.equal(asRecord(readResults.view).acl, undefined);

    const degraded = await call(ts.base, 'GET', `/workbench/views/${viewId}?require=render.actions&mode=degrade`);
    assert.equal(degraded.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(degraded).results).degraded, {
      unsatisfied: ['render.actions'],
      considered: 2,
    });
    const preferred = await call(
      ts.base,
      'GET',
      `/workbench/views/${viewId}?require=render.window&prefer=render.a11y`,
    );
    assert.equal(preferred.status, 200);
    assert.equal(asRecord(assertEnvelope(preferred).results).renderer, 'chart-board');
    assertProblem(
      await call(ts.base, 'GET', `/workbench/views/${viewId}?require=render.actions`),
      409,
      'E_RENDER_CAPABILITY_UNSATISFIED',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/views/${viewId}?mode=loose`),
      409,
      'E_RENDER_CAPABILITY_MALFORMED',
    );
    assertProblem(
      await call(ts.base, 'GET', `/workbench/views/${viewId}?bogus=1`),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(await call(ts.base, 'GET', '/workbench/views/view-missing'), 404, 'E_VIEW_NOT_FOUND');

    const jsonCompiled = await call(ts.base, 'POST', '/workbench/compile', { viewId, adapter: 'json' });
    assert.equal(jsonCompiled.status, 200);
    const jsonResults = asRecord(assertEnvelope(jsonCompiled).results);
    assert.equal(jsonResults.adapter, 'json');
    assert.equal(asRecord(jsonResults.program).viewId, viewId);
    const openUiCompiled = await call(ts.base, 'POST', '/workbench/compile', { viewId, adapter: 'openui' });
    assert.equal(openUiCompiled.status, 200);
    assert.match(
      String(asRecord(assertEnvelope(openUiCompiled).results).program),
      /^root = Nl2Chart\("query:[0-9a-f]{16}", "Revenue by region"\)$/,
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/compile', { viewId, adapter: 'svg' }),
      409,
      'E_ADAPTER_UNSUPPORTED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/compile', { viewId, adapter: 'json', extra: true }),
      422,
      'E_VIEW_BAD_INPUT',
    );

    const stream = await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}`, undefined, {
      'x-novadb-roles': 'analyst',
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(stream.headers.get('cache-control'), 'no-store');
    const events = parseSseFrames(stream.text);
    assert.equal(events[0]?.type, 'RUN_STARTED');
    assert.equal(events.at(-1)?.type, 'RUN_FINISHED');
    assert.deepEqual(events.map((event) => event.seq), events.map((_event, index) => index + 1));
    const snapshotView = asRecord(asRecord(asRecord(events[2]?.snapshot).view));
    assert.equal('acl' in snapshotView, false);
    assert.equal(snapshotView.viewId, viewId);
    assertProblem(await call(ts.base, 'GET', '/workbench/stream'), 422, 'E_VIEW_BAD_INPUT');
    assertProblem(await call(ts.base, 'GET', '/workbench/stream?viewId=missing'), 404, 'E_VIEW_NOT_FOUND');
    assertProblem(await call(ts.base, 'GET', `/workbench/stream?viewId=${viewId}&x=1`), 400, 'E_VALIDATION_FAILED');

    const transcript = await call(ts.base, 'GET', `/workbench/transcript?viewId=${viewId}`, undefined, {
      'x-novadb-roles': 'analyst',
    });
    assert.equal(transcript.status, 200);
    assert.match(transcript.headers.get('content-type') ?? '', /^text\/markdown/);
    assert.equal(transcript.headers.get('cache-control'), 'no-store');
    assert.match(
      transcript.headers.get('content-disposition') ?? '',
      /^attachment; filename="workbench-transcript-[A-Za-z0-9._-]+\.md"$/,
    );
    assert.ok(transcript.text.includes(`- View: ${viewId}\n`));
    assert.ok(transcript.text.includes('## Transcript\n\nRendered chart.board with'));
    assert.equal(transcript.text.includes('"acl"'), false);
    assertProblem(await call(ts.base, 'GET', '/workbench/transcript'), 422, 'E_VIEW_BAD_INPUT');
    assertProblem(await call(ts.base, 'GET', '/workbench/transcript?viewId=missing'), 404, 'E_VIEW_NOT_FOUND');
    assertProblem(
      await call(ts.base, 'GET', `/workbench/transcript?viewId=${viewId}&x=1`),
      400,
      'E_VALIDATION_FAILED',
    );

    const stored = await call(ts.base, 'POST', '/workbench/views', {
      viewId: 'view:colon',
      kind: 'chart.board',
      payload: { queryRef: 'query:colon', alt: 'width' },
    });
    assert.equal(stored.status, 201);
    const colonTranscript = await call(ts.base, 'GET', '/workbench/transcript?viewId=view%3Acolon');
    assert.equal(colonTranscript.status, 200);
    assert.equal(
      colonTranscript.headers.get('content-disposition'),
      'attachment; filename="workbench-transcript-view_colon.md"',
    );

    const html = await call(ts.base, 'GET', '/workbench/ui/');
    assert.equal(html.status, 200);
    assert.match(html.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(html.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(html.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(html.headers.get('cache-control'), 'no-store');
    assert.match(html.text, /NovaDB Workbench/);
    const noSlash = await call(ts.base, 'GET', '/workbench/ui');
    assert.equal(noSlash.status, 200);
    assert.equal(noSlash.text, html.text);
    assert.match((await call(ts.base, 'GET', '/workbench/ui/renderers.mjs')).text, /renderChartBoard/);
    assert.match((await call(ts.base, 'GET', '/workbench/ui/renderers.mjs')).text, /renderLayoutBoard/);
    assert.match((await call(ts.base, 'GET', '/workbench/ui/app.mjs')).headers.get('content-type') ?? '', /javascript/);
    assert.match((await call(ts.base, 'GET', '/workbench/ui/style.css')).headers.get('content-type') ?? '', /text\/css/);
    assertProblem(await call(ts.base, 'GET', '/workbench/ui/missing.js'), 404, 'E_NOT_FOUND');
    assertProblem(await call(ts.base, 'POST', '/workbench/ui/'), 405, 'E_METHOD_NOT_ALLOWED');
  } finally {
    await ts.close();
  }
});

test('workbench routes enforce bearer auth while browser assets stay public', async () => {
  const ts = await start({ auth: { mode: 'bearer', tokens: ['root@platform:workbench-token'] } });
  try {
    assertProblem(await call(ts.base, 'GET', '/workbench/capabilities'), 401, 'E_UNAUTHORIZED');
    assertProblem(await call(ts.base, 'GET', '/workbench/ui/manifest'), 401, 'E_UNAUTHORIZED');
    const authed = await call(ts.base, 'GET', '/workbench/capabilities', undefined, {
      authorization: 'Bearer workbench-token',
    });
    assert.equal(authed.status, 200);
    const manifest = await call(ts.base, 'GET', '/workbench/ui/manifest', undefined, {
      authorization: 'Bearer workbench-token',
    });
    assert.equal(manifest.status, 200);

    const asset = await call(ts.base, 'GET', '/workbench/ui/app.mjs');
    assert.equal(asset.status, 200);
    assert.match(asset.text, /\/workbench\/charts\/compile/);
    assertProblem(await call(ts.base, 'POST', '/workbench/ui/app.mjs'), 405, 'E_METHOD_NOT_ALLOWED');

    const ghost = await call(ts.base, 'GET', '/workbench/capabilities', undefined, {
      authorization: 'Bearer workbench-token',
      'x-nova-tenant': 'ghost',
    });
    assertProblem(ghost, 404, 'E_TENANT_NOT_FOUND');
  } finally {
    await ts.close();
  }
});

test('workbench HTTP deletes views and evicts cached result sets while preserving shared references', async () => {
  const ts = await start();
  try {
    await seedSales(ts.base);
    const compiled = await call(ts.base, 'POST', '/workbench/charts/compile', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    assert.equal(compiled.status, 200);
    const view = asRecord(asRecord(assertEnvelope(compiled).results).view);
    const viewId = String(view.viewId);
    const queryRef = String(asRecord(view.payload).queryRef);

    assertProblem(
      await call(ts.base, 'DELETE', `/workbench/views/${viewId}?force=true`),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(await call(ts.base, 'DELETE', `/workbench/data/${queryRef}?x=1`), 400, 'E_VALIDATION_FAILED');
    assertProblem(await call(ts.base, 'DELETE', '/workbench/views/missing'), 404, 'E_VIEW_NOT_FOUND');
    assertProblem(await call(ts.base, 'DELETE', '/workbench/data/missing'), 404, 'E_NOT_FOUND');

    const layout = await call(ts.base, 'POST', '/workbench/layouts', {
      views: [{ viewId, region: 'main', weight: 1 }],
    });
    assert.equal(layout.status, 201);
    const layoutId = String(asRecord(assertEnvelope(layout).results).viewId);

    const deletedChart = await call(ts.base, 'DELETE', `/workbench/views/${viewId}`);
    assert.equal(deletedChart.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(deletedChart).results), {
      removed: viewId,
      evictedQueryRefs: [],
    });
    assertProblem(await call(ts.base, 'GET', `/workbench/views/${viewId}`), 404, 'E_VIEW_NOT_FOUND');
    assert.equal((await call(ts.base, 'GET', `/workbench/data/${queryRef}`)).status, 200);

    const deletedLayout = await call(ts.base, 'DELETE', `/workbench/views/${layoutId}`);
    assert.equal(deletedLayout.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(deletedLayout).results), {
      removed: layoutId,
      evictedQueryRefs: [queryRef],
    });
    assertProblem(await call(ts.base, 'GET', `/workbench/data/${queryRef}`), 404, 'E_NOT_FOUND');

    const recompiled = await call(ts.base, 'POST', '/workbench/charts/compile', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    assert.equal(recompiled.status, 200);
    const recompiledView = asRecord(asRecord(assertEnvelope(recompiled).results).view);
    const recompiledRef = String(asRecord(recompiledView.payload).queryRef);
    const evicted = await call(ts.base, 'DELETE', `/workbench/data/${recompiledRef}`);
    assert.equal(evicted.status, 200);
    assert.deepEqual(asRecord(assertEnvelope(evicted).results), { evicted: recompiledRef, rows: 3 });
    assertProblem(await call(ts.base, 'GET', `/workbench/data/${recompiledRef}`), 404, 'E_NOT_FOUND');
  } finally {
    await ts.close();
  }
});
