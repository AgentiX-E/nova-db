import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-browser-'));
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
    throw new Error('no Chromium-compatible browser executable is available for Workbench browser tests');
  }
  return found;
}

const require = createRequire(import.meta.url);

test('workbench browser reference page renders server-compiled charts and passes axe-core checks', async () => {
  const ts = await start();
  await seedSales(ts.base);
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
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');

    const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
    await page.evaluate(axeSource);
    const runAxe = async (): Promise<string[]> =>
      page.evaluate(async () => {
        const scope = globalThis as unknown as {
          axe: { run: () => Promise<{ violations: { id: string; help: string }[] }> };
        };
        const report = await scope.axe.run();
        return report.violations.map((violation) => `${violation.id}: ${violation.help}`);
      });
    assert.deepEqual(await runAxe(), []);

    await page.fill('#question', 'Revenue by region');
    await page.fill('#tables', 'sales');
    await page.fill('#query', 'SELECT region, revenue FROM sales');
    await page.click('#workbench-form button[type="submit"]');
    await page.waitForSelector('#status[data-state="ready"]');

    assert.equal(await page.getAttribute('#result', 'data-renderer'), 'chart-board');
    assert.equal(await page.locator('#result svg[role="img"]').count(), 1);
    assert.equal(await page.locator('#result svg title').textContent(), 'Revenue by region');
    assert.equal(await page.locator('#result table tbody tr').count(), 3);
    assert.equal(await page.locator('#result table caption').textContent(), 'Data for Revenue by region');
    assert.equal(await page.locator('#result table th[scope="col"]').count(), 2);
    assert.equal(await page.locator('#result figure[data-mark]').getAttribute('data-mark'), 'bar');
    assert.deepEqual(await runAxe(), []);

    await page.setViewportSize({ width: 420, height: 900 });
    const mobileScrollWidth = await page.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { scrollWidth: number } };
        }
      ).document;
      return doc.documentElement.scrollWidth;
    });
    assert.ok(mobileScrollWidth <= 420, `mobile layout overflows the 420px viewport: ${mobileScrollWidth}`);
    assert.deepEqual(await runAxe(), []);

    await page.setViewportSize({ width: 1280, height: 900 });
    const query = { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' };
    const compiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
      question: 'Revenue by region',
      query,
    });
    const chartView = compiled.view as { viewId: string; payload: { queryRef: string } };
    await apiResults(ts.base, 'POST', '/workbench/views', {
      viewId: 'sales-table',
      kind: 'workbench.table',
      title: 'Sales table',
      payload: { queryRef: chartView.payload.queryRef, columns: ['region', 'revenue'], alt: 'Sales rows' },
    });
    const layout = await apiResults(ts.base, 'POST', '/workbench/layouts', {
      views: [
        { viewId: chartView.viewId, region: 'main' },
        { viewId: 'sales-table', region: 'side' },
      ],
    });
    const layoutViewId = String((layout as { viewId: string }).viewId);

    await page.fill('#layout-id', layoutViewId);
    await page.click('#layout-form button[type="submit"]');
    await page.waitForSelector('#status[data-state="ready"]');
    assert.equal(await page.getAttribute('#result', 'data-renderer'), 'layout-board');
    assert.equal(await page.getAttribute('#result', 'data-view-id'), layoutViewId);
    assert.equal(await page.locator('#result .layout-region[data-region="main"]').count(), 1);
    assert.equal(await page.locator('#result .layout-region[data-region="side"]').count(), 1);
    assert.equal(await page.locator('#result figure.chart').count(), 1);
    assert.equal(await page.locator('#result table').count(), 2);
    assert.equal(
      await page.locator('#result .layout-region[data-region="side"] table caption').textContent(),
      'Data for Sales rows',
    );
    assert.equal(
      await page.locator('#result .layout-region[data-region="side"] table tbody tr').count(),
      3,
    );
    assert.deepEqual(await runAxe(), []);

    await page.setViewportSize({ width: 420, height: 900 });
    const layoutScrollWidth = await page.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { scrollWidth: number } };
        }
      ).document;
      return doc.documentElement.scrollWidth;
    });
    assert.ok(layoutScrollWidth <= 420, `layout overflows the 420px viewport: ${layoutScrollWidth}`);
    assert.deepEqual(await runAxe(), []);

    await apiResults(ts.base, 'POST', '/workbench/views', {
      viewId: 'bad-table',
      kind: 'workbench.table',
      payload: { queryRef: chartView.payload.queryRef, columns: [1] },
    });
    const badLayout = await apiResults(ts.base, 'POST', '/workbench/layouts', {
      views: [{ viewId: 'bad-table', region: 'main' }],
    });
    await page.fill('#layout-id', String((badLayout as { viewId: string }).viewId));
    await page.click('#layout-form button[type="submit"]');
    await page.waitForSelector('#status[data-state="error"]');
    assert.match((await page.locator('#error').textContent()) ?? '', /E_UI_BAD_COLUMNS/);
    assert.equal(await page.locator('#result').isVisible(), false);

    await page.fill('#layout-id', 'missing-layout');
    await page.click('#layout-form button[type="submit"]');
    await page.waitForSelector('#status[data-state="error"]');
    assert.match((await page.locator('#error').textContent()) ?? '', /E_VIEW_NOT_FOUND/);
    assert.equal(await page.locator('#result').isVisible(), false);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.fill('#query', 'DELETE FROM sales');
    await page.click('#workbench-form button[type="submit"]');
    await page.waitForSelector('#status[data-state="error"]');
    assert.equal(await page.locator('#error').isVisible(), true);
    assert.match((await page.locator('#error').textContent()) ?? '', /E_SEMANTIC_UNSUPPORTED/);
    assert.equal(await page.locator('#result').isVisible(), false);

    const detected = await page.evaluate(async () => {
      const doc = (
        globalThis as unknown as {
          document: {
            createElement: (tag: string) => { src: string };
            body: { appendChild: (node: unknown) => void };
          };
        }
      ).document;
      const img = doc.createElement('img');
      img.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
      doc.body.appendChild(img);
      const scope = globalThis as unknown as {
        axe: { run: () => Promise<{ violations: { id: string }[] }> };
      };
      const report = await scope.axe.run();
      return report.violations.map((violation) => violation.id);
    });
    assert.ok(detected.includes('image-alt'));
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});
