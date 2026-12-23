import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { parseSseFrames } from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  readonly dir: string;
  close(): Promise<void>;
}

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-openui-stream-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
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
): Promise<{ readonly status: number; readonly code: unknown }> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const payload = (await response.json()) as { code?: unknown };
  return { status: response.status, code: payload.code };
}

async function apiResults(base: string, method: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.ok(response.status === 200 || response.status === 201, `unexpected status ${response.status} for ${path}`);
  const parsed = (await response.json()) as { results?: Record<string, unknown> };
  return parsed.results ?? {};
}

async function seedSales(base: string): Promise<void> {
  assert.equal((await call(base, 'POST', '/tables', { tableName: 'sales', key: { partitionKey: 'region' } })).status, 202);
  for (const [region, revenue] of [
    ['East', 120],
    ['West', 80],
    ['North', 60],
  ] as const) {
    assert.equal((await call(base, 'PUT', `/tables/sales/items/${region}`, { region, revenue })).status, 200);
  }
}

async function compileChart(base: string): Promise<{ readonly viewId: string; readonly program: string }> {
  const compiled = await apiResults(base, 'POST', '/workbench/charts/compile', {
    question: 'Revenue by region',
    title: 'Regional revenue',
    query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
  });
  const view = compiled.view as { viewId: string };
  const preview = await apiResults(base, 'POST', '/workbench/compile', { viewId: view.viewId, adapter: 'openui' });
  return { viewId: view.viewId, program: String(preview.program) };
}

function resolveBrowser(): string {
  const configured = process.env.NOVADB_CHROME_PATH;
  const candidates: string[] = [
    ...(configured === undefined || configured.length === 0 ? [] : [configured]),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error('no Chromium-compatible browser executable is available for OpenUI stream tests');
  }
  return found;
}

const HOST_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>OpenUI React host</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/__host/openui-react.mjs"></script>
</body>
</html>`;

const HOST_SCRIPT = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createLibrary, defineComponent, Renderer } from '@openuidev/react-lang';
import { z } from 'zod/v4';

const state = {
  updates: 0,
  sawStreaming: false,
  done: false,
  assembled: '',
  errors: [],
  parseCount: 0,
  lastParse: null,
};
window.__openuiHost = state;
const tenantHeaders = { 'x-nova-tenant': 'default' };

const Nl2Chart = defineComponent({
  name: 'Nl2Chart',
  description: 'Draw a chart from a cached query result set.',
  props: z.object({ queryRef: z.string(), alt: z.string(), title: z.string().optional() }),
  component: ({ props }) => {
    const [payload, setPayload] = useState(null);
    const [loadError, setLoadError] = useState(null);
    useEffect(() => {
      let active = true;
      fetch('/workbench/data/' + encodeURIComponent(props.queryRef), { headers: tenantHeaders })
        .then(async (response) => {
          const body = await response.json();
          if (!active) return;
          if (!response.ok) setLoadError(body && typeof body.code === 'string' ? body.code : 'data failed');
          else setPayload(body.results);
        })
        .catch((error) => {
          if (active) setLoadError(String(error));
        });
      return () => {
        active = false;
      };
    }, [props.queryRef]);
    const heading = typeof props.title === 'string' && props.title.length > 0 ? props.title : props.alt;
    const children = [React.createElement('h1', { key: 'heading' }, heading)];
    if (loadError !== null) {
      children.push(React.createElement('p', { key: 'error', role: 'alert' }, loadError));
    }
    if (payload !== null) {
      const rows = payload.rows;
      const columns = payload.columns;
      const category = columns[0];
      const measure =
        columns.find((name) => name !== category && typeof (rows[0] || {})[name] === 'number') ||
        columns.find((name) => name !== category);
      const values = rows.map((row) => Math.abs(Number(row[measure]) || 0));
      const max = Math.max(1, ...values);
      children.push(
        React.createElement(
          'figure',
          { key: 'figure' },
          React.createElement('figcaption', null, props.alt),
          React.createElement(
            'ul',
            { 'data-openui-chart': 'bars' },
            rows.map((row) => {
              const value = Math.abs(Number(row[measure]) || 0);
              return React.createElement(
                'li',
                {
                  key: String(row[category]),
                  'data-category': String(row[category]),
                  'data-value': String(row[measure]),
                  'data-bar': String(Math.round((value / max) * 100)),
                },
                String(row[category]) + ': ' + String(row[measure]),
              );
            }),
          ),
          React.createElement(
            'table',
            null,
            React.createElement(
              'tbody',
              null,
              React.createElement(
                'tr',
                null,
                columns.map((name) => React.createElement('th', { key: name, scope: 'col' }, String(name))),
              ),
              rows.map((row, index) =>
                React.createElement(
                  'tr',
                  { key: index },
                  columns.map((name) => React.createElement('td', { key: name }, String(row[name]))),
                ),
              ),
            ),
          ),
        ),
      );
    }
    return React.createElement(
      'section',
      { 'data-openui-component': 'Nl2Chart', 'data-query-ref': props.queryRef },
      ...children,
    );
  },
});
const library = createLibrary({ components: [Nl2Chart], root: 'Nl2Chart' });

function App() {
  const [response, setResponse] = useState('');
  const [streaming, setStreaming] = useState(true);
  const [status, setStatus] = useState('pending');
  const [errorCode, setErrorCode] = useState(null);
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const viewId = new URLSearchParams(location.search).get('viewId') || '';
      try {
        const response = await fetch(
          '/workbench/compile/stream?viewId=' + encodeURIComponent(viewId) + '&adapter=openui',
          { headers: tenantHeaders },
        );
        if (!response.ok) {
          const body = await response.json();
          if (!cancelled) {
            setErrorCode(body && typeof body.code === 'string' ? body.code : 'E_COMPILE_STREAM_FAILED');
            setStatus('error');
            setStreaming(false);
          }
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let assembled = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (;;) {
            const boundary = buffer.indexOf('\\n\\n');
            if (boundary < 0) break;
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            let data = null;
            for (const line of frame.split('\\n')) {
              if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
            }
            if (data && data.type === 'TEXT_MESSAGE_CONTENT' && typeof data.delta === 'string') {
              assembled += data.delta;
              state.assembled = assembled;
              state.updates += 1;
              if (!cancelled) setResponse(assembled);
            }
          }
        }
        if (!cancelled) {
          state.done = true;
          setStreaming(false);
          setStatus('ready');
        }
      } catch (error) {
        if (!cancelled) {
          state.failure = String(error);
          setErrorCode('E_COMPILE_STREAM_FAILED');
          setStatus('error');
          setStreaming(false);
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, []);
  if (streaming) state.sawStreaming = true;
  if (errorCode !== null) {
    return React.createElement(
      'div',
      { id: 'openui-react-host', 'data-openui-react': 'error', 'data-streaming': 'false' },
      errorCode,
    );
  }
  return React.createElement(
    'div',
    {
      id: 'openui-react-host',
      'data-openui-react': status,
      'data-streaming': streaming ? 'true' : 'false',
      'data-updates': String(state.updates),
    },
    React.createElement(Renderer, {
      response,
      library,
      isStreaming: streaming,
      onError: (errors) => {
        state.errors = errors.map((error) => String(error));
      },
      onParseResult: (result) => {
        state.parseCount += 1;
        state.lastParse =
          result === null
            ? null
            : {
                root: result.root && result.root.typeName ? result.root.typeName : null,
                statements: result.meta && typeof result.meta.statementCount === 'number' ? result.meta.statementCount : 0,
                errors: result.meta && Array.isArray(result.meta.errors)
                  ? result.meta.errors.map((error) => String(error))
                  : [],
              };
      },
    }),
  );
}
createRoot(document.getElementById('root')).render(React.createElement(App));
`;

async function bundleHostScript(): Promise<string> {
  const result = await build({
    stdin: {
      contents: HOST_SCRIPT,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
  const output = result.outputFiles[0];
  assert.ok(output !== undefined, 'esbuild produced no host bundle');
  return output.text;
}

test('Workbench compile stream emits deterministic AG-UI program chunks and reports errors', async () => {
  const ts = await start();
  try {
    await seedSales(ts.base);
    const { viewId, program } = await compileChart(ts.base);
    const url = `${ts.base}/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=openui`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-workbench-adapter'), 'openui');
    const text = await response.text();
    const events = parseSseFrames(text);
    assert.equal(events[0]!.type, 'RUN_STARTED');
    assert.equal(events[1]!.type, 'STEP_STARTED');
    assert.equal((events[1] as { stepName?: string }).stepName, 'compile');
    assert.equal(events[2]!.type, 'TEXT_MESSAGE_START');
    const deltas = events
      .filter((event) => event.type === 'TEXT_MESSAGE_CONTENT')
      .map((event) => (event as { delta?: string }).delta ?? '');
    assert.ok(deltas.length >= 2, 'program should stream in several chunks');
    for (const delta of deltas) {
      assert.ok(delta.length > 0 && delta.length <= 24);
    }
    assert.equal(deltas.join(''), program);
    const tail = events.slice(-3).map((event) => event.type);
    assert.deepEqual(tail, ['TEXT_MESSAGE_END', 'STEP_FINISHED', 'RUN_FINISHED']);
    assert.deepEqual(
      events.map((event) => event.seq),
      events.map((_event, index) => index + 1),
    );
    const messageIds = new Set(
      events
        .filter((event) => event.type.startsWith('TEXT_MESSAGE_'))
        .map((event) => (event as { messageId?: string }).messageId),
    );
    assert.equal(messageIds.size, 1);
    const second = await (await fetch(url)).text();
    assert.equal(second, text);

    const missingView = await call(ts.base, 'GET', '/workbench/compile/stream?adapter=openui');
    assert.deepEqual(missingView, { status: 422, code: 'E_VIEW_BAD_INPUT' });
    const missingAdapter = await call(ts.base, 'GET', `/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}`);
    assert.deepEqual(missingAdapter, { status: 422, code: 'E_VIEW_BAD_INPUT' });
    const emptyView = await call(ts.base, 'GET', '/workbench/compile/stream?viewId=&adapter=openui');
    assert.deepEqual(emptyView, { status: 422, code: 'E_VIEW_BAD_INPUT' });
    const emptyAdapter = await call(
      ts.base,
      'GET',
      `/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=`,
    );
    assert.deepEqual(emptyAdapter, { status: 422, code: 'E_VIEW_BAD_INPUT' });
    const extra = await call(
      ts.base,
      'GET',
      `/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=openui&extra=1`,
    );
    assert.deepEqual(extra, { status: 400, code: 'E_VALIDATION_FAILED' });
    const unknownAdapter = await call(
      ts.base,
      'GET',
      `/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=canvas`,
    );
    assert.deepEqual(unknownAdapter, { status: 409, code: 'E_ADAPTER_UNSUPPORTED' });
    const jsonAdapter = await call(
      ts.base,
      'GET',
      `/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=json`,
    );
    assert.deepEqual(jsonAdapter, { status: 409, code: 'E_ADAPTER_UNSUPPORTED' });
    const unknownView = await call(ts.base, 'GET', '/workbench/compile/stream?viewId=missing&adapter=openui');
    assert.deepEqual(unknownView, { status: 404, code: 'E_VIEW_NOT_FOUND' });
    assert.deepEqual(
      await call(ts.base, 'POST', `/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=openui`),
      { status: 405, code: 'E_METHOD_NOT_ALLOWED' },
    );
  } finally {
    await ts.close();
  }
});

test('Workbench compile stream resumes after Last-Event-ID and rejects stale markers', async () => {
  const ts = await start();
  try {
    await seedSales(ts.base);
    const { viewId, program } = await compileChart(ts.base);
    const url = `${ts.base}/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=openui`;
    const fullText = await (await fetch(url)).text();
    const events = parseSseFrames(fullText);
    assert.ok(events.length >= 8, 'stream should carry several events');
    const resumed = await fetch(url, { headers: { 'last-event-id': String(events[3]!.seq) } });
    assert.equal(resumed.status, 200);
    assert.match(resumed.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(resumed.headers.get('x-workbench-adapter'), 'openui');
    const suffix = parseSseFrames(await resumed.text());
    assert.deepEqual(
      suffix.map((event) => event.seq),
      events.slice(4).map((event) => event.seq),
    );
    assert.equal(suffix[0]!.type, events[4]!.type);
    assert.equal(suffix[suffix.length - 1]!.type, 'RUN_FINISHED');
    const allDeltas: string[] = [];
    for (const event of [...events.slice(0, 4), ...suffix]) {
      if (event.type === 'TEXT_MESSAGE_CONTENT') allDeltas.push((event as { delta?: string }).delta ?? '');
    }
    assert.equal(allDeltas.join(''), program);
    const finalMarker = String(events[events.length - 1]!.seq);
    const upToDate = await fetch(url, { headers: { 'last-event-id': finalMarker } });
    assert.equal(upToDate.status, 200);
    assert.equal(await upToDate.text(), '');
    for (const bad of ['abc', '0', '9999', '']) {
      const rejected = await fetch(url, { headers: { 'last-event-id': bad } });
      assert.equal(rejected.status, 409, `marker ${JSON.stringify(bad)} should be rejected`);
      assert.match(rejected.headers.get('content-type') ?? '', /problem\+json/);
      const problem = (await rejected.json()) as { code?: unknown; context?: { hint?: unknown } };
      assert.equal(problem.code, 'E_RESUME_UNAVAILABLE');
      assert.equal(problem.context?.hint, 'resend-snapshot');
    }
  } finally {
    await ts.close();
  }
});

test('official React OpenUI Renderer assembles the streamed program and renders the chart', async () => {
  const ts = await start();
  await seedSales(ts.base);
  const { viewId, program } = await compileChart(ts.base);
  const bundle = await bundleHostScript();
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.route('**/__host/openui-react.mjs', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: bundle });
    });
    await page.route('**/__openui-react.html*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HOST_PAGE });
    });
    await page.goto(`${ts.base}/__openui-react.html?viewId=${encodeURIComponent(viewId)}`, { waitUntil: 'load' });
    await page.waitForFunction(
      () => {
        const scope = globalThis as unknown as {
          __openuiHost?: { done?: boolean };
          document?: {
            querySelector(selector: string): { getAttribute(name: string): string | null } | null;
            querySelectorAll(selector: string): { length: number };
          };
        };
        const host = scope.document?.querySelector('#openui-react-host');
        return (
          scope.__openuiHost?.done === true &&
          host?.getAttribute('data-openui-react') === 'ready' &&
          (scope.document?.querySelectorAll('#openui-react-host [data-openui-chart="bars"] li').length ?? 0) === 3
        );
      },
      undefined,
      { timeout: 15000 },
    );
    const state = await page.evaluate(() => {
      const scope = globalThis as unknown as {
        __openuiHost?: Record<string, unknown>;
        document?: {
          querySelector(selector: string): { getAttribute(name: string): string | null } | null;
        };
      };
      const host = scope.document?.querySelector('#openui-react-host');
      const value = scope.__openuiHost ?? {};
      return {
        updates: value.updates,
        sawStreaming: value.sawStreaming,
        assembled: value.assembled,
        parseCount: value.parseCount,
        lastParse: value.lastParse,
        errors: value.errors,
        streamingAttribute: host?.getAttribute('data-streaming'),
        updatesAttribute: host?.getAttribute('data-updates'),
      };
    });
    assert.ok((state.updates as number) >= 2, `expected multiple deltas, saw ${String(state.updates)}`);
    assert.equal(state.sawStreaming, true);
    assert.equal(state.assembled, program);
    assert.ok((state.parseCount as number) >= 1);
    assert.deepEqual(state.lastParse, { root: 'Nl2Chart', statements: 1, errors: [] });
    assert.equal(state.streamingAttribute, 'false');
    assert.equal(state.updatesAttribute, String(state.updates));
    const host = page.locator('#openui-react-host');
    assert.equal(await host.locator('[data-openui-component="Nl2Chart"]').count(), 1);
    assert.equal(await host.locator('h1').textContent(), 'Regional revenue');
    assert.equal(await host.locator('figcaption').textContent(), 'Revenue by region');
    assert.deepEqual(
      await host.locator('ul[data-openui-chart="bars"] li').evaluateAll((items) =>
        Object.fromEntries(
          items.map((item) => {
            const node = item as { dataset: { category?: string; value?: string; bar?: string } };
            return [node.dataset.category, [node.dataset.value, node.dataset.bar]];
          }),
        ),
      ),
      {
        East: ['120', '100'],
        North: ['60', '50'],
        West: ['80', '67'],
      },
    );
    assert.equal(await host.locator('table tr').count(), 4);
    assert.equal(await host.locator('table th[scope="col"]').count(), 2);
    assert.deepEqual(pageErrors, []);

    await page.goto(`${ts.base}/__openui-react.html?viewId=missing-openui-view`, { waitUntil: 'load' });
    await page.waitForSelector('#openui-react-host[data-openui-react="error"]');
    assert.equal(await page.locator('#openui-react-host').textContent(), 'E_VIEW_NOT_FOUND');
    assert.equal(await page.locator('#openui-react-host [data-openui-component]').count(), 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});
