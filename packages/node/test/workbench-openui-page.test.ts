import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { parseSseFrames } from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  readonly base: string;
  readonly server: NovaServer;
  readonly dir: string;
  close(): Promise<void>;
}

const require = createRequire(import.meta.url);

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-openui-page-'));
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

interface CompileChartOptions {
  readonly question?: string;
  readonly title?: string;
  readonly tables?: readonly string[];
  readonly sql?: string;
  readonly preferredMark?: string;
}

interface CompiledChart {
  readonly viewId: string;
  readonly program: string;
  readonly queryRef: string;
  readonly mark: string;
}

async function compileChart(base: string, options: CompileChartOptions = {}): Promise<CompiledChart> {
  const compiled = await apiResults(base, 'POST', '/workbench/charts/compile', {
    question: options.question ?? 'Revenue by region',
    title: options.title ?? 'Regional revenue',
    query: {
      lang: 'sql',
      tables: options.tables ?? ['sales'],
      text: options.sql ?? 'SELECT region, revenue FROM sales',
    },
    ...(options.preferredMark === undefined ? {} : { preferredMark: options.preferredMark }),
  });
  const view = compiled.view as { viewId: string; payload: { queryRef: string; mark: string } };
  const preview = await apiResults(base, 'POST', '/workbench/compile', { viewId: view.viewId, adapter: 'openui' });
  return {
    viewId: view.viewId,
    program: String(preview.program),
    queryRef: view.payload.queryRef,
    mark: view.payload.mark,
  };
}

async function seedTable(
  base: string,
  tableName: string,
  partitionKey: string,
  items: readonly (readonly [string, Record<string, unknown>])[],
): Promise<void> {
  assert.equal((await call(base, 'POST', '/tables', { tableName, key: { partitionKey } })).status, 202);
  for (const [id, item] of items) {
    assert.equal((await call(base, 'PUT', `/tables/${tableName}/items/${encodeURIComponent(id)}`, item)).status, 200);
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
    throw new Error('no Chromium-compatible browser executable is available for OpenUI page tests');
  }
  return found;
}

async function attachAxe(page: Page): Promise<() => Promise<string[]>> {
  const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
  await page.evaluate(axeSource);
  return async () =>
    page.evaluate(async () => {
      const scope = globalThis as unknown as {
        axe: { run: () => Promise<{ violations: { id: string; help: string }[] }> };
      };
      const report = await scope.axe.run();
      return report.violations.map((violation) => `${violation.id}: ${violation.help}`);
    });
}

function launchBrowser(): ReturnType<typeof chromium.launch> {
  return chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}

async function mobileOverflow(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = (
      globalThis as unknown as {
        document: { documentElement: { scrollWidth: number } };
      }
    ).document;
    return doc.documentElement.scrollWidth;
  });
}

test('reference page renders a completed OpenUI compile stream with the bundled React runtime', async () => {
  const ts = await start();
  const browser = await launchBrowser();
  try {
    await seedSales(ts.base);
    const { viewId, program, queryRef } = await compileChart(ts.base);
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    assert.equal(await page.locator('#compile-stream-render').isVisible(), true);
    assert.equal(await page.locator('#compile-stream-render').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#compile-stream-render-status').textContent(), 'OpenUI runtime idle.');
    assert.equal(await page.locator('#compile-stream-view').isVisible(), false);

    await page.fill('#compile-stream-view-id', viewId);
    await page.click('#compile-stream-form button[type="submit"]');
    await page.waitForSelector('#compile-stream-status[data-state="complete"]');
    assert.equal(await page.locator('#compile-stream-program').textContent(), program);

    await page.click('#compile-stream-render');
    await page.waitForSelector('#compile-stream-view[data-openui-state="ready"]');
    await page.waitForSelector('#compile-stream-view [data-openui-component="Nl2Chart"]');
    assert.equal(await page.locator('#compile-stream-render').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#compile-stream-render').textContent(), 'Stop OpenUI rendering');
    assert.equal(await page.locator('#compile-stream-render-status').textContent(), 'OpenUI runtime ready.');
    const view = page.locator('#compile-stream-view');
    assert.equal(await view.getAttribute('data-openui-streaming'), 'false');
    assert.equal(await view.getAttribute('data-openui-updates'), '1');
    assert.equal(await view.getAttribute('data-openui-root'), 'Nl2Chart');
    assert.equal(await view.getAttribute('data-openui-statements'), '1');
    assert.equal(await view.getAttribute('data-openui-errors'), '0');
    assert.equal(await view.locator('[data-openui-component="Nl2Chart"]').getAttribute('data-query-ref'), queryRef);
    assert.equal(await view.locator('h3').textContent(), 'Regional revenue');
    assert.equal(await view.locator('figcaption').textContent(), 'Revenue by region');
    assert.equal(await view.locator('svg.chart-svg rect.bar').count(), 3);
    assert.equal(await view.locator('svg.chart-svg title').textContent(), 'Revenue by region');
    assert.equal(await view.locator('table tr').count(), 4);
    assert.equal(await view.locator('table th[scope="col"]').count(), 2);
    assert.equal(await view.locator('table caption').textContent(), 'Data for Revenue by region');
    assert.equal(await view.locator('p[role="alert"]').count(), 0);
    assert.deepEqual(await runAxe(), []);

    await page.setViewportSize({ width: 420, height: 900 });
    assert.ok((await mobileOverflow(page)) <= 420, 'OpenUI rendered view overflows the 420px viewport');
    assert.deepEqual(await runAxe(), []);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.click('#compile-stream-render');
    assert.equal(await page.locator('#compile-stream-view').isVisible(), false);
    assert.equal(await page.locator('#compile-stream-render').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#compile-stream-render-status').textContent(), 'OpenUI runtime stopped.');
    assert.equal(await page.locator('#compile-stream-view [data-openui-component]').count(), 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('reference page streams compile deltas through the OpenUI runtime and keeps rendering across resumes', async () => {
  const ts = await start();
  const browser = await launchBrowser();
  try {
    await seedSales(ts.base);
    const first = await compileChart(ts.base);
    const second = await compileChart(ts.base);
    const shortCompiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const shortViewId = (shortCompiled.view as { viewId: string }).viewId;
    const streamEvents = parseSseFrames(
      await (
        await fetch(
          `${ts.base}/workbench/compile/stream?viewId=${encodeURIComponent(first.viewId)}&adapter=openui`,
        )
      ).text(),
    );
    const deltas = streamEvents.filter((event) => event.type === 'TEXT_MESSAGE_CONTENT').length;
    assert.ok(deltas >= 2, 'the compiled program should stream in several deltas');

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    const runtimeRequests: Record<string, string>[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/workbench/ui/openui-runtime.js')) runtimeRequests.push(request.headers());
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    await page.click('#compile-stream-render');
    await page.waitForSelector('#compile-stream-view[data-openui-state="ready"]');
    assert.equal(await page.locator('#compile-stream-view').getAttribute('data-openui-updates'), '1');

    await page.fill('#compile-stream-view-id', first.viewId);
    await page.click('#compile-stream-form button[type="submit"]');
    await page.waitForSelector('#compile-stream-status[data-state="complete"]');
    await page.waitForSelector('#compile-stream-view [data-openui-component="Nl2Chart"]');
    const view = page.locator('#compile-stream-view');
    assert.equal(await view.getAttribute('data-openui-streaming'), 'false');
    assert.equal(await view.getAttribute('data-openui-updates'), String(deltas + 3));
    assert.equal(await view.locator('svg.chart-svg rect.bar').count(), 3);
    assert.equal(await page.locator('#compile-stream-program').textContent(), first.program);
    assert.equal(runtimeRequests.length, 1);
    assert.equal(runtimeRequests[0]?.['x-nova-tenant'], undefined);
    assert.deepEqual(await runAxe(), []);

    await page.click('#compile-stream-resume');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as {
          document: { querySelector: (query: string) => { textContent: string | null } | null };
        }
      ).document.querySelector('#compile-stream-status');
      return node !== null && (node.textContent ?? '').startsWith('Compile stream resumed');
    });
    assert.equal(await pathText(page, '#compile-stream-status'), 'Compile stream resumed: up to date.');
    assert.equal(await view.getAttribute('data-openui-state'), 'ready');
    assert.equal(await view.getAttribute('data-openui-updates'), String(deltas + 5));
    assert.equal(await view.locator('svg.chart-svg rect.bar').count(), 3);
    assert.equal(runtimeRequests.length, 1, 'the runtime bundle must be imported only once');

    await page.fill('#compile-stream-view-id', second.viewId);
    await page.click('#compile-stream-form button[type="submit"]');
    await page.waitForSelector('#compile-stream-status[data-state="complete"]');
    await page.waitForFunction((previous) => {
      const node = (
        globalThis as unknown as {
          document: { querySelector: (query: string) => { getAttribute(name: string): string | null } | null };
        }
      ).document.querySelector('#compile-stream-view');
      return node !== null && node.getAttribute('data-openui-updates') !== previous;
    }, String(deltas + 5));
    await page.waitForSelector('#compile-stream-view[data-openui-state="ready"]');
    assert.equal(await view.getAttribute('data-openui-streaming'), 'false');
    assert.equal(await view.locator('svg.chart-svg rect.bar').count(), 3);

    await page.fill('#compile-stream-view-id', shortViewId);
    await page.click('#compile-stream-resume');
    await page.waitForSelector('#compile-stream-status[data-state="error"]');
    assert.match((await pathText(page, '#compile-stream-error')) ?? '', /E_RESUME_UNAVAILABLE/);
    assert.equal(await view.getAttribute('data-openui-state'), 'ready');
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('OpenUI runtime surfaces data errors inside the rendered view', async () => {
  const ts = await start();
  const browser = await launchBrowser();
  try {
    await apiResults(ts.base, 'POST', '/workbench/views', {
      viewId: 'openui-missing-data',
      kind: 'chart.board',
      payload: { queryRef: 'query:not-cached', alt: 'Missing data' },
    });
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    await page.fill('#compile-stream-view-id', 'openui-missing-data');
    await page.click('#compile-stream-form button[type="submit"]');
    await page.waitForSelector('#compile-stream-status[data-state="complete"]');
    await page.click('#compile-stream-render');
    await page.waitForSelector('#compile-stream-view [data-openui-component="Nl2Chart"] p[role="alert"]');
    const alert = page.locator('#compile-stream-view p[role="alert"]');
    assert.equal(await alert.textContent(), 'E_NOT_FOUND');
    assert.equal(await page.locator('#compile-stream-view svg.chart-svg').count(), 0);
    assert.equal(await page.locator('#compile-stream-view h3').textContent(), 'Missing data');
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('reference page renders server-chosen bar, line, pie and scatter marks in both renderers', async () => {
  const ts = await start();
  const browser = await launchBrowser();
  try {
    await seedSales(ts.base);
    await seedTable(ts.base, 'trend', 'month', [
      ['2024-01', { month: '2024-01', revenue: 120 }],
      ['2024-02', { month: '2024-02', revenue: 140 }],
      ['2024-03', { month: '2024-03', revenue: 90 }],
    ]);
    await seedTable(ts.base, 'spend', 'tier', [
      ['A', { tier: 'A', spend: 10, revenue: 120 }],
      ['B', { tier: 'B', spend: 20, revenue: 80 }],
      ['C', { tier: 'C', spend: 30, revenue: 60 }],
    ]);
    const cases = [
      {
        label: 'bar',
        view: await compileChart(ts.base, { title: 'Regional revenue' }),
        shapes: { rect: 3, polyline: 0, circle: 0, slice: 0 },
      },
      {
        label: 'line',
        view: await compileChart(ts.base, {
          question: 'Monthly revenue trend',
          title: 'Monthly revenue',
          tables: ['trend'],
          sql: 'SELECT month, revenue FROM trend',
        }),
        shapes: { rect: 0, polyline: 1, circle: 3, slice: 0 },
      },
      {
        label: 'pie',
        view: await compileChart(ts.base, { question: 'Region share of revenue', title: 'Revenue share' }),
        shapes: { rect: 0, polyline: 0, circle: 0, slice: 3 },
      },
      {
        label: 'scatter',
        view: await compileChart(ts.base, {
          question: 'Correlation between spend and revenue',
          title: 'Spend vs revenue',
          tables: ['spend'],
          sql: 'SELECT tier, spend, revenue FROM spend',
        }),
        shapes: { rect: 0, polyline: 0, circle: 3, slice: 0 },
      },
    ];
    for (const item of cases) {
      assert.equal(item.view.mark, item.label, `compiled mark for ${item.label}`);
    }

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    await page.click('#compile-stream-render');
    await page.waitForSelector('#compile-stream-view[data-openui-state="ready"]');
    for (const item of cases) {
      await page.fill('#compile-stream-view-id', item.view.viewId);
      await page.click('#compile-stream-form button[type="submit"]');
      await page.waitForSelector('#compile-stream-status[data-state="complete"]');
      await page.waitForSelector(
        `#compile-stream-view[data-openui-mark="${item.label}"] [data-openui-component="Nl2Chart"]`,
      );
      const host = page.locator('#compile-stream-view');
      assert.equal(await host.getAttribute('data-openui-mark'), item.label);
      assert.equal(
        await host.locator('figure.chart').getAttribute('data-openui-chart'),
        item.label,
        `drawn mark for ${item.label}`,
      );
      assert.equal(await host.locator('svg.chart-svg rect.bar').count(), item.shapes.rect);
      assert.equal(await host.locator('svg.chart-svg polyline.line').count(), item.shapes.polyline);
      assert.equal(await host.locator('svg.chart-svg circle.point').count(), item.shapes.circle);
      assert.equal(await host.locator('svg.chart-svg path.slice').count(), item.shapes.slice);
      assert.equal(await host.locator('table tr').count(), 4);
      assert.equal(await host.locator('p[role="alert"]').count(), 0);
      assert.deepEqual(await runAxe(), []);
    }

    for (const item of cases) {
      await page.fill('#view-id', item.view.viewId);
      await page.click('#view-form button[type="submit"]');
      await page.waitForSelector(`#result[data-view-id="${item.view.viewId}"]`);
      const figure = page.locator('#result figure.chart');
      assert.equal(await figure.getAttribute('data-mark'), item.label);
      assert.equal(await figure.getAttribute('data-chart'), item.label, `manifest mark for ${item.label}`);
      assert.equal(await page.locator('#result svg.chart-svg rect.bar').count(), item.shapes.rect);
      assert.equal(await page.locator('#result svg.chart-svg polyline.line').count(), item.shapes.polyline);
      assert.equal(await page.locator('#result svg.chart-svg circle.point').count(), item.shapes.circle);
      assert.equal(await page.locator('#result svg.chart-svg path.slice').count(), item.shapes.slice);
      assert.equal(await page.locator('#result table tbody tr').count(), 3);
      assert.deepEqual(await runAxe(), []);
    }

    await apiResults(ts.base, 'POST', '/workbench/views', {
      viewId: 'mark-fallback',
      kind: 'chart.board',
      title: 'Fallback chart',
      payload: { queryRef: cases[0]!.view.queryRef, alt: 'Fallback chart', mark: 'radar', decidedBy: 'server' },
    });
    await page.fill('#compile-stream-view-id', 'mark-fallback');
    await page.click('#compile-stream-form button[type="submit"]');
    await page.waitForSelector('#compile-stream-status[data-state="complete"]');
    await page.waitForSelector('#compile-stream-view[data-openui-mark="bar"] [data-openui-component="Nl2Chart"]');
    assert.equal(await page.locator('#compile-stream-view figure.chart').getAttribute('data-openui-chart'), 'bar');
    assert.equal(await page.locator('#compile-stream-view svg.chart-svg rect.bar').count(), 3);
    await page.fill('#view-id', 'mark-fallback');
    await page.click('#view-form button[type="submit"]');
    await page.waitForSelector('#result[data-view-id="mark-fallback"]');
    assert.equal(await page.locator('#result figure.chart').getAttribute('data-mark'), 'radar');
    assert.equal(await page.locator('#result figure.chart').getAttribute('data-chart'), 'bar');
    assert.equal(await page.locator('#result svg.chart-svg rect.bar').count(), 3);
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('Workbench serves the OpenUI runtime bundle with the UI security headers', async () => {
  const ts = await start();
  try {
    const response = await fetch(`${ts.base}/workbench/ui/openui-runtime.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    const body = await response.text();
    assert.match(body, /mountOpenUiHost/);
    assert.match(body, /OPENUI_HOST_COMPONENTS/);
    assert.ok(body.length > 100_000, 'the bundle should contain the prepared runtime');
  } finally {
    await ts.close();
  }
});

async function pathText(page: Page, selector: string): Promise<string | null> {
  return page.locator(selector).textContent();
}
