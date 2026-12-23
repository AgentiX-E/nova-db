import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

const require = createRequire(import.meta.url);

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  readonly dir: string;
  close(): Promise<void>;
}

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-openui-host-'));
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

async function api(base: string, method: string, path: string, body?: unknown): Promise<number> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  await response.text();
  return response.status;
}

async function apiResults(base: string, method: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parsed = (await response.json()) as { results?: Record<string, unknown> };
  assert.ok(response.status === 200 || response.status === 201, `unexpected status ${response.status} for ${path}`);
  return parsed.results ?? {};
}

async function seedSales(base: string): Promise<void> {
  assert.equal(
    await api(base, 'POST', '/tables', { tableName: 'sales', key: { partitionKey: 'region' } }),
    202,
  );
  for (const [region, revenue] of [
    ['East', 120],
    ['West', 80],
    ['North', 60],
  ] as const) {
    assert.equal(await api(base, 'PUT', `/tables/sales/items/${region}`, { region, revenue }), 200);
  }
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
    throw new Error('no Chromium-compatible browser executable is available for OpenUI host tests');
  }
  return found;
}

const HOST_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>OpenUI host proof</title>
  <script type="importmap">
    {
      "imports": {
        "@openuidev/lang-core": "/__host/lang-core/index.mjs",
        "zod/v4": "/__host/zod/v4/index.js",
        "zod/v4/core": "/__host/zod/v4/core/index.js"
      }
    }
  </script>
</head>
<body>
  <main id="openui-host" data-host-status="pending"></main>
  <script type="module">
    import { createLibrary, createParser, defineComponent } from '@openuidev/lang-core';
    import { z } from 'zod/v4';

    const root = document.getElementById('openui-host');
    const viewId = new URLSearchParams(location.search).get('viewId') ?? '';
    try {
      const compileResponse = await fetch('/workbench/compile', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-nova-tenant': 'default' },
        body: JSON.stringify({ viewId, adapter: 'openui' }),
      });
      const compiled = await compileResponse.json();
      if (!compileResponse.ok) throw new Error(compiled?.code ?? 'compile failed');
      const program = compiled.results.program;
      const Nl2Chart = defineComponent({
        name: 'Nl2Chart',
        description: 'Draw a chart from a cached query result set.',
        props: z.object({ queryRef: z.string(), alt: z.string(), title: z.string().optional() }),
        component: (props) => props,
      });
      const library = createLibrary({ components: [Nl2Chart], root: 'Nl2Chart' });
      const parsed = createParser(library.toJSONSchema()).parse(program);
      if (parsed.root === null) throw new Error('OpenUI program has no root element');
      const props = parsed.root.props;
      const dataResponse = await fetch('/workbench/data/' + encodeURIComponent(props.queryRef), {
        headers: { 'x-nova-tenant': 'default' },
      });
      const dataPayload = await dataResponse.json();
      if (!dataResponse.ok) throw new Error(dataPayload?.code ?? 'data failed');
      const rows = dataPayload.results.rows;
      const columns = dataPayload.results.columns;
      const category = columns[0];
      const measure = columns.find((name) => name !== category && typeof (rows[0] ?? {})[name] === 'number')
        ?? columns.find((name) => name !== category);
      const section = document.createElement('section');
      section.dataset.openuiComponent = parsed.root.typeName;
      section.dataset.openuiStatements = String(parsed.meta.statementCount);
      section.dataset.openuiErrors = String(parsed.meta.errors.length);
      section.dataset.openuiProgram = program;
      const heading = document.createElement('h1');
      heading.textContent = typeof props.title === 'string' ? props.title : props.alt;
      section.appendChild(heading);
      const figure = document.createElement('figure');
      const caption = document.createElement('figcaption');
      caption.textContent = props.alt;
      figure.appendChild(caption);
      const list = document.createElement('ul');
      list.dataset.openuiChart = 'bars';
      const values = rows.map((row) => Math.abs(Number(row[measure]) || 0));
      const max = Math.max(1, ...values);
      for (const row of rows) {
        const value = Math.abs(Number(row[measure]) || 0);
        const item = document.createElement('li');
        item.dataset.category = String(row[category]);
        item.dataset.value = String(row[measure]);
        item.dataset.bar = String(Math.round((value / max) * 100));
        item.textContent = String(row[category]) + ': ' + String(row[measure]);
        list.appendChild(item);
      }
      figure.appendChild(list);
      const table = document.createElement('table');
      const header = document.createElement('tr');
      for (const name of columns) {
        const cell = document.createElement('th');
        cell.scope = 'col';
        cell.textContent = String(name);
        header.appendChild(cell);
      }
      table.appendChild(header);
      for (const row of rows) {
        const line = document.createElement('tr');
        for (const name of columns) {
          const cell = document.createElement('td');
          cell.textContent = String(row[name]);
          line.appendChild(cell);
        }
        table.appendChild(line);
      }
      figure.appendChild(table);
      section.appendChild(figure);
      root.replaceChildren(section);
      root.dataset.hostStatus = 'ready';
      document.documentElement.dataset.openuiHost = 'ready';
    } catch (error) {
      root.dataset.hostStatus = 'error';
      root.textContent = error instanceof Error ? error.message : String(error);
      document.documentElement.dataset.openuiHost = 'error';
    }
  </script>
</body>
</html>`;

function moduleRoots(): { readonly langDist: string; readonly zodRoot: string } {
  const langDist = dirname(require.resolve('@openuidev/lang-core'));
  const zodRoot = dirname(require.resolve('zod'));
  return { langDist, zodRoot };
}

function resolveHostFile(root: string, relative: string): string | null {
  const target = resolve(root, relative);
  if (target !== root && !target.startsWith(`${root}${sep}`)) return null;
  return existsSync(target) ? target : null;
}

test('OpenUI host runtime parses and renders the compiled Workbench chart program end to end', async () => {
  const ts = await start();
  await seedSales(ts.base);
  const compiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
    question: 'Revenue by region',
    title: 'Regional revenue',
    query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
  });
  const view = compiled.view as { viewId: string; payload: { queryRef: string } };
  const preview = await apiResults(ts.base, 'POST', '/workbench/compile', {
    viewId: view.viewId,
    adapter: 'openui',
  });
  const program = String(preview.program);
  assert.equal(
    program,
    `root = Nl2Chart(${JSON.stringify(view.payload.queryRef)}, "Revenue by region", "Regional revenue")`,
  );
  const { langDist, zodRoot } = moduleRoots();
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
    await page.route('**/__host/**', async (route) => {
      const url = new URL(route.request().url());
      const rest = decodeURIComponent(url.pathname.slice('/__host/'.length));
      const file =
        rest.startsWith('lang-core/')
          ? resolveHostFile(langDist, rest.slice('lang-core/'.length))
          : rest.startsWith('zod/')
            ? resolveHostFile(zodRoot, rest.slice('zod/'.length))
            : null;
      if (file === null) {
        await route.fulfill({ status: 404, contentType: 'text/plain', body: 'missing host module' });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'text/javascript; charset=utf-8',
        body: readFileSync(file),
      });
    });
    await page.route('**/__openui-host.html*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HOST_PAGE });
    });

    await page.goto(`${ts.base}/__openui-host.html?viewId=${encodeURIComponent(view.viewId)}`, {
      waitUntil: 'load',
    });
    await page.waitForSelector('html[data-openui-host="ready"]');
    const host = page.locator('#openui-host [data-openui-component]');
    assert.equal(await host.getAttribute('data-openui-component'), 'Nl2Chart');
    assert.equal(await host.getAttribute('data-openui-statements'), '1');
    assert.equal(await host.getAttribute('data-openui-errors'), '0');
    assert.equal(await host.getAttribute('data-openui-program'), program);
    assert.equal(await host.locator('h1').textContent(), 'Regional revenue');
    assert.equal(await host.locator('figcaption').textContent(), 'Revenue by region');
    assert.equal(await host.locator('ul[data-openui-chart="bars"] li').count(), 3);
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

    await page.goto(`${ts.base}/__openui-host.html?viewId=missing-openui-view`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-openui-host="error"]');
    assert.match((await page.locator('#openui-host').textContent()) ?? '', /E_VIEW_NOT_FOUND/);
    assert.equal(await page.locator('#openui-host [data-openui-component]').count(), 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});
