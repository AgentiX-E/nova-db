import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER,
  parseSseFrames,
  parseWorkbenchOverviewAlertReceiptInput,
  workbenchDownloadApprovalNotificationReceiptSignature,
  workbenchOverviewAlertReceiptSignature,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

async function start(overrides: Record<string, unknown> = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-browser-'));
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

test('workbench reference page consumes AG-UI event streams and resumes from the last event', async () => {
  const ts = await start();
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    await apiResults(ts.base, 'POST', '/workbench/views', {
      viewId: 'stream-view-1',
      kind: 'chart.board',
      payload: { queryRef: 'query:stream', alt: 'width' },
    });
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    const streamHeaders: Record<string, string>[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/workbench/stream')) streamHeaders.push(request.headers());
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    await page.click('#stream-form button[type="submit"]');
    await page.waitForSelector('#stream-status[data-state="error"]');
    assert.match((await page.locator('#stream-error').textContent()) ?? '', /E_VIEW_BAD_INPUT/);
    assert.equal(await page.locator('#stream-events li').count(), 0);

    await page.fill('#stream-view-id', 'stream-view-1');
    await page.click('#stream-form button[type="submit"]');
    await page.waitForSelector('#stream-status[data-state="complete"]');
    assert.equal(await page.locator('#stream-status').textContent(), 'Stream complete: 8 events.');
    const eventTypes = await page.locator('#stream-events li').evaluateAll((items) =>
      items.map((item) => (item as { dataset: { eventType?: string } }).dataset.eventType),
    );
    assert.deepEqual(eventTypes, [
      'RUN_STARTED',
      'STEP_STARTED',
      'STATE_SNAPSHOT',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'STEP_FINISHED',
      'RUN_FINISHED',
    ]);
    assert.equal(await page.locator('#stream-text').textContent(), 'Rendered chart.board with chart-server');
    assert.equal(await page.locator('#stream-resume').isVisible(), true);
    assert.equal(streamHeaders.length, 1);
    assert.equal(streamHeaders[0]?.['x-nova-tenant'], 'default');
    assert.deepEqual(await runAxe(), []);

    await page.click('#stream-resume');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#stream-status');
      return node !== null && (node.textContent ?? '').startsWith('Stream resumed');
    });
    assert.equal(await page.locator('#stream-status').textContent(), 'Stream resumed: up to date.');
    assert.equal(await page.locator('#stream-events li').count(), 8);
    assert.equal(streamHeaders.length, 2);
    assert.equal(streamHeaders[1]?.['last-event-id'], '8');

    await page.setViewportSize({ width: 420, height: 900 });
    const mobileScrollWidth = await page.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { scrollWidth: number } };
        }
      ).document;
      return doc.documentElement.scrollWidth;
    });
    assert.ok(mobileScrollWidth <= 420, `stream panel overflows the 420px viewport: ${mobileScrollWidth}`);
    assert.deepEqual(await runAxe(), []);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.fill('#stream-view-id', 'missing-stream-view');
    await page.click('#stream-form button[type="submit"]');
    await page.waitForSelector('#stream-status[data-state="error"]');
    assert.match((await page.locator('#stream-error').textContent()) ?? '', /E_VIEW_NOT_FOUND/);
    assert.equal(await page.locator('#stream-events li').count(), 0);
    assert.equal(await page.locator('#stream-resume').isVisible(), false);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench reference page streams a compiled OpenUI program and resumes from the last event', async () => {
  const ts = await start();
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    await seedSales(ts.base);
    const longCompiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
      question: 'Revenue by region with a deliberately long title',
      title: 'Regional revenue across every operating region and channel',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const longView = longCompiled.view as { viewId: string };
    const longProgram = String(
      (await apiResults(ts.base, 'POST', '/workbench/compile', { viewId: longView.viewId, adapter: 'openui' })).program,
    );
    const shortCompiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const shortView = shortCompiled.view as { viewId: string };
    const streamEvents = async (viewId: string): Promise<number> => {
      const response = await fetch(
        `${ts.base}/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=openui`,
      );
      assert.equal(response.status, 200);
      return parseSseFrames(await response.text()).length;
    };
    const longEvents = await streamEvents(longView.viewId);
    const shortEvents = await streamEvents(shortView.viewId);
    assert.ok(
      longEvents > shortEvents,
      `long program should emit more events (${longEvents}) than short (${shortEvents})`,
    );

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    const compileHeaders: Record<string, string>[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/workbench/compile/stream')) compileHeaders.push(request.headers());
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    await page.click('#compile-stream-form button[type="submit"]');
    await page.waitForSelector('#compile-stream-status[data-state="error"]');
    assert.match((await page.locator('#compile-stream-error').textContent()) ?? '', /E_VIEW_BAD_INPUT/);
    assert.equal(await page.locator('#compile-stream-events li').count(), 0);
    assert.equal(compileHeaders.length, 0);

    await page.fill('#compile-stream-view-id', longView.viewId);
    await page.click('#compile-stream-form button[type="submit"]');
    await page.waitForSelector('#compile-stream-status[data-state="complete"]');
    assert.equal(
      await page.locator('#compile-stream-status').textContent(),
      `Compile stream complete: ${longEvents} events.`,
    );
    assert.equal(await page.locator('#compile-stream-program').textContent(), longProgram);
    const eventTypes = await page.locator('#compile-stream-events li').evaluateAll((items) =>
      items.map((item) => (item as { dataset: { eventType?: string } }).dataset.eventType),
    );
    assert.equal(eventTypes.length, longEvents);
    assert.equal(eventTypes[0], 'RUN_STARTED');
    assert.equal(eventTypes[1], 'STEP_STARTED');
    assert.equal(eventTypes[eventTypes.length - 1], 'RUN_FINISHED');
    assert.equal(eventTypes.filter((type) => type === 'TEXT_MESSAGE_CONTENT').length, longEvents - 6);
    assert.equal(await page.locator('#compile-stream-resume').isVisible(), true);
    assert.equal(compileHeaders.length, 1);
    assert.equal(compileHeaders[0]?.['x-nova-tenant'], 'default');
    assert.equal(compileHeaders[0]?.['last-event-id'], undefined);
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
    assert.ok(mobileScrollWidth <= 420, `compile stream panel overflows the 420px viewport: ${mobileScrollWidth}`);
    assert.deepEqual(await runAxe(), []);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.click('#compile-stream-resume');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#compile-stream-status');
      return node !== null && (node.textContent ?? '').startsWith('Compile stream resumed');
    });
    assert.equal(await page.locator('#compile-stream-status').textContent(), 'Compile stream resumed: up to date.');
    assert.equal(await page.locator('#compile-stream-program').textContent(), longProgram);
    assert.equal(await page.locator('#compile-stream-events li').count(), longEvents);
    assert.equal(compileHeaders.length, 2);
    assert.equal(compileHeaders[1]?.['last-event-id'], String(longEvents));

    await page.fill('#compile-stream-view-id', shortView.viewId);
    await page.click('#compile-stream-resume');
    await page.waitForSelector('#compile-stream-status[data-state="error"]');
    assert.equal(await page.locator('#compile-stream-status').textContent(), 'Compile stream could not be loaded.');
    const errorText = (await page.locator('#compile-stream-error').textContent()) ?? '';
    assert.match(errorText, /E_RESUME_UNAVAILABLE/);
    assert.match(errorText, /hint: resend-snapshot/);
    assert.equal(await page.locator('#compile-stream-program').textContent(), longProgram);
    assert.equal(compileHeaders.length, 3, 'a conflict marker must not be retried automatically');
    assert.equal(compileHeaders[2]?.['last-event-id'], String(longEvents));
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench reference page reconnects an interrupted compile stream', async () => {
  const ts = await start();
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    await seedSales(ts.base);
    const compiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
      question: 'Revenue by region',
      query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
    });
    const view = compiled.view as { viewId: string };
    const program = String(
      (await apiResults(ts.base, 'POST', '/workbench/compile', { viewId: view.viewId, adapter: 'openui' })).program,
    );
    const events = parseSseFrames(
      await (await fetch(`${ts.base}/workbench/compile/stream?viewId=${encodeURIComponent(view.viewId)}&adapter=openui`)).text(),
    ).length;
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    const compileHeaders: Record<string, string>[] = [];
    let attempts = 0;
    await page.route('**/workbench/compile/stream**', async (route) => {
      attempts += 1;
      compileHeaders.push(route.request().headers());
      if (attempts === 1) await route.abort('failed');
      else await route.continue();
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.fill('#compile-stream-view-id', view.viewId);
    await page.click('#compile-stream-form button[type="submit"]');
    await page.waitForSelector('#compile-stream-status[data-state="complete"]');
    assert.equal(
      await page.locator('#compile-stream-status').textContent(),
      `Compile stream complete after reconnect (1): ${events} events.`,
    );
    assert.equal(await page.locator('#compile-stream-status').getAttribute('data-reconnects'), '1');
    assert.equal(await page.locator('#compile-stream-program').textContent(), program);
    assert.equal(await page.locator('#compile-stream-events li').count(), events);
    assert.equal(attempts, 2);
    assert.equal(compileHeaders[0]?.['last-event-id'], undefined);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench reference page exports transcripts and reconnects interrupted streams', async () => {
  const ts = await start();
  try {
    await apiResults(ts.base, 'POST', '/workbench/views', {
      viewId: 'stream-view-2',
      kind: 'chart.board',
      payload: { queryRef: 'query:stream-2', alt: 'width' },
    });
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
      const streamHeaders: Record<string, string>[] = [];
      let streamAttempts = 0;
      await page.route('**/workbench/stream**', async (route) => {
        streamAttempts += 1;
        streamHeaders.push(route.request().headers());
        if (streamAttempts === 1) await route.abort('failed');
        else await route.continue();
      });
      await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
      await page.waitForSelector('html[data-workbench="ready"]');
      const runAxe = await attachAxe(page);

      await page.fill('#stream-view-id', 'stream-view-2');
      await page.click('#stream-form button[type="submit"]');
      await page.waitForSelector('#stream-status[data-state="complete"]');
      assert.equal(
        await page.locator('#stream-status').textContent(),
        'Stream complete after reconnect (1): 8 events.',
      );
      assert.equal(await page.locator('#stream-status').getAttribute('data-reconnects'), '1');
      assert.equal(streamAttempts, 2);
      assert.equal(streamHeaders[0]?.['last-event-id'], undefined);
      assert.equal(await page.locator('#stream-events li').count(), 8);
      assert.equal(await page.locator('#stream-export').isVisible(), true);
      assert.deepEqual(await runAxe(), []);

      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.click('#stream-export'),
      ]);
      assert.equal(download.suggestedFilename(), 'workbench-transcript-stream-view-2.md');
      const downloadPath = await download.path();
      assert.ok(downloadPath !== null);
      const transcript = readFileSync(downloadPath, 'utf8');
      assert.ok(transcript.startsWith('# NovaDB Workbench AG-UI transcript\n'));
      assert.ok(transcript.includes('- View: stream-view-2\n'));
      assert.ok(transcript.includes('- Events: 8\n'));
      assert.ok(
        transcript.includes(
          '| 1 | RUN_STARTED | Run run-stream-view-2 on thread thread-stream-view-2 |',
        ),
      );
      assert.ok(transcript.includes('## Transcript\n\nRendered chart.board with chart-server'));
      assert.equal(transcript.includes('"acl"'), false);

      await page.unroute('**/workbench/stream**');
      let failingAttempts = 0;
      await page.route('**/workbench/stream**', async (route) => {
        failingAttempts += 1;
        await route.abort('failed');
      });
      await page.fill('#stream-view-id', 'stream-view-2');
      await page.click('#stream-form button[type="submit"]');
      await page.waitForSelector('#stream-status[data-state="error"]');
      assert.equal(await page.locator('#stream-status').textContent(), 'Stream could not be loaded.');
      assert.ok(((await page.locator('#stream-error').textContent()) ?? '').length > 0);
      assert.equal(failingAttempts, 3);
      assert.equal(await page.locator('#stream-events li').count(), 0);
      assert.equal(await page.locator('#stream-export').isVisible(), false);
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser.close();
    }
  } finally {
    await ts.close();
  }
});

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

async function attachAxe(page: Page): Promise<() => Promise<string[]>> {
  const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
  await page.evaluate(axeSource);
  return async () =>
    page.evaluate(async () => {
      const scope = globalThis as unknown as {
        axe: {
          run: () => Promise<{
            violations: {
              id: string;
              help: string;
              nodes: { target: unknown[]; html: string }[];
            }[];
          }>;
        };
      };
      const report = await scope.axe.run();
      return report.violations.map(
        (violation) =>
          `${violation.id}: ${violation.help} [${violation.nodes
            .map((node) => `${JSON.stringify(node.target)} ${node.html.slice(0, 160)}`)
            .join('; ')}]`,
      );
    });
}

async function renderStoredView(page: Page, viewId: string): Promise<void> {
  await page.fill('#view-id', viewId);
  await page.click('#view-form button[type="submit"]');
  const selector =
    viewId.length === 0
      ? '#status[data-state="error"]'
      : `#result[data-view-id="${viewId}"], #status[data-state="error"]`;
  await page.waitForFunction((wanted) => {
    const scope = globalThis as unknown as {
      document: { querySelector: (query: string) => unknown };
    };
    return scope.document.querySelector(wanted) !== null;
  }, selector);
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


test('workbench reference page renders any stored view and honors negotiated renderers', async () => {
  const ts = await start({ workbench: { allowThirdPartyRenderers: true } });
  await seedSales(ts.base);
  const compiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
    question: 'Revenue by region',
    query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
  });
  const queryRef = String((compiled.view as { payload: { queryRef: string } }).payload.queryRef);
  await apiResults(ts.base, 'POST', '/workbench/renderers', {
    name: 'acme-top',
    kinds: ['workbench.table'],
    priority: 50,
    requiredPayload: ['columns'],
    module: '/workbench/ui/renderers.mjs',
    export: 'renderTableBoard',
  });
  await apiResults(ts.base, 'POST', '/workbench/renderers', {
    name: 'acme-stage',
    kinds: ['acme.stage'],
    priority: 20,
    requiredPayload: ['queryRef'],
    module: '/workbench/ui/renderers.mjs',
    export: 'renderTableBoard',
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'acme-view',
    kind: 'acme.stage',
    title: 'Acme stage',
    payload: { queryRef, alt: 'Acme rows', columns: ['region', 'revenue'] },
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'table-bare',
    kind: 'workbench.table',
    payload: { queryRef, alt: 'Bare rows' },
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'table-top',
    kind: 'workbench.table',
    payload: { queryRef, alt: 'Top rows', columns: ['region', 'revenue'] },
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'chart-bare',
    kind: 'chart.board',
    payload: { queryRef },
  });

  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);
    assert.deepEqual(await runAxe(), []);

    await renderStoredView(page, 'acme-view');
    assert.equal(await page.getAttribute('#result', 'data-renderer'), 'acme-stage');
    assert.equal(await page.getAttribute('#result', 'data-view-id'), 'acme-view');
    assert.equal(await page.locator('#result section.view').getAttribute('data-kind'), 'acme.stage');
    assert.equal(await page.locator('#result table caption').textContent(), 'Data for Acme rows');
    assert.equal(await page.locator('#result table tbody tr').count(), 3);
    assert.equal(await page.locator('#result th[data-column="revenue"] button').textContent(), 'revenue');
    assert.deepEqual(await runAxe(), []);

    await renderStoredView(page, 'table-bare');
    assert.equal(await page.getAttribute('#result', 'data-renderer'), 'table-board');
    assert.equal(await page.locator('#result table caption').textContent(), 'Data for Bare rows');
    assert.equal(await page.locator('#result th').count(), 2);

    await renderStoredView(page, 'table-top');
    assert.equal(await page.getAttribute('#result', 'data-renderer'), 'acme-top');

    await renderStoredView(page, 'chart-bare');
    assert.match(
      (await page.locator('#error').textContent()) ?? '',
      /E_UI_NO_MODULE: renderer chart-server has no browser module/,
    );
    assert.equal(await page.locator('#result').isVisible(), false);

    await renderStoredView(page, 'missing-view');
    assert.match((await page.locator('#error').textContent()) ?? '', /E_VIEW_NOT_FOUND/);
    assert.equal(await page.locator('#result').isVisible(), false);

    await renderStoredView(page, '');
    assert.match((await page.locator('#error').textContent()) ?? '', /E_VIEW_BAD_INPUT: view id is required/);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench table views sort and page rows with accessible controls', async () => {
  const ts = await start();
  assert.equal(await api(ts.base, 'POST', '/tables', { tableName: 'orders', key: { partitionKey: 'region' } }), 202);
  for (const [region, revenue] of [
    ['East', 120],
    ['West', 80],
    ['North', 60],
    ['South', 150],
    ['Central', 95],
  ] as const) {
    assert.equal(await api(ts.base, 'PUT', `/tables/orders/items/${region}`, { region, revenue }), 200);
  }
  const compiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
    question: 'Revenue by region',
    query: { lang: 'sql', tables: ['orders'], text: 'SELECT region, revenue FROM orders' },
  });
  const queryRef = String((compiled.view as { payload: { queryRef: string } }).payload.queryRef);
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'orders-table',
    kind: 'workbench.table',
    title: 'Orders',
    payload: { queryRef, columns: ['region', 'revenue'], alt: 'Orders rows', pageSize: 2 },
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'bad-page-table',
    kind: 'workbench.table',
    payload: { queryRef, alt: 'Bad paging', pageSize: 0 },
  });

  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    await renderStoredView(page, 'orders-table');
    assert.equal(await page.getAttribute('#result', 'data-renderer'), 'table-board');
    const rowsText = async (): Promise<string[]> =>
      page.locator('#result table tbody tr').allTextContents();
    assert.deepEqual(await rowsText(), ['Central95', 'East120']);
    const statusText = async (): Promise<string> =>
      (await page.locator('#result .table-status').textContent()) ?? '';
    assert.equal(await statusText(), 'Page 1 of 3 (rows 1-2 of 5)');
    assert.equal(await page.locator('#result .table-pager button:disabled').count(), 1);
    assert.equal(await page.locator('#result .table-pager button').first().isDisabled(), true);

    await page.click('#result .table-pager button:has-text("Next")');
    assert.deepEqual(await rowsText(), ['North60', 'South150']);
    assert.equal(await statusText(), 'Page 2 of 3 (rows 3-4 of 5)');
    await page.click('#result .table-pager button:has-text("Next")');
    assert.deepEqual(await rowsText(), ['West80']);
    assert.equal(await statusText(), 'Page 3 of 3 (rows 5-5 of 5)');
    assert.equal(await page.locator('#result .table-pager button').last().isDisabled(), true);
    await page.click('#result .table-pager button:has-text("Previous")');
    assert.deepEqual(await rowsText(), ['North60', 'South150']);
    assert.equal(await statusText(), 'Page 2 of 3 (rows 3-4 of 5)');

    const revenueSort = page.locator('#result th[data-column="revenue"] button');
    await revenueSort.click();
    assert.equal(await page.locator('#result th[data-column="revenue"]').getAttribute('aria-sort'), 'ascending');
    assert.equal(await page.locator('#result th[data-column="region"]').getAttribute('aria-sort'), 'none');
    assert.deepEqual(await rowsText(), ['North60', 'West80']);
    assert.equal(await statusText(), 'Page 1 of 3 (rows 1-2 of 5)');
    await page.click('#result .table-pager button:has-text("Next")');
    assert.deepEqual(await rowsText(), ['Central95', 'East120']);
    await revenueSort.click();
    assert.equal(await page.locator('#result th[data-column="revenue"]').getAttribute('aria-sort'), 'descending');
    assert.deepEqual(await rowsText(), ['South150', 'East120']);
    await page.click('#result .table-pager button:has-text("Next")');
    assert.deepEqual(await rowsText(), ['Central95', 'West80']);
    await revenueSort.click();
    assert.equal(await page.locator('#result th[data-column="revenue"]').getAttribute('aria-sort'), 'none');
    assert.deepEqual(await rowsText(), ['Central95', 'East120']);
    await page.click('#result .table-pager button:has-text("Next")');
    await page.click('#result .table-pager button:has-text("Next")');
    assert.deepEqual(await rowsText(), ['West80']);
    assert.equal(await statusText(), 'Page 3 of 3 (rows 5-5 of 5)');

    const regionSort = page.locator('#result th[data-column="region"] button');
    await regionSort.click();
    assert.equal(await page.locator('#result th[data-column="region"]').getAttribute('aria-sort'), 'ascending');
    assert.deepEqual(await rowsText(), ['Central95', 'East120']);
    await page.click('#result .table-pager button:has-text("Next")');
    assert.deepEqual(await rowsText(), ['North60', 'South150']);
    await page.click('#result .table-pager button:has-text("Next")');
    assert.deepEqual(await rowsText(), ['West80']);
    assert.equal(await statusText(), 'Page 3 of 3 (rows 5-5 of 5)');
    await page.click('#result .table-pager button:has-text("Previous")');
    await page.click('#result .table-pager button:has-text("Previous")');
    assert.equal(await page.locator('#result .table-pager button').first().isDisabled(), true);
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
    assert.ok(mobileScrollWidth <= 420, `paged table overflows the 420px viewport: ${mobileScrollWidth}`);
    assert.deepEqual(await runAxe(), []);
    await page.setViewportSize({ width: 1280, height: 900 });

    await renderStoredView(page, 'bad-page-table');
    assert.match((await page.locator('#error').textContent()) ?? '', /E_UI_BAD_PAGE_SIZE/);
    assert.equal(await page.locator('#result').isVisible(), false);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench table views resize columns and delegate sorting to the server', async () => {
  const ts = await start();
  assert.equal(await api(ts.base, 'POST', '/tables', { tableName: 'orders', key: { partitionKey: 'region' } }), 202);
  for (const [region, revenue] of [
    ['East', 120],
    ['West', 80],
    ['North', 60],
    ['South', 150],
    ['Central', 95],
  ] as const) {
    assert.equal(await api(ts.base, 'PUT', `/tables/orders/items/${region}`, { region, revenue }), 200);
  }
  const compiled = await apiResults(ts.base, 'POST', '/workbench/charts/compile', {
    question: 'Revenue by region',
    query: { lang: 'sql', tables: ['orders'], text: 'SELECT region, revenue FROM orders' },
  });
  const queryRef = String((compiled.view as { payload: { queryRef: string } }).payload.queryRef);
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'orders-server-sort',
    kind: 'workbench.table',
    title: 'Orders',
    payload: {
      queryRef,
      columns: ['region', 'revenue'],
      alt: 'Orders rows',
      pageSize: 2,
      columnWidths: { region: 140, revenue: 90 },
      serverSort: true,
    },
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'bad-width-column',
    kind: 'workbench.table',
    payload: { queryRef, columnWidths: { missing: 100 } },
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'bad-width-value',
    kind: 'workbench.table',
    payload: { queryRef, columnWidths: { region: 12 } },
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'bad-width-shape',
    kind: 'workbench.table',
    payload: { queryRef, columnWidths: [140] },
  });
  await apiResults(ts.base, 'POST', '/workbench/views', {
    viewId: 'bad-server-sort',
    kind: 'workbench.table',
    payload: { queryRef, serverSort: 'yes' },
  });

  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    for (const [viewId, expected] of [
      ['bad-width-column', /E_UI_BAD_COLUMN_WIDTHS: columnWidths references unknown column missing/],
      ['bad-width-value', /E_UI_BAD_COLUMN_WIDTHS: width for region must be an integer between 32 and 1200/],
      ['bad-width-shape', /E_UI_BAD_COLUMN_WIDTHS: columnWidths must be an object keyed by column/],
      ['bad-server-sort', /E_UI_BAD_SERVER_SORT: serverSort must be a boolean/],
    ] as const) {
      await renderStoredView(page, viewId);
      assert.match((await page.locator('#error').textContent()) ?? '', expected);
      assert.equal(await page.locator('#result').isVisible(), false);
    }

    await renderStoredView(page, 'orders-server-sort');
    assert.equal(await page.getAttribute('#result', 'data-renderer'), 'table-board');
    assert.equal(await page.locator('#result colgroup col').count(), 2);
    assert.equal(
      await page
        .locator('#result col[data-column="region"]')
        .evaluate((node) => (node as unknown as { style: { width: string } }).style.width),
      '140px',
    );
    assert.equal(await page.locator('#result th[data-column="region"]').getAttribute('data-width'), '140');
    const resizeHandle = page.locator('#result th[data-column="revenue"] .col-resize');
    assert.equal(await resizeHandle.getAttribute('role'), 'separator');
    assert.equal(await resizeHandle.getAttribute('aria-valuenow'), '90');
    assert.equal(await resizeHandle.getAttribute('aria-label'), 'Resize revenue column');

    const rowsText = async (): Promise<string[]> =>
      page.locator('#result table tbody tr').allTextContents();
    assert.deepEqual(await rowsText(), ['Central95', 'East120']);

    await resizeHandle.scrollIntoViewIfNeeded();
    const box = await resizeHandle.boundingBox();
    assert.ok(box !== null);
    const originX = Math.round(box.x + box.width / 2);
    const originY = Math.round(box.y + box.height / 2);
    await page.mouse.move(originX, originY);
    await page.mouse.down();
    await page.mouse.move(originX + 37, originY);
    await page.mouse.up();
    assert.equal(await page.locator('#result th[data-column="revenue"]').getAttribute('data-width'), '127');
    assert.equal(await resizeHandle.getAttribute('aria-valuenow'), '127');

    const regionHandle = page.locator('#result th[data-column="region"] .col-resize');
    await regionHandle.focus();
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.locator('#result th[data-column="region"]').getAttribute('data-width'), '124');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#result th[data-column="region"]').getAttribute('data-width'), '140');
    assert.deepEqual(await runAxe(), []);

    const dataRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/workbench/data/')) dataRequests.push(request.url());
    });
    const revenueToggle = page.locator('#result th[data-column="revenue"] button');
    await revenueToggle.click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as { document: { querySelector: (query: string) => unknown } };
      return (
        scope.document.querySelector('#result table[data-sort-column="revenue"][data-sort-order="asc"]') !==
        null
      );
    });
    assert.equal(await page.locator('#result th[data-column="revenue"]').getAttribute('aria-sort'), 'ascending');
    assert.deepEqual(await rowsText(), ['North60', 'West80']);
    assert.equal(await page.locator('#result .table-status').textContent(), 'Page 1 of 3 (rows 1-2 of 5)');
    assert.ok(dataRequests.some((url) => url.includes('sort=revenue') && url.includes('order=asc')));

    await revenueToggle.click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as { document: { querySelector: (query: string) => unknown } };
      return (
        scope.document.querySelector('#result table[data-sort-column="revenue"][data-sort-order="desc"]') !==
        null
      );
    });
    assert.equal(
      await page.locator('#result th[data-column="revenue"]').getAttribute('aria-sort'),
      'descending',
    );
    assert.deepEqual(await rowsText(), ['South150', 'East120']);
    assert.ok(dataRequests.some((url) => url.includes('sort=revenue') && url.includes('order=desc')));

    await revenueToggle.click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as { document: { querySelector: (query: string) => unknown } };
      return scope.document.querySelector('#result table[data-sort-column]') === null;
    });
    assert.equal(await page.locator('#result th[data-column="revenue"]').getAttribute('aria-sort'), 'none');
    assert.deepEqual(await rowsText(), ['Central95', 'East120']);

    await page.setViewportSize({ width: 420, height: 900 });
    const mobileScrollWidth = await page.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { scrollWidth: number } };
        }
      ).document;
      return doc.documentElement.scrollWidth;
    });
    assert.ok(mobileScrollWidth <= 420, `resizable table overflows the 420px viewport: ${mobileScrollWidth}`);
    assert.deepEqual(await runAxe(), []);
    await page.setViewportSize({ width: 1280, height: 900 });

    assert.equal(await api(ts.base, 'DELETE', `/workbench/data/${encodeURIComponent(queryRef)}`), 200);
    await revenueToggle.click();
    await page.waitForSelector('#result .table-error[role="alert"]');
    assert.match((await page.locator('#result .table-error').textContent()) ?? '', /E_NOT_FOUND/);
    assert.equal(await page.locator('#result th[data-column="revenue"]').getAttribute('aria-sort'), 'none');
    assert.deepEqual(await rowsText(), ['Central95', 'East120']);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench replication panel lists conflicts and resolves them through the audited route', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-replication-'));
  const baseMs = Date.parse('2026-12-30T00:00:00.000Z');
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    clusterClock: { nodeId: 'node-a', now: () => baseMs },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: () => baseMs + 5 },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const local = await fetch(`${base}/cluster/replication/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'bucket', key: 'obj', sha256: 'a'.repeat(64), size: 10 }),
    });
    assert.equal(local.status, 201);
    const merged = await fetch(`${base}/cluster/replication/merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        peerId: 'node-b',
        records: [
          {
            target: 'bucket',
            key: 'obj',
            sha256: 'b'.repeat(64),
            size: 20,
            deleted: false,
            origin: 'node-b',
            stamp: `${baseMs}-1-node-b`,
            floor: `${baseMs}-0-node-b`,
          },
        ],
      }),
    });
    assert.equal(merged.status, 200);

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#replication-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    assert.match(
      (await page.locator('#replication-summary').textContent()) ?? '',
      /1 record\(s\), 1 active conflict\(s\), 0 resolution\(s\)/,
    );
    assert.equal(await page.locator('#replication-conflicts li').count(), 1);
    assert.match(
      (await page.locator('#replication-conflicts li').textContent()) ?? '',
      /c1 \| bucket\/obj \| rule stamp \| winner node-b/,
    );

    await page.click('button[data-conflict-id="c1"][data-decision="loser"]');
    await page.waitForSelector('#replication-resolve-status:has-text("Recorded loser for c1.")');
    assert.equal(
      await page.locator('#replication-conflicts li').textContent(),
      'No active conflicts.',
    );
    assert.match(
      (await page.locator('#replication-resolutions li').textContent()) ?? '',
      /c1 \| bucket\/obj \| loser \| root@platform/,
    );
    assert.match(
      (await page.locator('#replication-records-body tr').textContent()) ?? '',
      /bucketobjlive/,
    );
    const listed = await fetch(`${base}/cluster/replication/records?target=bucket`);
    const listedBody = (await listed.json()) as {
      results: { records: Record<string, unknown>[] };
    };
    assert.equal(listedBody.results.records[0]?.['sha256'], 'a'.repeat(64));
    assert.equal(listedBody.results.records[0]?.['origin'], 'node-a');
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench replication panel triggers peer sync and exposes sync health', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'novadb-wb-sync-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'novadb-wb-sync-b-'));
  const baseMs = Date.parse('2026-12-31T00:00:00.000Z');
  const fixedNow = (): number => baseMs;
  const configB = parseUserConfig({
    dataDir: dirB,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const serverB = createNovaServer(configB, {
    clusterClock: { nodeId: 'node-b', now: fixedNow },
    clusterReplication: { capacity: 8, now: () => baseMs + 20 },
  });
  const listenB = await serverB.listen();
  const baseB = `http://${listenB.host}:${listenB.port}`;
  const configA = parseUserConfig({
    dataDir: dirA,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const serverA = createNovaServer(configA, {
    clusterClock: { nodeId: 'node-a', now: fixedNow },
    clusterReplication: { capacity: 8, now: () => baseMs + 20 },
    clusterReplicationSync: {
      peers: [{ peerId: 'node-b', baseUrl: baseB }],
      intervalMs: null,
      now: fixedNow,
      timeoutMs: 1000,
    },
  });
  const listenA = await serverA.listen();
  const baseA = `http://${listenA.host}:${listenA.port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const remoteWrite = await fetch(`${baseB}/cluster/replication/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target: 'bucket',
        key: 'remote-obj',
        sha256: 'd'.repeat(64),
        size: 12,
      }),
    });
    assert.equal(remoteWrite.status, 201);

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${baseA}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#replication-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    assert.match(
      (await page.locator('#replication-summary').textContent()) ?? '',
      /0 record\(s\), 0 active conflict\(s\), 0 resolution\(s\)/,
    );
    assert.match(
      (await page.locator('#replication-sync').textContent()) ?? '',
      /Sync node-a: node-b healthy \(pulled 0, pushed 0, conflicts 0, cursor none\); interval manual\./,
    );
    assert.match(
      (await page.locator('#replication-peers').textContent()) ?? '',
      /Peer directory: 1 configured, discovered none; refreshed never; seeds node-b ok\./,
    );
    assert.equal(await page.locator('#replication-sync-now').isVisible(), true);

    await page.click('#replication-sync-now');
    await page.waitForSelector('#replication-sync-status:has-text("Sync completed.")');
    assert.match(
      (await page.locator('#replication-summary').textContent()) ?? '',
      /1 record\(s\), 0 active conflict\(s\), 0 resolution\(s\)/,
    );
    assert.match(
      (await page.locator('#replication-sync').textContent()) ?? '',
      /Sync node-a: node-b healthy \(pulled 1, pushed 0, conflicts 0, cursor 1\); interval manual\./,
    );
    const rowText = (await page.locator('#replication-records-body tr').textContent()) ?? '';
    assert.match(rowText, /bucketremote-objlive/);
    assert.match(rowText, /node-b/);
    assert.equal(await page.locator('#replication-peers-refresh').isVisible(), true);
    await page.click('#replication-peers-refresh');
    await page.waitForSelector('#replication-peers-status:has-text("Peer directory refreshed.")');
    assert.match(
      (await page.locator('#replication-peers').textContent()) ?? '',
      /Peer directory: 1 configured, discovered none; refreshed 1798675200000; consecutive failures 1; seeds node-b failing \(1\)\./,
    );
    const listed = await fetch(`${baseA}/cluster/replication/records?target=bucket`);
    const listedBody = (await listed.json()) as {
      results: { records: Record<string, unknown>[] };
    };
    assert.equal(listedBody.results.records[0]?.['origin'], 'node-b');

    assert.equal(
      await page.locator('#overview-cluster-status').textContent(),
      'Cluster overview not loaded.',
    );
    assert.equal(await page.locator('#overview-cluster-cards li').count(), 0);
    await page.click('#overview-cluster-refresh');
    await page.waitForSelector('#overview-cluster-status[data-state="ready"]');
    assert.equal(
      await page.locator('#overview-cluster-status').textContent(),
      'Cluster overview loaded: 2 of 2 node(s) reachable.',
    );
    assert.equal(await page.locator('#overview-cluster-cards li').count(), 6);
    assert.match(
      (await page.locator('li[data-overview-cluster-card="fleet"]').textContent()) ?? '',
      /Fleet2 of 2 node\(s\) reachable\./,
    );
    assert.equal(await page.locator('#overview-cluster-nodes tr').count(), 2);
    const clusterRows = await page.locator('#overview-cluster-nodes tr').allTextContents();
    assert.match(clusterRows[0] ?? '', /node-a \(this node\)Local/);
    assert.match(clusterRows[1] ?? '', /node-bReachable/);
    assert.match(clusterRows[1] ?? '', /request\(s\).*query request\(s\).*/);
    assert.equal(
      await page.locator('#overview-cluster-filter-status').textContent(),
      'Showing 2 of 2 node(s).',
    );
    await page.fill('#overview-cluster-filter', 'node-b');
    assert.equal(await page.locator('#overview-cluster-nodes tr').count(), 1);
    assert.equal(
      await page.locator('#overview-cluster-filter-status').textContent(),
      'Showing 1 of 2 node(s).',
    );
    await page.fill('#overview-cluster-filter', 'missing-node');
    assert.equal(await page.locator('#overview-cluster-nodes tr').count(), 0);
    assert.equal(
      await page.locator('#overview-cluster-filter-status').textContent(),
      'Showing 0 of 2 node(s).',
    );
    await page.fill('#overview-cluster-filter', '');
    await page.selectOption('#overview-cluster-sort', 'latency');
    const latencyRows = await page.locator('#overview-cluster-nodes tr').allTextContents();
    assert.match(latencyRows[0] ?? '', /node-bReachable/);
    assert.match(latencyRows[1] ?? '', /node-a \(this node\)Local/);
    await page.selectOption('#overview-cluster-direction', 'desc');
    const latencyDescRows = await page.locator('#overview-cluster-nodes tr').allTextContents();
    assert.match(latencyDescRows[0] ?? '', /node-bReachable/);
    assert.match(latencyDescRows[1] ?? '', /node-a \(this node\)Local/);
    await page.selectOption('#overview-cluster-sort', 'node');
    const nodeDescRows = await page.locator('#overview-cluster-nodes tr').allTextContents();
    assert.match(nodeDescRows[0] ?? '', /node-bReachable/);
    assert.match(nodeDescRows[1] ?? '', /node-a \(this node\)Local/);
    await page.selectOption('#overview-cluster-sort', 'requests');
    assert.equal(await page.locator('#overview-cluster-nodes tr').count(), 2);
    await page.selectOption('#overview-cluster-sort', 'position');
    await page.selectOption('#overview-cluster-direction', 'asc');

    await page.click('#overview-refresh');
    await page.waitForSelector('#overview-status[data-state="ready"]');
    await page.click('#overview-history-refresh');
    await page.waitForSelector('#overview-history-status[data-state="ready"]');
    const historyStatus = (await page.locator('#overview-history-status').textContent()) ?? '';
    const historyMatch = /^Overview history loaded: (\d+) of (\d+) recorded sample\(s\) shown, 0 evicted\.$/.exec(
      historyStatus,
    );
    assert.ok(historyMatch !== null, historyStatus);
    assert.equal(Number(historyMatch[1]), Number(historyMatch[2]));
    assert.equal(Number(historyMatch[1]) >= 3, true);
    assert.equal(await page.locator('#overview-history-rows tr').count(), Number(historyMatch[1]));
    assert.equal(await page.locator('#overview-history-chart svg polyline.history-series-requests').count(), 1);
    assert.equal(await page.locator('#overview-history-chart svg polyline.history-series-rows').count(), 1);
    assert.match(
      (await page.locator('#overview-history-rows tr').last().textContent()) ?? '',
      /T\d{2}:\d{2}:\d{2}\.\d{3}Z/,
    );
    await page.selectOption('#overview-history-scope', 'cluster');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').startsWith('Cluster overview history loaded:');
    });
    const clusterHistoryStatus = (await page.locator('#overview-history-status').textContent()) ?? '';
    assert.match(
      clusterHistoryStatus,
      /^Cluster overview history loaded: \d+ of \d+ merged sample\(s\) shown across 2\/2 node\(s\), 0 failed, 0 evicted\.$/,
    );
    assert.equal(await page.locator('#overview-history-cluster-panel').isHidden(), false);
    assert.equal(await page.locator('#overview-history-cluster-rows tr').count(), 2);
    const clusterHistoryRows = await page.locator('#overview-history-cluster-rows tr').allTextContents();
    assert.match(clusterHistoryRows[0] ?? '', /node-a.*local.*ok/);
    assert.match(clusterHistoryRows[1] ?? '', /node-b.*peer.*ok/);
    await page.fill('#overview-history-limit', '1');
    await page.dispatchEvent('#overview-history-limit', 'change');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && /^Cluster overview history loaded: 1 of \d+ merged sample/.test(node.textContent ?? '');
    });
    const clusterPagedStatus = (await page.locator('#overview-history-status').textContent()) ?? '';
    const clusterPagedMatch = /^Cluster overview history loaded: 1 of (\d+) merged sample\(s\) shown across 2\/2 node\(s\), 0 failed, 0 evicted\.$/.exec(
      clusterPagedStatus,
    );
    assert.ok(clusterPagedMatch !== null, clusterPagedStatus);
    const clusterMatched = Number(clusterPagedMatch[1]);
    assert.equal(await page.locator('#overview-history-older').isDisabled(), false);
    assert.ok((await page.locator('#overview-history-older').getAttribute('data-next-before')) !== '');
    let clusterOlderLoads = 0;
    while (!(await page.locator('#overview-history-older').isDisabled()) && clusterOlderLoads < 60) {
      const previous = (await page.locator('#overview-history-older').getAttribute('data-next-before')) ?? '';
      await page.click('#overview-history-older');
      await page.waitForFunction(
        (before: string) => {
          const scope = globalThis as unknown as {
            document: {
              querySelector: (query: string) => {
                dataset?: Record<string, string>;
                disabled?: boolean;
              } | null;
            };
          };
          const button = scope.document.querySelector('#overview-history-older');
          const status = scope.document.querySelector('#overview-history-status');
          if (button === null) return false;
          if ((button.dataset?.nextBefore ?? '') !== before) return true;
          return status !== null && status.dataset?.state === 'error';
        },
        previous,
      );
      if (
        (await page.locator('#overview-history-status').getAttribute('data-state')) === 'error'
      ) {
        const message = await page.locator('#overview-history-error').textContent();
        throw new Error(`cluster load older failed: ${message ?? ''}`);
      }
      clusterOlderLoads += 1;
    }
    assert.equal(clusterOlderLoads, clusterMatched - 1);
    assert.equal(await page.locator('#overview-history-older').isDisabled(), true);
    assert.equal(
      await page.locator('#overview-history-status').textContent(),
      `Cluster overview history loaded: ${clusterMatched} of ${clusterMatched} merged sample(s) shown across 2/2 node(s), 0 failed, 0 evicted.`,
    );
    await page.fill('#overview-history-limit', '60');
    await page.dispatchEvent('#overview-history-limit', 'change');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && /^Cluster overview history loaded: \d+ of \d+ merged sample/.test(node.textContent ?? '');
    });
    await page.selectOption('#overview-history-scope', 'local');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').startsWith('Overview history loaded:');
    });
    assert.equal(await page.locator('#overview-history-cluster-panel').isHidden(), true);
    assert.equal(await page.locator('#overview-history-cluster-rows tr').count(), 0);
    await page.selectOption('#overview-history-range', '5m');
    assert.equal(await page.locator('#overview-history-rows tr').count(), Number(historyMatch[1]));
    await page.selectOption('#overview-history-range', 'all');
    await page.selectOption('#overview-history-step', '10000');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').includes('point(s) from');
    });
    const aggregatedStatus = (await page.locator('#overview-history-status').textContent()) ?? '';
    const aggregatedMatch = /^Overview history loaded: (\d+) point\(s\) from (\d+) sample\(s\), 0 evicted\.$/.exec(
      aggregatedStatus,
    );
    assert.ok(aggregatedMatch !== null, aggregatedStatus);
    assert.equal(Number(aggregatedMatch[2]), Number(historyMatch[1]));
    assert.equal(
      await page.locator('#overview-history-rows tr').count(),
      Number(aggregatedMatch[1]),
    );
    await page.selectOption('#overview-history-step', 'raw');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').includes('recorded sample');
    });

    assert.equal(await page.locator('#overview-history-older').isDisabled(), true);
    const retainedSamples = Number(historyMatch[1]);
    await page.fill('#overview-history-limit', '1');
    await page.dispatchEvent('#overview-history-limit', 'change');
    await page.waitForFunction(
      (expected: string) => {
        const node = (
          globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
        ).document.querySelector('#overview-history-status');
        return node !== null && (node.textContent ?? '') === expected;
      },
      `Overview history loaded: 1 of ${retainedSamples} recorded sample(s) shown, 0 evicted.`,
    );
    assert.equal(await page.locator('#overview-history-older').isDisabled(), false);
    const firstCursor = await page.locator('#overview-history-older').getAttribute('data-next-before');
    assert.ok(firstCursor !== null && /^\d+$/.test(firstCursor));
    let olderLoads = 0;
    while (!(await page.locator('#overview-history-older').isDisabled()) && olderLoads < 40) {
      const previous = (await page.locator('#overview-history-older').getAttribute('data-next-before')) ?? '';
      await page.click('#overview-history-older');
      await page.waitForFunction(
        (before: string) => {
          const scope = globalThis as unknown as {
            document: {
              querySelector: (query: string) => {
                dataset?: Record<string, string>;
                disabled?: boolean;
              } | null;
            };
          };
          const button = scope.document.querySelector('#overview-history-older');
          const status = scope.document.querySelector('#overview-history-status');
          if (button === null) return false;
          if ((button.dataset?.nextBefore ?? '') !== before) return true;
          return status !== null && status.dataset?.state === 'error';
        },
        previous,
      );
      if (
        (await page.locator('#overview-history-status').getAttribute('data-state')) === 'error'
      ) {
        const message = await page.locator('#overview-history-error').textContent();
        throw new Error(`load older failed: ${message ?? ''}`);
      }
      olderLoads += 1;
    }
    assert.equal(olderLoads, retainedSamples - 1);
    assert.equal(await page.locator('#overview-history-older').isDisabled(), true);
    assert.equal(
      await page.locator('#overview-history-status').textContent(),
      `Overview history loaded: ${retainedSamples} of ${retainedSamples} recorded sample(s) shown, 0 evicted.`,
    );
    await page.evaluate(() => {
      const chart = (
        globalThis as unknown as {
          document: { querySelector: (query: string) => { dataset: Record<string, string> } | null };
        }
      ).document.querySelector('#overview-history-chart');
      if (chart !== null) chart.dataset.aggregate = 'pending-restore';
    });
    await page.fill('#overview-history-limit', '60');
    await page.dispatchEvent('#overview-history-limit', 'change');
    await page.waitForFunction(
      (expected: string) => {
        const scope = globalThis as unknown as {
          document: {
            querySelector: (query: string) => { dataset?: Record<string, string>; textContent?: string | null } | null;
          };
        };
        const chart = scope.document.querySelector('#overview-history-chart');
        const status = scope.document.querySelector('#overview-history-status');
        return (
          chart !== null &&
          chart.dataset?.aggregate === 'last' &&
          status !== null &&
          (status.textContent ?? '') === expected
        );
      },
      `Overview history loaded: ${retainedSamples} of ${retainedSamples} recorded sample(s) shown, 0 evicted.`,
    );

    const chartBox = await page.locator('#overview-history-chart svg').boundingBox();
    assert.ok(chartBox !== null);
    await page.mouse.move(chartBox.x + chartBox.width * 0.5, chartBox.y + chartBox.height * 0.5);
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-inspector');
      return node !== null && (node.textContent ?? '').startsWith('Point ');
    });
    assert.match(
      (await page.locator('#overview-history-inspector').textContent()) ?? '',
      /requests \d+ \(\+\d+\), queries \d+ \(\+\d+\), rows \d+ \(\+\d+\), errors \d+, pending approvals \d+, samples \d+\.$/,
    );
    assert.equal(
      await page.locator('#overview-history-chart [data-history-tooltip]').getAttribute('visibility'),
      'visible',
    );
    assert.match(
      (await page.locator('#overview-history-chart [data-history-tooltip] text').textContent()) ?? '',
      /T\d{2}:\d{2}:\d{2}\.\d{3}Z \+req \d+ \+rows \d+/,
    );

    await page.selectOption('#overview-history-aggregate', 'avg');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { dataset?: Record<string, string> } | null } }
      ).document.querySelector('#overview-history-chart');
      return node !== null && node.dataset?.aggregate === 'avg';
    });
    await page.selectOption('#overview-history-aggregate', 'last');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { dataset?: Record<string, string> } | null } }
      ).document.querySelector('#overview-history-chart');
      return node !== null && node.dataset?.aggregate === 'last';
    });
    assert.equal(await page.locator('#overview-history-aggregate option').count(), 7);
    const firstHistoryCells = await page
      .locator('#overview-history-rows tr')
      .first()
      .locator('td')
      .allTextContents();
    assert.equal(firstHistoryCells.length, 9);
    assert.match(firstHistoryCells[4] ?? '', /^\d+(\.\d+)?$/);

    await page.selectOption('#overview-history-step', '10000');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').includes('point(s) from');
    });
    await page.selectOption('#overview-history-aggregate', 'p95');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { dataset?: Record<string, string> } | null } }
      ).document.querySelector('#overview-history-chart');
      return node !== null && node.dataset?.aggregate === 'p95';
    });
    await page.fill('#overview-history-view-name', 'Peak 95');
    await page.click('#overview-history-view-save');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-views-status');
      return node !== null && (node.textContent ?? '') === 'Saved views loaded: 1 view(s).';
    });
    assert.equal(await page.locator('#overview-history-view-rows tr').count(), 1);
    const savedViewText = (await page.locator('#overview-history-view-rows tr').textContent()) ?? '';
    assert.match(savedViewText, /Peak 95/);
    assert.match(savedViewText, /10 second bucket\(s\)/);
    assert.match(savedViewText, /p95/);
    assert.equal(await page.locator('#overview-history-view-name').inputValue(), '');
    const savedViewCells = await page
      .locator('#overview-history-view-rows tr')
      .first()
      .locator('td')
      .allTextContents();
    assert.equal(savedViewCells.length, 8);
    assert.deepEqual(savedViewCells.slice(0, 3), ['Peak 95', 'shared', 'root@platform']);
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-view-audit-status');
      return node !== null && (node.textContent ?? '') === 'View audit loaded: 1 of 1 event(s).';
    });
    const savedAuditCells = await page
      .locator('#overview-history-view-audit-rows tr')
      .first()
      .locator('td')
      .allTextContents();
    assert.equal(savedAuditCells.length, 7);
    assert.deepEqual(savedAuditCells.slice(2, 6), [
      'view.saved',
      'Peak 95',
      'shared',
      'root@platform',
    ]);

    await page.selectOption('#overview-history-step', 'raw');
    await page.selectOption('#overview-history-aggregate', 'last');
    await page.fill('#overview-history-limit', '30');
    await page.click('#overview-history-view-rows button[data-history-view-action="apply"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { dataset?: Record<string, string> } | null } }
      ).document.querySelector('#overview-history-chart');
      return node !== null && node.dataset?.aggregate === 'p95';
    });
    assert.equal(await page.locator('#overview-history-step').inputValue(), '10000');
    assert.equal(await page.locator('#overview-history-limit').inputValue(), '60');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').includes('point(s) from');
    });

    await page.click('#overview-history-view-rows button[data-history-view-action="delete"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-views-status');
      return node !== null && (node.textContent ?? '') === 'Saved views loaded: 0 view(s).';
    });
    assert.equal(
      await page.locator('#overview-history-view-rows tr').textContent(),
      'No saved views yet.',
    );
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-view-audit-status');
      return node !== null && (node.textContent ?? '') === 'View audit loaded: 2 of 2 event(s).';
    });

    await page.selectOption('#overview-history-view-visibility', 'private');
    await page.fill('#overview-history-view-name', 'Private peak');
    await page.click('#overview-history-view-save');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-views-status');
      return node !== null && (node.textContent ?? '') === 'Saved views loaded: 1 view(s).';
    });
    const privateCells = await page
      .locator('#overview-history-view-rows tr')
      .first()
      .locator('td')
      .allTextContents();
    assert.deepEqual(privateCells.slice(0, 3), ['Private peak', 'private', 'root@platform']);
    await page.selectOption('#overview-history-views-scope', 'shared');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-views-status');
      return node !== null && (node.textContent ?? '') === 'Saved views loaded: 0 view(s).';
    });
    await page.selectOption('#overview-history-views-scope', 'mine');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-views-status');
      return node !== null && (node.textContent ?? '') === 'Saved views loaded: 1 view(s).';
    });
    await page.selectOption('#overview-history-views-scope', 'all');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-view-rows tr td');
      return node !== null && (node.textContent ?? '') === 'Private peak';
    });
    await page.click('#overview-history-view-rows button[data-history-view-action="delete"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-views-status');
      return node !== null && (node.textContent ?? '') === 'Saved views loaded: 0 view(s).';
    });
    await page.selectOption('#overview-history-view-visibility', 'shared');
    await page.click('#overview-history-view-audit-refresh');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-view-audit-status');
      return node !== null && (node.textContent ?? '') === 'View audit loaded: 4 of 4 event(s).';
    });
    assert.equal(await page.locator('#overview-history-view-audit-rows tr').count(), 4);
    await page.selectOption('#overview-history-step', 'raw');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').includes('recorded sample');
    });
    await page.selectOption('#overview-history-aggregate', 'last');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { dataset?: Record<string, string> } | null } }
      ).document.querySelector('#overview-history-chart');
      return node !== null && node.dataset?.aggregate === 'last';
    });

    const beforeZoom = await page.locator('#overview-history-rows tr').count();
    await page.locator('#overview-history-chart svg').scrollIntoViewIfNeeded();
    const zoomBox = await page.locator('#overview-history-chart svg').boundingBox();
    assert.ok(zoomBox !== null);
    await page.mouse.move(zoomBox.x + zoomBox.width * 0.1, zoomBox.y + zoomBox.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(zoomBox.x + zoomBox.width * 0.5, zoomBox.y + zoomBox.height * 0.5, {
      steps: 4,
    });
    await page.mouse.up();
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { dataset?: Record<string, string> } | null } }
      ).document.querySelector('#overview-history-chart');
      return node !== null && node.dataset?.windowed === 'true';
    });
    const zoomedRows = await page.locator('#overview-history-rows tr').count();
    assert.equal(zoomedRows < beforeZoom, true, `zoomed ${zoomedRows} of ${beforeZoom}`);
    assert.equal(await page.locator('#overview-history-reset-zoom').isDisabled(), false);
    await page.click('#overview-history-reset-zoom');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { dataset?: Record<string, string> } | null } }
      ).document.querySelector('#overview-history-chart');
      return node !== null && node.dataset?.windowed === 'false';
    });
    assert.equal(await page.locator('#overview-history-rows tr').count(), beforeZoom);
    assert.equal(await page.locator('#overview-history-reset-zoom').isDisabled(), true);

    await page.selectOption('#overview-history-step', '10000');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').includes('point(s) from');
    });
    const drillBox = await page.locator('#overview-history-chart svg').boundingBox();
    assert.ok(drillBox !== null);
    await page.mouse.click(drillBox.x + drillBox.width * 0.5, drillBox.y + drillBox.height * 0.5);
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').includes('Drilled into bucket.');
    });
    assert.equal(
      await page.locator('#overview-history-chart').getAttribute('data-drilldown'),
      'true',
    );
    assert.equal(await page.locator('#overview-history-reset-zoom').isDisabled(), false);
    await page.click('#overview-history-reset-zoom');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return (
        node !== null &&
        (node.textContent ?? '').includes('point(s) from') &&
        !(node.textContent ?? '').includes('Drilled into bucket.')
      );
    });
    await page.selectOption('#overview-history-step', 'raw');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-history-status');
      return node !== null && (node.textContent ?? '').includes('recorded sample');
    });
    await page.click('#overview-alerts-refresh');
    await page.waitForSelector('#overview-alerts-status[data-state="ready"]');
    assert.equal(
      await page.locator('#overview-alerts-status').textContent(),
      'Overview alerts loaded: 0 of 0 rule(s) firing, 0 pending, 0 transition(s) recorded.',
    );
    assert.equal(
      await page.locator('#overview-alert-history-rows tr').textContent(),
      'No alert transitions recorded yet.',
    );
    await page.fill('#overview-alert-id', 'demo-errors');
    await page.selectOption('#overview-alert-metric', 'requests.total');
    await page.selectOption('#overview-alert-comparator', 'gte');
    await page.fill('#overview-alert-threshold', '0');
    await page.selectOption('#overview-alert-severity', 'critical');
    await page.fill('#overview-alert-for', '0');
    await page.click('#overview-alert-form button[type="submit"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-alerts-status');
      return node !== null && (node.textContent ?? '').includes('1 of 1 rule');
    });
    assert.equal(
      await page.locator('#overview-alerts-status').textContent(),
      'Overview alerts loaded: 1 of 1 rule(s) firing, 0 pending, 1 transition(s) recorded.',
    );
    assert.equal(await page.locator('#overview-alert-rows tr').count(), 1);
    assert.equal(await page.locator('#overview-alert-rows tr[data-alert-state="firing"]').count(), 1);
    const alertRow = (await page.locator('#overview-alert-rows tr').textContent()) ?? '';
    assert.match(alertRow, /demo-errors/);
    assert.match(alertRow, /requests\.total/);
    assert.match(alertRow, /gte 0/);
    assert.match(alertRow, /critical/);
    assert.match(alertRow, /Firing/);
    assert.equal(await page.locator('#overview-alert-history-rows tr').count(), 1);
    const transitionRow = (await page.locator('#overview-alert-history-rows tr').textContent()) ?? '';
    assert.match(transitionRow, /demo-errors/);
    assert.match(transitionRow, /inactive -> firing/);
    assert.equal(
      await page.locator('#overview-alert-rows button[data-overview-alert-remove="demo-errors"]').count(),
      1,
    );
    await page.click('#overview-alert-rows button[data-overview-alert-remove="demo-errors"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-alerts-status');
      return node !== null && (node.textContent ?? '').includes('0 of 0 rule');
    });
    assert.equal(await page.locator('#overview-alert-rows tr').count(), 0);

    await page.fill('#overview-alert-id', 'slow-errors');
    await page.selectOption('#overview-alert-metric', 'requests.total');
    await page.selectOption('#overview-alert-comparator', 'gte');
    await page.fill('#overview-alert-threshold', '0');
    await page.fill('#overview-alert-for', '40');
    await page.click('#overview-alert-form button[type="submit"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-alerts-status');
      return node !== null && (node.textContent ?? '').includes('1 pending');
    });
    assert.equal(
      await page.locator('#overview-alerts-status').textContent(),
      'Overview alerts loaded: 0 of 1 rule(s) firing, 1 pending, 2 transition(s) recorded.',
    );
    assert.equal(await page.locator('#overview-alert-rows tr[data-alert-state="pending"]').count(), 1);
    assert.match((await page.locator('#overview-alert-rows tr').textContent()) ?? '', /Pending/);
    await page.waitForTimeout(80);
    await page.click('#overview-alerts-refresh');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-alerts-status');
      return node !== null && (node.textContent ?? '').includes('1 of 1 rule(s) firing, 0 pending');
    });
    assert.equal(
      await page.locator('#overview-alerts-status').textContent(),
      'Overview alerts loaded: 1 of 1 rule(s) firing, 0 pending, 3 transition(s) recorded.',
    );
    assert.equal(await page.locator('#overview-alert-rows tr[data-alert-state="firing"]').count(), 1);
    const latestTransition = (await page.locator('#overview-alert-history-rows tr').first().textContent()) ?? '';
    assert.match(latestTransition, /slow-errors/);
    assert.match(latestTransition, /pending -> firing/);
    await page.click('#overview-alert-rows button[data-overview-alert-remove="slow-errors"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-alerts-status');
      return node !== null && (node.textContent ?? '').includes('0 of 0 rule');
    });
    assert.equal(await page.locator('#overview-alert-rows tr').count(), 0);

    await page.click('#overview-receivers-refresh');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receivers-status');
      return node !== null && (node.textContent ?? '').includes('not configured');
    });
    assert.equal(
      await page.locator('#overview-receivers-status').textContent(),
      'Alert receivers are not configured on this node.',
    );
    await page.fill('#overview-receiver-name', 'pager');
    await page.fill('#overview-receiver-url', 'https://hooks.example.test/alerts');
    await page.click('#overview-receiver-form button[type="submit"]');
    await page.waitForSelector('#overview-receivers-error:not([hidden])');
    assert.match(
      (await page.locator('#overview-receivers-status').textContent()) ?? '',
      /Alert receiver could not be created\./,
    );
    await page.click('#overview-silences-refresh');
    await page.waitForSelector('#overview-silences-status[data-state="ready"]');
    assert.equal(
      await page.locator('#overview-silences-status').textContent(),
      'Alert silences loaded: 0 active.',
    );
    assert.equal(
      await page.locator('#overview-silence-rows tr').textContent(),
      'No alert silences scheduled.',
    );
    await page.fill('#overview-silence-id', 'window-one');
    await page.fill('#overview-silence-rule', 'slow-errors');
    await page.fill('#overview-silence-duration', '60000');
    await page.fill('#overview-silence-reason', 'ui window');
    await page.click('#overview-silence-form button[type="submit"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-silences-status');
      return node !== null && (node.textContent ?? '').includes('1 active');
    });
    assert.equal(await page.locator('#overview-silence-rows tr').count(), 1);
    const silenceRow = (await page.locator('#overview-silence-rows tr').textContent()) ?? '';
    assert.match(silenceRow, /window-one/);
    assert.match(silenceRow, /slow-errors/);
    assert.match(silenceRow, /ui window/);
    assert.match(silenceRow, /root@platform/);
    assert.equal(
      await page.locator('#overview-silence-rows button[data-overview-silence-remove="window-one"]').count(),
      1,
    );
    assert.equal(
      await page.locator('#overview-silence-rows button[data-overview-silence-extend="window-one"]').count(),
      1,
    );
    const beforeEndsAt = await page
      .locator('#overview-silence-rows button[data-overview-silence-extend="window-one"]')
      .getAttribute('data-overview-silence-ends-at');
    await page.click('#overview-silence-rows button[data-overview-silence-extend="window-one"]');
    await page.waitForFunction((previous) => {
      const node = (
        globalThis as unknown as {
          document: {
            querySelector: (query: string) => { getAttribute: (name: string) => string | null } | null;
          };
        }
      ).document.querySelector(
        '#overview-silence-rows button[data-overview-silence-extend="window-one"]',
      );
      return node !== null && node.getAttribute('data-overview-silence-ends-at') !== previous;
    }, beforeEndsAt);
    const afterEndsAt = await page
      .locator('#overview-silence-rows button[data-overview-silence-extend="window-one"]')
      .getAttribute('data-overview-silence-ends-at');
    assert.equal(Number(afterEndsAt) - Number(beforeEndsAt), 3_600_000);
    await page.click('#overview-silence-rows button[data-overview-silence-remove="window-one"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-silences-status');
      return node !== null && (node.textContent ?? '').includes('0 active');
    });
    assert.equal(
      await page.locator('#overview-silence-rows tr').textContent(),
      'No alert silences scheduled.',
    );
    await page.fill('#overview-silence-id', 'critical-window');
    await page.fill('#overview-silence-rule', '');
    await page.fill('#overview-silence-matchers', 'severity=critical');
    await page.fill('#overview-silence-duration', '60000');
    await page.fill('#overview-silence-reason', 'matcher window');
    await page.click('#overview-silence-form button[type="submit"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-silences-status');
      return node !== null && (node.textContent ?? '').includes('1 active');
    });
    const matcherRow = (await page.locator('#overview-silence-rows tr').textContent()) ?? '';
    assert.match(matcherRow, /critical-window/);
    assert.match(matcherRow, /Matching alerts \[severity=critical\]/);
    assert.match(matcherRow, /matcher window/);
    await page.click('#overview-silence-rows button[data-overview-silence-remove="critical-window"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-silences-status');
      return node !== null && (node.textContent ?? '').includes('0 active');
    });
    assert.equal(
      await page.locator('#overview-silence-rows tr').textContent(),
      'No alert silences scheduled.',
    );

    await page.click('#overview-deliveries-refresh');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-deliveries-status');
      return node !== null && (node.textContent ?? '').includes('not configured');
    });
    assert.equal(
      await page.locator('#overview-deliveries-status').textContent(),
      'Alert notifications are not configured on this node.',
    );

    // D-N14f: overview history export downloads schema 1 JSON and range deletion
    // removes local samples after confirmation.
    await page.selectOption('#overview-history-range', 'all');
    await page.selectOption('#overview-history-scope', 'local');
    const [historyDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#overview-history-export'),
    ]);
    assert.match(
      historyDownload.suggestedFilename(),
      /^overview-history-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/,
    );
    const historyDownloadPath = await historyDownload.path();
    assert.ok(historyDownloadPath !== null);
    const exportedHistory = JSON.parse(readFileSync(historyDownloadPath, 'utf8')) as {
      schema: number;
      range: { since: number | null; until: number | null };
      count: number;
      total: number;
      removed: number;
      samples: { at: number }[];
    };
    assert.equal(exportedHistory.schema, 1);
    assert.deepEqual(exportedHistory.range, { since: null, until: null });
    assert.ok(exportedHistory.count > 0);
    assert.equal(exportedHistory.removed, 0);
    assert.equal(exportedHistory.samples.length, exportedHistory.count);
    assert.equal(exportedHistory.total, exportedHistory.count);
    await page.waitForFunction(
      (count: number) => {
        const node = (
          globalThis as unknown as {
            document: { querySelector: (query: string) => { textContent: string | null } | null };
          }
        ).document.querySelector('#overview-history-retention-status');
        return (
          node !== null &&
          (node.textContent ?? '') ===
            `Overview history exported: ${count} sample(s) downloaded.`
        );
      },
      exportedHistory.count,
    );

    await page.selectOption('#overview-history-range', '5m');
    await page.click('#overview-history-preview');
    await page.waitForFunction(
      (count: number) => {
        const node = (
          globalThis as unknown as {
            document: { querySelector: (query: string) => { textContent: string | null } | null };
          }
        ).document.querySelector('#overview-history-retention-status');
        return (
          node !== null &&
          (node.textContent ?? '') ===
            `Overview history preview: ${count} sample(s) would be removed.`
        );
      },
      exportedHistory.count,
    );
    assert.equal(await page.locator('#overview-history-rows tr').count(), exportedHistory.count);
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as {
          document: { querySelector: (query: string) => { textContent: string | null } | null };
        }
      ).document.querySelector('#overview-history-audit-status');
      return node !== null && (node.textContent ?? '') === 'Deletion audit loaded: 1 of 1 event(s).';
    });
    assert.match(
      (await page.locator('#overview-history-audit-rows tr').textContent()) ?? '',
      /history\.previewed/,
    );
    page.once('dialog', (dialog) => {
      void dialog.accept();
    });
    await page.click('#overview-history-delete');
    await page.waitForFunction(
      (count: number) => {
        const node = (
          globalThis as unknown as {
            document: { querySelector: (query: string) => { textContent: string | null } | null };
          }
        ).document.querySelector('#overview-history-status');
        return (
          node !== null &&
          (node.textContent ?? '') ===
            `Overview history loaded: 0 of ${count} recorded sample(s) shown, 0 evicted.`
        );
      },
      exportedHistory.count,
    );
    assert.equal(
      await page.locator('#overview-history-retention-status').textContent(),
      `Overview history deletion: ${exportedHistory.count} sample(s) removed.`,
    );
    assert.equal(await page.locator('#overview-history-rows tr').count(), 0);
    const [postDeleteDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#overview-history-export'),
    ]);
    const postDeletePath = await postDeleteDownload.path();
    assert.ok(postDeletePath !== null);
    const postDeleteExport = JSON.parse(readFileSync(postDeletePath, 'utf8')) as {
      count: number;
      removed: number;
      samples: unknown[];
    };
    assert.equal(postDeleteExport.count, 0);
    assert.equal(postDeleteExport.removed, exportedHistory.count);
    assert.deepEqual(postDeleteExport.samples, []);
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as {
          document: { querySelector: (query: string) => { textContent: string | null } | null };
        }
      ).document.querySelector('#overview-history-audit-status');
      return node !== null && (node.textContent ?? '') === 'Deletion audit loaded: 2 of 2 event(s).';
    });
    const auditRows = await page.locator('#overview-history-audit-rows tr').allTextContents();
    assert.equal(auditRows.length, 2);
    assert.match(auditRows[0] ?? '', /history\.deleted/);
    assert.match(auditRows[0] ?? '', new RegExp(String(exportedHistory.count)));
    assert.match(auditRows[1] ?? '', /history\.previewed/);
    await page.click('#overview-history-audit-refresh');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as {
          document: { querySelector: (query: string) => { textContent: string | null } | null };
        }
      ).document.querySelector('#overview-history-audit-status');
      return node !== null && (node.textContent ?? '').startsWith('Deletion audit loaded:');
    });
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await serverA.close();
    await serverB.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('workbench replication panel follows live replication changes without a refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-replication-live-'));
  const baseMs = Date.parse('2026-12-31T00:00:00.000Z');
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    clusterClock: { nodeId: 'node-a', now: () => baseMs },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: () => baseMs + 5 },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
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
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#replication-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    assert.equal(await page.locator('#replication-live').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#replication-live').textContent(), 'Live updates');
    await page.click('#replication-live');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null; getAttribute(name: string): string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#replication-status')?.textContent?.startsWith('Replication live:') ===
          true &&
        scope.document.querySelector('#replication-live')?.getAttribute('aria-pressed') === 'true'
      );
    });
    assert.equal(await page.locator('#replication-live').textContent(), 'Stop live');

    const written = await fetch(`${base}/cluster/replication/records`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target: 'bucket',
        key: 'live-obj',
        sha256: 'c'.repeat(64),
        size: 33,
      }),
    });
    assert.equal(written.status, 201);
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const summary = scope.document.querySelector('#replication-summary')?.textContent ?? '';
      const rows = scope.document.querySelector('#replication-records-body')?.textContent ?? '';
      const status = scope.document.querySelector('#replication-status')?.textContent ?? '';
      return (
        summary.includes('1 record(s), 0 active conflict(s), 0 resolution(s)') &&
        rows.includes('live-obj') &&
        status.includes('Replication live: 1 record(s), 0 active conflict(s).')
      );
    });

    const merged = await fetch(`${base}/cluster/replication/merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        peerId: 'node-b',
        records: [
          {
            target: 'bucket',
            key: 'live-obj',
            sha256: 'd'.repeat(64),
            size: 44,
            deleted: false,
            origin: 'node-b',
            stamp: `${baseMs}-1-node-b`,
            floor: `${baseMs}-0-node-b`,
          },
        ],
      }),
    });
    assert.equal(merged.status, 200);
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const summary = scope.document.querySelector('#replication-summary')?.textContent ?? '';
      const conflicts = scope.document.querySelector('#replication-conflicts')?.textContent ?? '';
      const status = scope.document.querySelector('#replication-status')?.textContent ?? '';
      return (
        summary.includes('1 active conflict(s)') &&
        conflicts.includes('c1 | bucket/live-obj | rule stamp | winner node-b') &&
        status.includes('1 active conflict(s)')
      );
    });

    await page.click('#replication-live');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { getAttribute(name: string): string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#replication-live')?.getAttribute('aria-pressed') === 'false'
      );
    });
    assert.equal(await page.locator('#replication-live').textContent(), 'Live updates');
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench overview summarizes live metrics, exposes section navigation and refreshes on demand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-overview-'));
  const baseMs = Date.parse('2026-12-31T00:00:00.000Z');
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    clusterClock: { nodeId: 'node-a', now: () => baseMs },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: () => baseMs + 5 },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const createRecord = async (key: string): Promise<void> => {
      const response = await fetch(`${base}/cluster/replication/records`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: 'bucket', key, sha256: 'a'.repeat(64), size: 10 }),
      });
      assert.equal(response.status, 201);
      await response.text();
    };
    await createRecord('obj-1');

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#overview-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    assert.equal(await page.locator('#overview-status').textContent(), 'Overview loaded.');
    assert.equal(await page.locator('#overview-cards li').count(), 6);
    const replicationCard = (await page.locator('li[data-overview-card="replication"]').textContent()) ?? '';
    assert.match(replicationCard, /Node node-a: 1 record\(s\), 10 byte\(s\), 0 conflict\(s\)\./);
    assert.match(replicationCard, /Sync: not configured\./);
    assert.match(replicationCard, /Directory: not configured\./);
    assert.match(
      (await page.locator('li[data-overview-card="requests"]').textContent()) ?? '',
      /[0-9]+ request\(s\) across [0-9]+ route\(s\)\./,
    );
    assert.match(
      (await page.locator('li[data-overview-card="queries"]').textContent()) ?? '',
      /[0-9]+ query request\(s\): [0-9]+ ok, [0-9]+ error, [0-9]+ row\(s\)\./,
    );
    assert.equal(
      await page.locator('li[data-overview-card="extensions"]').textContent(),
      'ExtensionsLifecycle metrics are not configured.',
    );
    assert.equal(
      await page.locator('li[data-overview-card="storage"]').textContent(),
      'Storage events0 active stream(s), 0 opened, 0 dropped frame(s).',
    );

    const navTargets = await page.locator('.workbench-nav a').evaluateAll((links) =>
      links.map((link) => (link as { getAttribute(name: string): string | null }).getAttribute('href')),
    );
    assert.equal(navTargets.length, 13);
    for (const target of navTargets) {
      assert.equal(typeof target, 'string');
      const exists = await page.evaluate((selector) => {
        const root = globalThis as unknown as {
          document: { querySelector(query: string): unknown };
        };
        return root.document.querySelector(selector) !== null;
      }, target as string);
      assert.equal(exists, true, target as string);
    }

    await createRecord('obj-2');
    await page.click('#overview-refresh');
    await page.waitForFunction(() => {
      const root = globalThis as unknown as {
        document: { querySelector(query: string): { textContent: string | null } | null };
      };
      const node = root.document.querySelector('li[data-overview-card="replication"]');
      return node !== null && /2 record\(s\)/.test(node.textContent ?? '');
    });
    assert.match(
      (await page.locator('li[data-overview-card="replication"]').textContent()) ?? '',
      /Node node-a: 2 record\(s\), 20 byte\(s\)/,
    );
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('workbench overview alert deliveries panel shows receivers and suppression reasons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-alert-deliveries-'));
  const requests: string[] = [];
  const sinkPosts: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
  const hook = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      if (req.url === '/audit-sink') {
        sinkPosts.push({ headers: req.headers, body });
      } else {
        requests.push(body);
      }
      res.statusCode = 200;
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => hook.listen(0, '127.0.0.1', resolve));
  const address = hook.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  const webhookUrl = `http://127.0.0.1:${address.port}/hook`;
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    overviewAlertNotify: {
      receivers: [
        { name: 'default', url: webhookUrl, maxAttempts: 1, baseDelayMs: 20, timeoutMs: 800 },
      ],
      inhibitions: [{ sourceRuleId: 'source-down', targetRuleId: 'target-errors' }],
      groupBy: ['alertname'],
      groupWaitMs: 0,
    },
    overviewAlertAuditSink: {
      url: `http://127.0.0.1:${address.port}/audit-sink`,
      token: 'sink-bearer-token',
      secret: 'sink-hmac-secret',
      batchSize: 4,
      intervalMs: 20,
      baseDelayMs: 20,
      maxDelayMs: 50,
      timeoutMs: 800,
    },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const put = await api(base, 'PUT', '/workbench/overview/alerts', {
      rules: [
        {
          id: 'source-down',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'critical',
        },
        {
          id: 'target-errors',
          metric: 'requests.total',
          comparator: 'gte',
          threshold: 0,
          severity: 'warning',
        },
      ],
    });
    assert.equal(put, 200);
    const evaluated = await fetch(`${base}/workbench/overview/alerts`);
    assert.equal(evaluated.status, 200);
    await evaluated.text();
    const deadline = Date.now() + 4000;
    let settled = false;
    while (Date.now() < deadline) {
      const outbox = await fetch(`${base}/workbench/overview/alerts/outbox`);
      const payload = (await outbox.json()) as {
        results: { counts: { delivered: number; suppressed: number } };
      };
      if (payload.results.counts.delivered === 1 && payload.results.counts.suppressed === 1) {
        settled = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(settled, true);
    assert.equal(requests.length, 1);

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#overview-deliveries-status[data-state="ready"]');
    const runAxe = await attachAxe(page);
    assert.equal(
      await page.locator('#overview-deliveries-status').textContent(),
      'Alert deliveries: 0 pending, 1 delivered, 0 dead, 1 suppressed.',
    );
    const headers = await page.locator('.overview-alert-deliveries thead th').allTextContents();
    assert.deepEqual(headers, [
      'Delivery',
      'Rule',
      'Receiver',
      'Group',
      'Event',
      'State',
      'Attempts',
      'Last status',
      'Last error',
      'Action',
    ]);
    const rows = page.locator('#overview-delivery-rows tr');
    assert.equal(await rows.count(), 2);
    const firstRow = (await rows.nth(0).textContent()) ?? '';
    assert.match(firstRow, /d2/);
    assert.match(firstRow, /group/);
    assert.match(firstRow, /default\|alertname=source-down x1/);
    assert.match(firstRow, /delivered/);
    const secondRow = (await rows.nth(1).textContent()) ?? '';
    assert.match(secondRow, /d1/);
    assert.match(secondRow, /target-errors/);
    assert.match(secondRow, /default/);
    assert.match(secondRow, /suppressed \(inhibition\)/);
    await page.click('#overview-receivers-refresh');
    await page.waitForSelector('#overview-receivers-status[data-state="ready"]');
    assert.equal(
      await page.locator('#overview-receivers-status').textContent(),
      'Alert receivers loaded: 1 receiver(s), 0 route node(s), 1 inhibition(s).',
    );
    await page.waitForSelector('#overview-receipts-status[data-state="ready"]');
    assert.equal(
      await page.locator('#overview-receipts-status').textContent(),
      'Alert receipts: 0 recorded.',
    );
    assert.match(
      (await page.locator('#overview-receipt-rows tr').first().textContent()) ?? '',
      /No alert delivery receipts recorded yet\./,
    );
    const receiverHeaders = await page.locator('.overview-alert-receivers thead th').allTextContents();
    assert.deepEqual(receiverHeaders, [
      'Receiver',
      'Endpoint',
      'Format',
      'Authentication',
      'Signing',
      'Timeout',
      'Attempts',
      'Retry base',
      'Jitter',
      'Repeat',
      'Action',
    ]);
    const receiverRow = (await page.locator('#overview-receiver-rows tr').textContent()) ?? '';
    assert.match(receiverRow, /default/);
    assert.match(receiverRow, new RegExp(`http://127\\.0\\.0\\.1:\\d+/hook`));
    assert.match(receiverRow, /json/);
    assert.match(receiverRow, /None/);
    assert.match(receiverRow, /800 ms/);
    assert.match(receiverRow, /20 ms/);
    assert.equal(
      await page.locator('#overview-receiver-rows button[data-overview-receiver-remove="default"]').count(),
      1,
    );
    assert.deepEqual(
      await page.locator('#overview-receiver-format option').allTextContents(),
      ['json', 'slack', 'pagerduty', 'opsgenie', 'email'],
    );
    await page.fill('#overview-receiver-name', 'pager');
    await page.fill('#overview-receiver-url', webhookUrl);
    await page.selectOption('#overview-receiver-format', 'slack');
    await page.fill('#overview-receiver-token', 'ui-bearer-token');
    await page.fill('#overview-receiver-secret', 'ui-hmac-secret');
    await page.click('#overview-receiver-form button[type="submit"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receivers-status');
      return node !== null && (node.textContent ?? '').includes('2 receiver(s)');
    });
    assert.equal(await page.locator('#overview-receiver-rows tr').count(), 2);
    const pagerRow = (await page.locator('#overview-receiver-rows tr[data-receiver-name="pager"]').textContent()) ?? '';
    assert.match(pagerRow, /pager/);
    assert.match(pagerRow, /slack/);
    assert.match(pagerRow, /Bearer token/);
    assert.match(pagerRow, /HMAC-SHA256/);
    const receiversText = (await page.locator('.overview-alert-receivers').textContent()) ?? '';
    assert.equal(receiversText.includes('ui-bearer-token'), false);
    assert.equal(receiversText.includes('ui-hmac-secret'), false);
    assert.equal(
      await page
        .locator('#overview-receiver-rows button[data-overview-receiver-rotate="default"]')
        .count(),
      0,
    );
    assert.equal(
      await page
        .locator('#overview-receiver-rows button[data-overview-receiver-rotate="pager"]')
        .count(),
      1,
    );
    await page.waitForSelector('#overview-receiver-audit-status[data-state="ready"]');
    assert.equal(
      await page.locator('#overview-receiver-audit-status').textContent(),
      'Receiver audit loaded: 1 of 1 matched event(s), 1 retained.',
    );
    assert.equal(await page.locator('#overview-receiver-audit-rows tr').count(), 1);
    const createdAuditRow =
      (await page.locator('#overview-receiver-audit-rows tr').first().textContent()) ?? '';
    assert.match(createdAuditRow, /receiver\.created/);
    assert.match(createdAuditRow, /pager/);
    assert.match(createdAuditRow, /slack/);
    await page.click('#overview-receiver-rows button[data-overview-receiver-rotate="pager"]');
    await page.waitForSelector('#overview-receiver-rotated:not([hidden])');
    const rotatedSecret =
      (await page.locator('#overview-receiver-rotated-secret').textContent()) ?? '';
    assert.match(rotatedSecret, /^whsec_[0-9a-f]{48}$/);
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return node !== null && (node.textContent ?? '').includes('2 matched event(s), 2 retained.');
    });
    const auditRows = page.locator('#overview-receiver-audit-rows tr');
    assert.equal(await auditRows.count(), 2);
    const rotatedAuditRow = (await auditRows.nth(0).textContent()) ?? '';
    assert.match(rotatedAuditRow, /receiver\.secret-rotated/);
    assert.match(rotatedAuditRow, /pager/);
    assert.match(rotatedAuditRow, /secret/);
    const auditPanelText = (await page.locator('.overview-receiver-audit').textContent()) ?? '';
    assert.equal(auditPanelText.includes(rotatedSecret), false);
    assert.equal(auditPanelText.includes('ui-hmac-secret'), false);
    assert.equal(await page.locator('#overview-receiver-rows tr').count(), 2);
    await page.fill('#overview-receiver-name', 'mailer');
    await page.selectOption('#overview-receiver-format', 'email');
    const toggled = await page.evaluate(() => {
      const web = (
        globalThis as unknown as { document: { querySelector: (query: string) => { hidden: boolean } | null } }
      ).document.querySelector('#overview-receiver-web-fields');
      const email = (
        globalThis as unknown as { document: { querySelector: (query: string) => { hidden: boolean } | null } }
      ).document.querySelector('#overview-receiver-email-fields');
      return [web?.hidden ?? null, email?.hidden ?? null];
    });
    assert.deepEqual(toggled, [true, false]);
    await page.fill('#overview-receiver-email-host', '127.0.0.1');
    await page.fill('#overview-receiver-email-port', '2525');
    await page.selectOption('#overview-receiver-email-security', 'none');
    await page.fill('#overview-receiver-email-from', 'nova@example.test');
    await page.fill('#overview-receiver-email-to', 'ops@example.test');
    await page.fill('#overview-receiver-email-username', 'mailer');
    await page.fill('#overview-receiver-email-password', 'ui-smtp-secret');
    await page.fill('#overview-receiver-email-subject-prefix', '[NovaDB] ');
    await page.fill('#overview-receiver-email-helo', 'novadb.example.test');
    await page.click('#overview-receiver-form button[type="submit"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receivers-status');
      return node !== null && (node.textContent ?? '').includes('3 receiver(s)');
    });
    const mailerRow = (await page.locator('#overview-receiver-rows tr[data-receiver-name="mailer"]').textContent()) ?? '';
    assert.match(mailerRow, /mailer/);
    assert.match(mailerRow, /smtp:\/\/127\.0\.0\.1:2525/);
    assert.match(mailerRow, /email/);
    assert.match(mailerRow, /SMTP auth/);
    const emailPanelText = (await page.locator('.overview-alert-receivers').textContent()) ?? '';
    assert.equal(emailPanelText.includes('ui-smtp-secret'), false);
    assert.equal(emailPanelText.includes('ops@example.test'), false);
    await page.click('#overview-receiver-rows button[data-overview-receiver-remove="mailer"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receivers-status');
      return node !== null && (node.textContent ?? '').includes('2 receiver(s)');
    });
    await page.fill('#overview-receiver-name', 'oncall');
    await page.selectOption('#overview-receiver-format', 'pagerduty');
    await page.fill('#overview-receiver-url', webhookUrl);
    await page.fill('#overview-receiver-token', 'ui-routing-key');
    await page.click('#overview-receiver-form button[type="submit"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receivers-status');
      return node !== null && (node.textContent ?? '').includes('3 receiver(s)');
    });
    const oncallRow = (await page.locator('#overview-receiver-rows tr[data-receiver-name="oncall"]').textContent()) ?? '';
    assert.match(oncallRow, /oncall/);
    assert.match(oncallRow, /pagerduty/);
    assert.match(oncallRow, /Routing key/);
    assert.equal(
      ((await page.locator('.overview-alert-receivers').textContent()) ?? '').includes('ui-routing-key'),
      false,
    );
    await page.click('#overview-receiver-rows button[data-overview-receiver-remove="oncall"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receivers-status');
      return node !== null && (node.textContent ?? '').includes('2 receiver(s)');
    });
    await page.click('#overview-receiver-rows button[data-overview-receiver-remove="pager"]');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receivers-status');
      return node !== null && (node.textContent ?? '').includes('1 receiver(s)');
    });
    assert.equal(await page.locator('#overview-receiver-rows tr').count(), 1);
    for (let index = 0; index < 15; index += 1) {
      const created = await fetch(`${base}/workbench/overview/alerts/receivers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: `seeded${String(index)}`,
          url: 'https://hooks.example.test/seeded',
        }),
      });
      assert.equal(created.status, 201);
      await created.text();
      const removed = await fetch(
        `${base}/workbench/overview/alerts/receivers/seeded${String(index)}`,
        { method: 'DELETE' },
      );
      assert.equal(removed.status, 200);
      await removed.text();
    }
    await page.click('#overview-receiver-audit-apply');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return node !== null && (node.textContent ?? '') === 'Receiver audit loaded: 20 of 37 matched event(s), 37 retained.';
    });
    assert.equal(await page.locator('#overview-receiver-audit-rows tr').count(), 20);
    assert.equal(await page.locator('#overview-receiver-audit-older').isDisabled(), false);
    await page.click('#overview-receiver-audit-older');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return node !== null && (node.textContent ?? '') === 'Receiver audit loaded: 37 of 37 matched event(s), 37 retained.';
    });
    assert.equal(await page.locator('#overview-receiver-audit-rows tr').count(), 37);
    assert.equal(await page.locator('#overview-receiver-audit-older').isDisabled(), true);
    await page.selectOption('#overview-receiver-audit-action', 'receiver.secret-rotated');
    await page.click('#overview-receiver-audit-apply');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return node !== null && (node.textContent ?? '') === 'Receiver audit loaded: 1 of 1 matched event(s), 37 retained.';
    });
    const filteredAuditRow =
      (await page.locator('#overview-receiver-audit-rows tr').first().textContent()) ?? '';
    assert.match(filteredAuditRow, /receiver\.secret-rotated/);
    assert.match(filteredAuditRow, /pager/);
    assert.equal(await page.locator('#overview-receiver-audit-older').isDisabled(), true);
    await page.click('#overview-receiver-audit-reset');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return node !== null && (node.textContent ?? '') === 'Receiver audit loaded: 20 of 37 matched event(s), 37 retained.';
    });
    assert.equal(await page.locator('#overview-receiver-audit-action').inputValue(), '');
    await page.fill('#overview-receiver-audit-receiver', 'pager');
    await page.click('#overview-receiver-audit-apply');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return node !== null && (node.textContent ?? '') === 'Receiver audit loaded: 3 of 3 matched event(s), 37 retained.';
    });
    assert.equal(await page.locator('#overview-receiver-audit-rows tr').count(), 3);
    await page.fill('#overview-receiver-audit-receiver', 'missing');
    await page.click('#overview-receiver-audit-apply');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return node !== null && (node.textContent ?? '') === 'Receiver audit loaded: 0 of 0 matched event(s), 37 retained.';
    });
    assert.match(
      (await page.locator('#overview-receiver-audit-rows tr').first().textContent()) ?? '',
      /No receiver audit events match these filters\./,
    );
    await page.click('#overview-receiver-audit-reset');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return node !== null && (node.textContent ?? '') === 'Receiver audit loaded: 20 of 37 matched event(s), 37 retained.';
    });
    const receiptSecret = 'whsec_browser_receipt';
    const createdReceiver = await fetch(`${base}/workbench/overview/alerts/receivers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'receipts',
        url: webhookUrl,
        secret: receiptSecret,
      }),
    });
    assert.equal(createdReceiver.status, 201);
    await createdReceiver.text();
    const postReceipt = async (status: string, note: string): Promise<Response> => {
      const timestamp = Date.now();
      const body = {
        deliveryId: 'd77',
        receiver: 'receipts',
        status,
        actor: 'pagerduty@ext',
        note,
      };
      const input = parseWorkbenchOverviewAlertReceiptInput(body);
      return fetch(`${base}/workbench/overview/alerts/receipts`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-nova-alert-receipt-timestamp': String(timestamp),
          'x-nova-alert-receipt-signature': workbenchOverviewAlertReceiptSignature(
            receiptSecret,
            input,
            timestamp,
          ),
        },
        body: JSON.stringify(body),
      });
    };
    const acknowledgedReceipt = await postReceipt('acknowledged', 'acknowledged by pager');
    assert.equal(acknowledgedReceipt.status, 201);
    await acknowledgedReceipt.text();
    await page.click('#overview-receipts-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector: (query: string) => { textContent: string | null } | null };
      };
      const status = scope.document.querySelector('#overview-receipts-status');
      const row = scope.document.querySelector('#overview-receipt-rows tr');
      return (
        status !== null &&
        (status.textContent ?? '') === 'Alert receipts: 1 recorded.' &&
        row !== null &&
        /acknowledged/.test(row.textContent ?? '')
      );
    });
    const acknowledgedRow =
      (await page.locator('#overview-receipt-rows tr').first().textContent()) ?? '';
    assert.match(acknowledgedRow, /d77/);
    assert.match(acknowledgedRow, /receipts/);
    assert.match(acknowledgedRow, /acknowledged/);
    assert.match(acknowledgedRow, /pagerduty@ext/);
    assert.match(acknowledgedRow, /acknowledged by pager/);

    const resolvedReceipt = await postReceipt('resolved', 'recovered');
    assert.equal(resolvedReceipt.status, 201);
    await resolvedReceipt.text();
    await page.click('#overview-receipts-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector: (query: string) => { dataset?: Record<string, string> } | null;
        };
      };
      const row = scope.document.querySelector('#overview-receipt-rows tr');
      return row !== null && row.dataset?.receiptStatus === 'resolved';
    });
    assert.equal(
      await page.locator('#overview-receipts-status').textContent(),
      'Alert receipts: 1 recorded.',
    );
    assert.match(
      (await page.locator('#overview-receipt-rows tr').first().textContent()) ?? '',
      /resolved/,
    );
    const conflictReceipt = await postReceipt('acknowledged', 'late callback');
    assert.equal(conflictReceipt.status, 409);
    await conflictReceipt.text();

    await page.selectOption('#overview-receiver-audit-action', 'receipt.recorded');
    await page.click('#overview-receiver-audit-apply');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return (
        node !== null &&
        (node.textContent ?? '') === 'Receiver audit loaded: 2 of 2 matched event(s), 40 retained.'
      );
    });
    const receiptAuditRow =
      (await page.locator('#overview-receiver-audit-rows tr').first().textContent()) ?? '';
    assert.match(receiptAuditRow, /receipt\.recorded/);
    assert.match(receiptAuditRow, /resolved/);
    assert.match(receiptAuditRow, /pagerduty@ext/);
    await page.click('#overview-receiver-audit-reset');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return (
        node !== null &&
        (node.textContent ?? '') === 'Receiver audit loaded: 20 of 40 matched event(s), 40 retained.'
      );
    });
    const silenceNow = Date.now();
    const silenceHeaders = (principal: string): Record<string, string> => ({
      accept: 'application/json',
      'content-type': 'application/json',
      'x-novadb-principal': principal,
    });
    const createdSilence = await fetch(`${base}/workbench/overview/alerts/silences`, {
      method: 'POST',
      headers: silenceHeaders('alice@ops'),
      body: JSON.stringify({
        id: 'audit-window',
        ruleId: 'slow-errors',
        startsAt: silenceNow - 1_000,
        endsAt: silenceNow + 60_000,
        reason: 'audited window',
      }),
    });
    assert.equal(createdSilence.status, 201);
    await createdSilence.text();
    const patchedSilence = await fetch(`${base}/workbench/overview/alerts/silences/audit-window`, {
      method: 'PATCH',
      headers: silenceHeaders('bob@ops'),
      body: JSON.stringify({ endsAt: silenceNow + 120_000, reason: 'extended window' }),
    });
    assert.equal(patchedSilence.status, 200);
    await patchedSilence.text();
    const deletedSilence = await fetch(`${base}/workbench/overview/alerts/silences/audit-window`, {
      method: 'DELETE',
      headers: { accept: 'application/json', 'x-novadb-principal': 'carol@ops' },
    });
    assert.equal(deletedSilence.status, 200);
    await deletedSilence.text();

    await page.selectOption('#overview-receiver-audit-action', 'silence.updated');
    await page.fill('#overview-receiver-audit-silence', 'audit-window');
    await page.click('#overview-receiver-audit-apply');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return (
        node !== null &&
        (node.textContent ?? '') === 'Receiver audit loaded: 1 of 1 matched event(s), 43 retained.'
      );
    });
    const silenceAuditRow =
      (await page.locator('#overview-receiver-audit-rows tr').first().textContent()) ?? '';
    assert.match(silenceAuditRow, /silence\.updated/);
    assert.match(silenceAuditRow, /audit-window/);
    assert.match(silenceAuditRow, /bob@ops/);
    assert.match(silenceAuditRow, /endsAt, reason/);
    await page.selectOption('#overview-receiver-audit-action', '');
    await page.click('#overview-receiver-audit-apply');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-receiver-audit-status');
      return (
        node !== null &&
        (node.textContent ?? '') === 'Receiver audit loaded: 3 of 3 matched event(s), 43 retained.'
      );
    });
    assert.equal(await page.locator('#overview-receiver-audit-rows tr').count(), 3);
    await page.click('#overview-receiver-audit-reset');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as {
          document: {
            querySelector: (query: string) => { textContent: string | null; value?: string } | null;
          };
        }
      ).document.querySelector('#overview-receiver-audit-status');
      const silenceInput = (
        globalThis as unknown as {
          document: { querySelector: (query: string) => { value?: string } | null };
        }
      ).document.querySelector('#overview-receiver-audit-silence');
      return (
        node !== null &&
        silenceInput !== null &&
        silenceInput.value === '' &&
        (node.textContent ?? '') === 'Receiver audit loaded: 20 of 43 matched event(s), 43 retained.'
      );
    });
    const drained = await (async () => {
      const deadline = Date.now() + 5000;
      for (;;) {
        const response = await fetch(`${base}/workbench/overview/alerts/audit/sink`);
        const payload = (await response.json()) as {
          results: { deliveredEvents: number; pending: number; droppedEvents: number } | null;
        };
        if (
          payload.results !== null &&
          payload.results.pending === 0 &&
          payload.results.deliveredEvents >= 43
        ) {
          return payload.results;
        }
        if (Date.now() > deadline) throw new Error('audit sink did not drain in time');
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    })();
    assert.equal(drained.deliveredEvents, 43);
    assert.equal(drained.droppedEvents, 0);
    await page.click('#overview-receivers-refresh');
    await page.waitForFunction(() => {
      const node = (
        globalThis as unknown as { document: { querySelector: (query: string) => { textContent: string | null } | null } }
      ).document.querySelector('#overview-audit-sink-status');
      return (
        node !== null &&
        (node.textContent ?? '') ===
          'External audit sink: 43 event(s) delivered, 0 pending, 0 dropped, 0 failed attempt(s).'
      );
    });
    const sinkEvents: Array<{ sequence: number; batchId: string; body: string }> = [];
    for (const post of sinkPosts) {
      const payload = JSON.parse(post.body) as {
        schema: number;
        batchId: string;
        events: Array<{ sequence: number }>;
      };
      assert.equal(payload.schema, 1);
      assert.equal(post.headers['authorization'], 'Bearer sink-bearer-token');
      assert.equal(post.headers['x-novadb-audit-batch'], payload.batchId);
      assert.equal(
        post.headers['x-novadb-audit-signature'],
        `sha256=${createHmac('sha256', 'sink-hmac-secret').update(post.body).digest('hex')}`,
      );
      assert.ok(payload.events.length >= 1 && payload.events.length <= 4);
      sinkEvents.push(
        ...payload.events.map((entry) => ({ sequence: entry.sequence, batchId: payload.batchId, body: post.body })),
      );
    }
    assert.equal(sinkEvents.length, 43);
    assert.deepEqual(
      sinkEvents.map((entry) => entry.sequence),
      Array.from({ length: 43 }, (_, index) => index + 1),
    );
    const sinkText = (await page.locator('.overview-audit-sink').textContent()) ?? '';
    assert.equal(sinkText.includes('sink-bearer-token'), false);
    assert.equal(sinkText.includes('sink-hmac-secret'), false);
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    hook.closeAllConnections();
    await new Promise<void>((resolve) => hook.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench download approvals gate exports until a second person approves them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-download-approval-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, { workbenchDownloadApproval: { ttlMs: 60_000 } });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#download-approval-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    assert.equal(
      await page.locator('#download-approval-status').textContent(),
      'Download approvals loaded: 0 record(s), 0 pending.',
    );
    assert.equal(
      await page.locator('#download-approval-pending').textContent(),
      'No download approval pending.',
    );
    assert.equal(await page.locator('#download-approval-retry').isDisabled(), true);
    assert.equal(await page.locator('#download-approval-clear').isDisabled(), true);

    await page.click('#overview-history-export');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const pending = scope.document.querySelector('#download-approval-pending')?.textContent ?? '';
      const retention =
        scope.document.querySelector('#overview-history-retention-status')?.textContent ?? '';
      return pending.startsWith('Pending download approval dlv-') && retention.includes('awaits approval');
    });
    const pendingText = (await page.locator('#download-approval-pending').textContent()) ?? '';
    const approvalId = /^Pending download approval (dlv-[0-9a-f]{16}) for overview-history-export\.$/.exec(
      pendingText,
    )?.[1];
    assert.ok(approvalId !== undefined, `unexpected pending line: ${pendingText}`);
    assert.equal(
      await page.locator('#overview-history-retention-status').textContent(),
      `Overview history export awaits approval: ${approvalId}.`,
    );
    assert.equal(await page.locator('#download-approval-retry').isDisabled(), false);
    assert.equal(await page.locator('#download-approval-rows tr').count(), 1);
    const pendingRow = (await page.locator('#download-approval-rows tr').textContent()) ?? '';
    assert.match(pendingRow, new RegExp(approvalId));
    assert.match(pendingRow, /pending/);
    assert.match(pendingRow, /overview-history-export/);
    assert.match(pendingRow, /root@platform/);
    assert.match(pendingRow, /Approve/);
    assert.match(pendingRow, /Reject/);

    // The requester cannot approve its own download from the page.
    await page.click(
      `#download-approval-rows button[data-download-approval-decision="approve:${approvalId}"]`,
    );
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const error = scope.document.querySelector('#download-approval-error');
      return (
        error !== null && (error.textContent ?? '').includes('cannot be decided by its requester')
      );
    });
    assert.equal(
      await page.locator('#download-approval-status').textContent(),
      'The download approval could not be decided.',
    );
    assert.match(
      (await page.locator('#download-approval-error').textContent()) ?? '',
      /^E_VIEW_FORBIDDEN: /,
    );

    const approved = await fetch(`${base}/workbench/download-approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-novadb-principal': 'reviewer@ops' },
      body: JSON.stringify({ decision: 'approve', reason: 'audited export' }),
    });
    assert.equal(approved.status, 200);
    await approved.text();
    await page.click('#download-approval-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const rows = scope.document.querySelector('#download-approval-rows')?.textContent ?? '';
      return rows.includes('approved') && rows.includes('reviewer@ops') && rows.includes('audited export');
    });

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#download-approval-retry'),
    ]);
    assert.match(
      download.suggestedFilename(),
      /^overview-history-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/,
    );
    const downloadPath = await download.path();
    assert.ok(downloadPath !== null);
    const exported = JSON.parse(readFileSync(downloadPath, 'utf8')) as {
      schema: number;
      count: number;
      samples: unknown[];
    };
    assert.equal(exported.schema, 1);
    assert.equal(exported.samples.length, exported.count);
    await page.waitForFunction((id: string) => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const status = scope.document.querySelector('#download-approval-status')?.textContent ?? '';
      const pending = scope.document.querySelector('#download-approval-pending')?.textContent ?? '';
      return (
        status === `Approved download completed: ${id}.` &&
        pending === 'No download approval pending.'
      );
    }, approvalId);
    assert.equal(
      await page.locator('#overview-history-retention-status').textContent(),
      `Overview history exported: ${exported.count} sample(s) downloaded.`,
    );
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const rows = scope.document.querySelector('#download-approval-rows')?.textContent ?? '';
      return rows.includes('consumed');
    });
    assert.equal(await page.locator('#download-approval-retry').isDisabled(), true);

    // A second export opens a fresh approval that a reviewer rejects.
    await page.click('#overview-history-export');
    await page.waitForFunction(
      (previous: string) => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        const pending = scope.document.querySelector('#download-approval-pending')?.textContent ?? '';
        const match = /^Pending download approval (dlv-[0-9a-f]{16}) for /.exec(pending);
        return match !== null && match[1] !== previous;
      },
      approvalId,
    );
    const secondId = /^Pending download approval (dlv-[0-9a-f]{16}) /.exec(
      (await page.locator('#download-approval-pending').textContent()) ?? '',
    )?.[1];
    assert.ok(secondId !== undefined && secondId !== approvalId);
    const rejected = await fetch(`${base}/workbench/download-approvals/${secondId}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-novadb-principal': 'reviewer@ops' },
      body: JSON.stringify({ decision: 'reject', reason: 'share outside the team' }),
    });
    assert.equal(rejected.status, 200);
    await rejected.text();
    await page.click('#download-approval-retry');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const error = scope.document.querySelector('#download-approval-error');
      return error !== null && (error.textContent ?? '').includes('was rejected');
    });
    assert.equal(
      await page.locator('#download-approval-pending').textContent(),
      `Pending download approval ${secondId} for overview-history-export.`,
    );
    await page.click('#download-approval-clear');
    assert.equal(
      await page.locator('#download-approval-pending').textContent(),
      'No download approval pending.',
    );
    assert.equal(
      await page.locator('#download-approval-status').textContent(),
      'Pending download cleared.',
    );
    assert.equal(await page.locator('#download-approval-retry').isDisabled(), true);
    assert.equal(await page.locator('#download-approval-clear').isDisabled(), true);

    // The alarm activity export link goes through the same approval flow.
    await page.click('#extensions-alarm-export');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const status =
        scope.document.querySelector('#extensions-alarm-export-status')?.textContent ?? '';
      return /^Alarm activity export awaits approval: dlv-[0-9a-f]{16}\.$/.test(status);
    });
    const alarmId = /^Alarm activity export awaits approval: (dlv-[0-9a-f]{16})\.$/.exec(
      (await page.locator('#extensions-alarm-export-status').textContent()) ?? '',
    )?.[1];
    assert.ok(alarmId !== undefined);
    const alarmApproved = await fetch(`${base}/workbench/download-approvals/${alarmId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-novadb-principal': 'reviewer@ops' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(alarmApproved.status, 200);
    await alarmApproved.text();
    const [alarmDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#download-approval-retry'),
    ]);
    assert.equal(alarmDownload.suggestedFilename(), 'extension-alarm-activity.csv');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const status =
        scope.document.querySelector('#extensions-alarm-export-status')?.textContent ?? '';
      return status === 'Alarm activity exported: extension-alarm-activity.csv.';
    });
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench download approvals enforce quorum, show progress and filter by state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-download-quorum-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    workbenchDownloadApproval: { ttlMs: 60_000, requiredApprovals: 2, allowSelfApproval: true },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#download-approval-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    await page.click('#overview-history-export');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const pending = scope.document.querySelector('#download-approval-pending')?.textContent ?? '';
      const rows = scope.document.querySelector('#download-approval-rows')?.textContent ?? '';
      return (
        /^Pending download approval dlv-[0-9a-f]{16} for overview-history-export\.$/.test(pending) &&
        rows.includes('0 of 2 approved')
      );
    });
    const approvalId = /^Pending download approval (dlv-[0-9a-f]{16}) for /.exec(
      (await page.locator('#download-approval-pending').textContent()) ?? '',
    )?.[1];
    assert.ok(approvalId !== undefined);

    // The first approval from the page stays pending and reports its progress.
    await page.click(
      `#download-approval-rows button[data-download-approval-decision="approve:${approvalId}"]`,
    );
    await page.waitForFunction((id: string) => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const status = scope.document.querySelector('#download-approval-status')?.textContent ?? '';
      const rows = scope.document.querySelector('#download-approval-rows')?.textContent ?? '';
      return (
        status === `Download approval ${id} recorded: 1 of 2 approved.` &&
        rows.includes('pending') &&
        rows.includes('1 of 2 approved')
      );
    }, approvalId);

    // A second distinct approver completes the quorum.
    const completed = await fetch(`${base}/workbench/download-approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-novadb-principal': 'reviewer2@ops' },
      body: JSON.stringify({ decision: 'approve', reason: 'second look' }),
    });
    assert.equal(completed.status, 200);
    await completed.text();
    await page.click('#download-approval-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const rows = scope.document.querySelector('#download-approval-rows')?.textContent ?? '';
      return (
        rows.includes('approved') &&
        rows.includes('2 of 2 approved') &&
        rows.includes('reviewer2@ops') &&
        rows.includes('second look')
      );
    });

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#download-approval-retry'),
    ]);
    assert.match(
      download.suggestedFilename(),
      /^overview-history-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/,
    );
    await page.waitForFunction((id: string) => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const status = scope.document.querySelector('#download-approval-status')?.textContent ?? '';
      const rows = scope.document.querySelector('#download-approval-rows')?.textContent ?? '';
      return (
        status === `Approved download completed: ${id}.` &&
        rows.includes('consumed') &&
        rows.includes('2 of 2 approved')
      );
    }, approvalId);

    const waitForStatus = (text: string) =>
      page.waitForFunction((expected: string) => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        return (
          scope.document.querySelector('#download-approval-status')?.textContent === expected
        );
      }, text);

    await page.selectOption('#download-approval-filter', 'approved');
    await waitForStatus('Download approvals loaded: 0 record(s), 0 pending.');
    assert.match(
      (await page.locator('#download-approval-rows').textContent()) ?? '',
      /No download approvals recorded/,
    );

    await page.selectOption('#download-approval-filter', 'consumed');
    await waitForStatus('Download approvals loaded: 1 record(s), 0 pending.');
    const consumedRow = (await page.locator('#download-approval-rows').textContent()) ?? '';
    assert.match(consumedRow, new RegExp(approvalId));
    assert.match(consumedRow, /2 of 2 approved/);

    await page.selectOption('#download-approval-filter', 'rejected');
    await waitForStatus('Download approvals loaded: 0 record(s), 0 pending.');

    await page.selectOption('#download-approval-filter', '');
    await waitForStatus('Download approvals loaded: 1 record(s), 0 pending.');
    assert.match(
      (await page.locator('#download-approval-rows').textContent()) ?? '',
      new RegExp(approvalId),
    );

    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench decision ledger pages older events, filters by action and stays accessible', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-decision-ledger-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    workbenchDownloadApproval: { ttlMs: 60_000 },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  try {
    for (let index = 0; index < 30; index += 1) {
      const requested = await fetch(`${base}/workbench/overview/history/export?since=${index}`, {
        headers: { accept: 'application/json', 'x-novadb-principal': `user${index}@ops` },
      });
      assert.equal(requested.status, 202);
      const requestedBody = (await requested.json()) as {
        results: { approval: { approvalId: string } };
      };
      const approvalId = requestedBody.results.approval.approvalId;
      const decision = index % 5 === 0 ? 'reject' : 'approve';
      const decided = await fetch(
        `${base}/workbench/download-approvals/${approvalId}/${decision}`,
        {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-novadb-principal': `reviewer${index}@ops`,
          },
          body: JSON.stringify({ decision, ...(decision === 'reject' ? {} : { reason: `ok ${index}` }) }),
        },
      );
      assert.equal(decided.status, 200);
      await decided.text();
    }

    const browser = await chromium.launch({
      executablePath: resolveBrowser(),
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
      await page.waitForSelector('html[data-workbench="ready"]');
      const runAxe = await attachAxe(page);

      const waitForLedgerStatus = (text: string) =>
        page.waitForFunction((expected: string) => {
          const scope = globalThis as unknown as {
            document: {
              querySelector(selector: string): { textContent: string | null } | null;
            };
          };
          return (
            scope.document.querySelector('#download-approval-ledger-status')?.textContent ===
            expected
          );
        }, text);
      const ledgerRowCount = async (expected: number) =>
        page.waitForFunction((count: number) => {
          const scope = globalThis as unknown as {
            document: {
              querySelectorAll(selector: string): { length: number };
              querySelector(selector: string): { textContent: string | null } | null;
            };
          };
          const status = scope.document.querySelector('#download-approval-ledger-status');
          return (
            status?.textContent !== undefined &&
            status.textContent !== null &&
            status.textContent.startsWith('Decision ledger loaded:') &&
            scope.document.querySelectorAll('#download-approval-ledger-rows tr').length === count
          );
        }, expected);

      await waitForLedgerStatus('Decision ledger loaded: 50 event(s), more available.');
      await ledgerRowCount(50);
      const firstSequence = await page
        .locator('#download-approval-ledger-rows tr td:nth-child(1)')
        .first()
        .textContent();
      assert.equal(firstSequence, '60');

      await page.click('#download-approval-ledger-more');
      await waitForLedgerStatus('Decision ledger loaded: 60 event(s).');
      await ledgerRowCount(60);
      assert.equal(await page.locator('#download-approval-ledger-more').isDisabled(), true);

      await page.selectOption('#download-approval-ledger-action', 'rejected');
      await waitForLedgerStatus('Decision ledger loaded: 6 event(s).');
      await ledgerRowCount(6);
      const rejectedActions = await page
        .locator('#download-approval-ledger-rows tr td:nth-child(3)')
        .allTextContents();
      assert.deepEqual(rejectedActions, Array.from({ length: 6 }, () => 'rejected'));

      await page.selectOption('#download-approval-ledger-action', 'requested');
      await waitForLedgerStatus('Decision ledger loaded: 30 event(s).');
      await ledgerRowCount(30);
      const requestedActions = await page
        .locator('#download-approval-ledger-rows tr td:nth-child(3)')
        .allTextContents();
      assert.deepEqual(requestedActions, Array.from({ length: 30 }, () => 'requested'));

      await page.selectOption('#download-approval-ledger-action', '');
      await waitForLedgerStatus('Decision ledger loaded: 50 event(s), more available.');
      await ledgerRowCount(50);
      assert.equal(await page.locator('#download-approval-ledger-more').isDisabled(), false);

      assert.deepEqual(await runAxe(), []);
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench decision ledger export awaits approval and downloads after redemption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-decision-export-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    workbenchDownloadApproval: { ttlMs: 60_000 },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    const runAxe = await attachAxe(page);

    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-ledger-status')?.textContent ===
        'Decision ledger loaded: 0 event(s).'
      );
    });

    await page.click('#download-approval-ledger-export');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const status =
        scope.document.querySelector('#download-approval-ledger-status')?.textContent ?? '';
      const pending =
        scope.document.querySelector('#download-approval-pending')?.textContent ?? '';
      const id = /^Decision ledger export awaits approval: (dlv-[0-9a-f]{16})\.$/.exec(status)?.[1];
      return (
        id !== undefined &&
        pending === `Pending download approval ${id} for download-approval-export.`
      );
    });
    const approvalId = /^Decision ledger export awaits approval: (dlv-[0-9a-f]{16})\.$/.exec(
      (await page.locator('#download-approval-ledger-status').textContent()) ?? '',
    )?.[1];
    assert.ok(approvalId !== undefined);

    // The requested ledger event is already visible while the export waits.
    const requestedRow = (await page.locator('#download-approval-ledger-rows').textContent()) ?? '';
    assert.match(requestedRow, /requested/);
    assert.match(requestedRow, /download-approval-export/);

    const approved = await fetch(`${base}/workbench/download-approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-novadb-principal': 'reviewer@ops',
      },
      body: JSON.stringify({ decision: 'approve', reason: 'approved export' }),
    });
    assert.equal(approved.status, 200);
    await approved.text();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#download-approval-retry'),
    ]);
    assert.match(
      download.suggestedFilename(),
      /^download-approval-decisions-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/,
    );
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-ledger-status')?.textContent ===
        'Decision ledger exported: 2 event(s) downloaded.'
      );
    });
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const status =
        scope.document.querySelector('#download-approval-status')?.textContent ?? '';
      return status.startsWith('Approved download completed: dlv-');
    });
    const ledgerRows = (await page.locator('#download-approval-ledger-rows').textContent()) ?? '';
    assert.match(ledgerRows, /approved/);
    assert.match(ledgerRows, /approved export/);

    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench download approval withdrawal clears the pending request and records a ledger event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-download-withdraw-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    workbenchDownloadApproval: { ttlMs: 60_000 },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#download-approval-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    await page.click('#overview-history-export');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const pending = scope.document.querySelector('#download-approval-pending')?.textContent ?? '';
      const rows = scope.document.querySelector('#download-approval-rows')?.textContent ?? '';
      return (
        /^Pending download approval dlv-[0-9a-f]{16} for overview-history-export\.$/.test(pending) &&
        rows.includes('pending')
      );
    });
    const approvalId = /^Pending download approval (dlv-[0-9a-f]{16}) for /.exec(
      (await page.locator('#download-approval-pending').textContent()) ?? '',
    )?.[1];
    assert.ok(approvalId !== undefined);
    assert.equal(
      await page
        .locator(`#download-approval-rows button[data-download-approval-withdraw="${approvalId}"]`)
        .count(),
      1,
    );

    await page.click(
      `#download-approval-rows button[data-download-approval-withdraw="${approvalId}"]`,
    );
    await page.waitForFunction((id: string) => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const status = scope.document.querySelector('#download-approval-status')?.textContent ?? '';
      const pending = scope.document.querySelector('#download-approval-pending')?.textContent ?? '';
      const rows = scope.document.querySelector('#download-approval-rows')?.textContent ?? '';
      const ledger = scope.document.querySelector('#download-approval-ledger-rows')?.textContent ?? '';
      return (
        status === `Download approval ${id} withdrawn.` &&
        pending === 'No download approval pending.' &&
        rows.includes('withdrawn') &&
        ledger.includes('withdrawn')
      );
    }, approvalId);
    assert.equal(await page.locator('#download-approval-retry').isDisabled(), true);
    assert.equal(await page.locator('#download-approval-clear').isDisabled(), true);
    assert.equal(
      await page
        .locator(`#download-approval-rows button[data-download-approval-withdraw="${approvalId}"]`)
        .count(),
      0,
    );

    await page.selectOption('#download-approval-filter', 'withdrawn');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-status')?.textContent ===
        'Download approvals loaded: 1 record(s), 0 pending.'
      );
    });
    assert.match(
      (await page.locator('#download-approval-rows').textContent()) ?? '',
      new RegExp(approvalId),
    );

    await page.selectOption('#download-approval-ledger-action', 'withdrawn');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-ledger-status')?.textContent ===
        'Decision ledger loaded: 1 event(s).'
      );
    });
    const ledgerRow = (await page.locator('#download-approval-ledger-rows').textContent()) ?? '';
    assert.match(ledgerRow, /withdrawn/);
    assert.match(ledgerRow, new RegExp(approvalId));

    const decision = await fetch(`${base}/workbench/download-approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-novadb-principal': 'reviewer@ops' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    assert.equal(decision.status, 409);
    await decision.text();

    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

interface NotificationEntryView {
  deliveryId: string;
  targetId: string;
  approvalId: string;
  kind: string;
  event: string;
  state: string;
  attempts: number;
  maxAttempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  deliveredAt: number | null;
}

interface NotificationPageView {
  notifications: NotificationEntryView[];
  total: number;
  limit: number;
  offset: number;
  targets: string[];
}

test('workbench notification panel filters, pages and replays download approval deliveries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-notifications-'));
  const receivedBodies: string[] = [];
  let receiverMode: 'ok' | 'fail' = 'ok';
  const receiver = createServer((request, response) => {
    let data = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      data += chunk;
    });
    request.on('end', () => {
      receivedBodies.push(data);
      if (receiverMode === 'ok') {
        response.writeHead(204);
        response.end();
      } else {
        response.writeHead(500, { 'content-type': 'text/plain' });
        response.end('hook down');
      }
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as { port: number }).port;
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    workbenchDownloadApproval: {
      ttlMs: 60_000,
      notify: {
        url: `http://127.0.0.1:${receiverPort}/approval-hook`,
        token: 'hook-token',
        maxAttempts: 1,
        baseDelayMs: 10,
        timeoutMs: 2_000,
        targets: [{ id: 'default' }, { id: 'digest', events: ['withdrawn'] }],
      },
    },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const listNotifications = async (query = ''): Promise<NotificationPageView> => {
    const response = await fetch(`${base}/workbench/download-approvals/notifications${query}`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { results: NotificationPageView | null };
    assert.ok(body.results !== null);
    return body.results;
  };
  const waitForNotifications = async (
    predicate: (page: NotificationPageView) => boolean,
    query = '',
  ): Promise<NotificationPageView> => {
    let latest: NotificationPageView | null = null;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      latest = await listNotifications(query);
      if (predicate(latest)) return latest;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`notification state not reached: ${JSON.stringify(latest)}`);
  };
  const requestExport = async (since: number | null, principal: string): Promise<string> => {
    const query = since === null ? '' : `?since=${String(since)}`;
    const response = await fetch(`${base}/workbench/overview/history/export${query}`, {
      headers: { 'x-novadb-principal': principal },
    });
    assert.equal(response.status, 202);
    const body = (await response.json()) as {
      results?: { approval?: { approvalId?: string } };
    };
    const approvalId = body.results?.approval?.approvalId;
    assert.ok(typeof approvalId === 'string');
    return approvalId;
  };
  try {
    const firstApproval = await requestExport(null, 'alice@ops');
    const approved = await fetch(
      `${base}/workbench/download-approvals/${firstApproval}/approve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-novadb-principal': 'bob@ops' },
        body: JSON.stringify({ decision: 'approve' }),
      },
    );
    assert.equal(approved.status, 200);
    await approved.text();
    const delivered = await waitForNotifications(
      (page) =>
        page.notifications.length >= 2 &&
        page.notifications.every((entry) => entry.state === 'delivered'),
    );
    assert.equal(delivered.total, 2);
    assert.equal(delivered.notifications[0]?.event, 'approved');
    assert.equal(delivered.notifications[1]?.event, 'requested');
    assert.equal(delivered.notifications[0]?.approvalId, firstApproval);
    assert.deepEqual(delivered.targets, ['default', 'digest']);

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#download-approval-notifications-status[data-state="ready"]');
    const runAxe = await attachAxe(page);
    assert.equal(
      await page.locator('#download-approval-notifications-status').textContent(),
      'Notification deliveries loaded: 2 of 2 delivery(s).',
    );
    assert.equal(await page.locator('#download-approval-notifications-rows tr').count(), 2);
    const firstRow =
      (await page.locator('#download-approval-notifications-rows tr').first().textContent()) ?? '';
    assert.match(firstRow, /approved/);
    assert.match(firstRow, /delivered/);
    assert.match(firstRow, /1 of 1/);
    assert.match(firstRow, /204/);
    assert.match(firstRow, new RegExp(firstApproval));
    assert.match(firstRow, /default/);
    assert.deepEqual(
      await page.locator('#download-approval-notifications-target option').allTextContents(),
      ['All targets', 'default', 'digest'],
    );

    const [targetFiltered] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().includes('/workbench/download-approvals/notifications?') &&
          response.url().includes('target=default'),
      ),
      page.selectOption('#download-approval-notifications-target', 'default'),
    ]);
    assert.equal(targetFiltered.status(), 200);
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 2 of 2 delivery(s).'
      );
    });
    assert.equal(await page.locator('#download-approval-notifications-rows tr').count(), 2);

    const [digestFiltered] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().includes('/workbench/download-approvals/notifications?') &&
          response.url().includes('target=digest'),
      ),
      page.selectOption('#download-approval-notifications-target', 'digest'),
    ]);
    assert.equal(digestFiltered.status(), 200);
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 0 of 0 delivery(s).'
      );
    });
    assert.equal(
      await page.locator('#download-approval-notifications-rows').textContent(),
      'No download approval notifications recorded.',
    );

    const [targetCleared] = await Promise.all([
      page.waitForResponse((response) => {
        const url = response.url();
        return (
          url.includes('/workbench/download-approvals/notifications?') &&
          !url.includes('target=') &&
          !url.includes('event=') &&
          !url.includes('kind=')
        );
      }),
      page.selectOption('#download-approval-notifications-target', ''),
    ]);
    assert.equal(targetCleared.status(), 200);
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 2 of 2 delivery(s).'
      );
    });

    await page.selectOption('#download-approval-notifications-event', 'approved');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 1 of 1 delivery(s).'
      );
    });
    assert.equal(await page.locator('#download-approval-notifications-rows tr').count(), 1);
    await page.selectOption('#download-approval-notifications-event', '');
    await page.selectOption('#download-approval-notifications-kind', 'transcript-export');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 0 of 0 delivery(s).'
      );
    });
    assert.equal(
      await page.locator('#download-approval-notifications-rows').textContent(),
      'No download approval notifications recorded.',
    );
    await page.selectOption('#download-approval-notifications-kind', '');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 2 of 2 delivery(s).'
      );
    });

    const approvedDeliveryId = delivered.notifications[0]!.deliveryId;
    const [searched] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().includes('/workbench/download-approvals/notifications?') &&
          response.url().includes('q=approved'),
      ),
      (async () => {
        await page.fill('#download-approval-notifications-q', 'approved');
        await page.click('#download-approval-notifications-search');
      })(),
    ]);
    assert.equal(searched.status(), 200);
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 1 of 1 delivery(s).'
      );
    });
    assert.equal(await page.locator('#download-approval-notifications-rows tr').count(), 1);
    assert.equal(
      await page.locator('#download-approval-notification-detail').isHidden(),
      true,
    );
    await page.click(
      `#download-approval-notifications-rows button[data-download-approval-notification-view="${approvedDeliveryId}"]`,
    );
    assert.equal(
      await page.locator('#download-approval-notification-detail').isVisible(),
      true,
    );
    assert.equal(
      await page.locator('#download-approval-notification-detail-status').textContent(),
      `Notification delivery ${approvedDeliveryId} details.`,
    );
    const detailFields =
      (await page.locator('#download-approval-notification-detail-fields').textContent()) ?? '';
    assert.match(detailFields, new RegExp(approvedDeliveryId));
    assert.match(detailFields, /approved/);
    assert.match(detailFields, /1 of 1/);
    const detailBody =
      (await page.locator('#download-approval-notification-detail-body').textContent()) ?? '';
    assert.match(detailBody, /"event": "approved"/);
    assert.match(detailBody, new RegExp(firstApproval));
    await page.click('#download-approval-notification-detail-close');
    assert.equal(
      await page.locator('#download-approval-notification-detail').isHidden(),
      true,
    );

    await page.fill('#download-approval-notifications-q', 'nothing-matches-this');
    await page.press('#download-approval-notifications-q', 'Enter');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 0 of 0 delivery(s).'
      );
    });
    assert.equal(
      await page.locator('#download-approval-notifications-rows').textContent(),
      'No download approval notifications recorded.',
    );
    await page.fill('#download-approval-notifications-q', '');
    await page.click('#download-approval-notifications-search');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 2 of 2 delivery(s).'
      );
    });

    receiverMode = 'fail';
    const deadApproval = await requestExport(1, 'carol@ops');
    const deadPage = await waitForNotifications((view) =>
      view.notifications.some(
        (entry) => entry.approvalId === deadApproval && entry.state === 'dead',
      ),
    );
    const deadEntry = deadPage.notifications.find((entry) => entry.approvalId === deadApproval);
    assert.ok(deadEntry !== undefined);
    assert.equal(deadEntry.kind, 'overview-history-export');
    assert.equal(deadEntry.event, 'requested');
    assert.equal(deadEntry.attempts, 1);
    assert.equal(deadEntry.lastStatusCode, 500);
    assert.equal(deadEntry.lastError, 'webhook responded 500: hook down');

    await page.click('#download-approval-notifications-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 3 of 3 delivery(s).'
      );
    });
    const deadRowLocator = page.locator(
      `#download-approval-notifications-rows tr[data-download-approval-notification="${deadEntry.deliveryId}"]`,
    );
    const deadRowText = (await deadRowLocator.textContent()) ?? '';
    assert.match(deadRowText, /dead/);
    assert.match(deadRowText, /webhook responded 500: hook down/);
    assert.equal(
      await deadRowLocator
        .locator(`button[data-download-approval-notification-replay="${deadEntry.deliveryId}"]`)
        .count(),
      1,
    );
    await page.click(
      `#download-approval-notifications-rows button[data-download-approval-notification-view="${deadEntry.deliveryId}"]`,
    );
    const deadDetailFields =
      (await page.locator('#download-approval-notification-detail-fields').textContent()) ?? '';
    assert.match(deadDetailFields, /dead/);
    assert.match(deadDetailFields, /webhook responded 500: hook down/);
    assert.match(deadDetailFields, /500/);
    await page.click('#download-approval-notification-detail-close');
    assert.equal(
      await page.locator('#download-approval-notification-detail').isHidden(),
      true,
    );

    receiverMode = 'ok';
    const beforeReplay = receivedBodies.length;
    await page.click(
      `#download-approval-notifications-rows button[data-download-approval-notification-replay="${deadEntry.deliveryId}"]`,
    );
    await page.waitForFunction(
      (deliveryId: string) => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        const row = scope.document.querySelector(
          `#download-approval-notifications-rows tr[data-download-approval-notification="${deliveryId}"]`,
        );
        const status =
          scope.document.querySelector('#download-approval-notifications-status')?.textContent ?? '';
        return (
          row !== null && (row.textContent ?? '').includes('delivered') && status.includes('replayed')
        );
      },
      deadEntry.deliveryId,
    );
    assert.equal(
      await page.locator('#download-approval-notifications-status').textContent(),
      `Notification delivery ${deadEntry.deliveryId} replayed: 3 of 3 delivery(s) loaded.`,
    );
    assert.equal(receivedBodies.length, beforeReplay + 1);
    const replayedBody = JSON.parse(receivedBodies.at(-1) ?? '{}') as Record<string, unknown>;
    assert.equal(replayedBody['event'], 'requested');
    assert.equal(replayedBody['approvalId'], deadApproval);
    const replayedRowText = (await deadRowLocator.textContent()) ?? '';
    assert.match(replayedRowText, /delivered/);
    assert.match(replayedRowText, /1 of 1/);

    for (let index = 0; index < 18; index += 1) {
      await requestExport(100 + index, `user${String(index)}@ops`);
    }
    const paged = await waitForNotifications(
      (view) =>
        view.total === 21 &&
        view.notifications.length === 21 &&
        view.notifications.every((entry) => entry.state !== 'pending'),
    );
    assert.equal(paged.total, 21);
    await page.click('#download-approval-notifications-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 20 of 21 delivery(s).'
      );
    });
    assert.equal(await page.locator('#download-approval-notifications-rows tr').count(), 20);
    assert.equal(await page.locator('#download-approval-notifications-more').isDisabled(), false);
    await page.click('#download-approval-notifications-more');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 21 of 21 delivery(s).'
      );
    });
    assert.equal(await page.locator('#download-approval-notifications-rows tr').count(), 21);
    assert.equal(await page.locator('#download-approval-notifications-more').isDisabled(), true);

    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench notification panel cancels pending deliveries, replays dead deliveries per target and purges terminal entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-notifications-admin-'));
  const receivedBodies: string[] = [];
  const receiver = createServer((request, response) => {
    let data = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      data += chunk;
    });
    request.on('end', () => {
      receivedBodies.push(data);
      response.writeHead(204);
      response.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as { port: number }).port;
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    workbenchDownloadApproval: {
      ttlMs: 60_000,
      notify: {
        url: `http://127.0.0.1:${receiverPort}/healthy-hook`,
        maxAttempts: 1,
        baseDelayMs: 10,
        timeoutMs: 2_000,
        targets: [
          { id: 'healthy' },
          {
            id: 'stalled',
            url: 'http://127.0.0.1:1/stalled-hook',
            maxAttempts: 5,
            baseDelayMs: 60_000,
          },
          {
            id: 'dead',
            url: 'http://127.0.0.1:1/dead-hook',
            maxAttempts: 1,
            baseDelayMs: 10,
          },
        ],
      },
    },
    workbenchDownloadApprovalDeliveryIntervalMs: 15,
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const listNotifications = async (query = ''): Promise<NotificationPageView> => {
    const response = await fetch(`${base}/workbench/download-approvals/notifications${query}`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { results: NotificationPageView | null };
    assert.ok(body.results !== null);
    return body.results;
  };
  const waitForNotifications = async (
    predicate: (page: NotificationPageView) => boolean,
  ): Promise<NotificationPageView> => {
    let latest: NotificationPageView | null = null;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      latest = await listNotifications();
      if (predicate(latest)) return latest;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`notification state not reached: ${JSON.stringify(latest)}`);
  };
  try {
    const requested = await fetch(`${base}/workbench/overview/history/export`, {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);
    await requested.text();
    const initial = await waitForNotifications(
      (view) =>
        view.notifications.length === 3 &&
        view.notifications.some((entry) => entry.state === 'delivered') &&
        view.notifications.some((entry) => entry.state === 'pending') &&
        view.notifications.some((entry) => entry.state === 'dead'),
    );
    const stalledEntry = initial.notifications.find((entry) => entry.targetId === 'stalled');
    const deadEntry = initial.notifications.find((entry) => entry.targetId === 'dead');
    assert.ok(stalledEntry !== undefined);
    assert.ok(deadEntry !== undefined);
    assert.equal(stalledEntry.attempts, 1);
    assert.equal(deadEntry.attempts, 1);

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#download-approval-notifications-status[data-state="ready"]');
    const runAxe = await attachAxe(page);
    assert.equal(await page.locator('#download-approval-notification-summary li').count(), 3);
    assert.deepEqual(
      await page.locator('#download-approval-notification-summary li').allTextContents(),
      [
        'dead: 0 pending, 0 delivered, 1 dead, 0 cancelled (1 total).',
        'healthy: 0 pending, 1 delivered, 0 dead, 0 cancelled (1 total).',
        'stalled: 1 pending, 0 delivered, 0 dead, 0 cancelled (1 total).',
      ],
    );
    assert.equal(
      await page
        .locator(
          `#download-approval-notifications-rows button[data-download-approval-notification-cancel="${stalledEntry.deliveryId}"]`,
        )
        .count(),
      1,
    );
    assert.equal(
      await page
        .locator(
          `#download-approval-notifications-rows button[data-download-approval-notification-cancel="${deadEntry.deliveryId}"]`,
        )
        .count(),
      0,
    );

    await page.click(
      `#download-approval-notifications-rows button[data-download-approval-notification-cancel="${stalledEntry.deliveryId}"]`,
    );
    await page.waitForFunction(
      (deliveryId: string) => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        const row = scope.document.querySelector(
          `#download-approval-notifications-rows tr[data-download-approval-notification="${deliveryId}"]`,
        );
        return row !== null && (row.textContent ?? '').includes('cancelled');
      },
      stalledEntry.deliveryId,
    );
    assert.equal(
      await page.locator('#download-approval-notifications-status').textContent(),
      `Notification delivery ${stalledEntry.deliveryId} cancelled: 3 of 3 delivery(s) loaded.`,
    );
    assert.deepEqual(
      await page.locator('#download-approval-notification-summary li').allTextContents(),
      [
        'dead: 0 pending, 0 delivered, 1 dead, 0 cancelled (1 total).',
        'healthy: 0 pending, 1 delivered, 0 dead, 0 cancelled (1 total).',
        'stalled: 0 pending, 0 delivered, 0 dead, 1 cancelled (1 total).',
      ],
    );

    await page.selectOption('#download-approval-notifications-state', 'cancelled');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 1 of 1 delivery(s).'
      );
    });
    assert.equal(await page.locator('#download-approval-notifications-rows tr').count(), 1);
    await page.selectOption('#download-approval-notifications-state', '');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 3 of 3 delivery(s).'
      );
    });

    await page.selectOption('#download-approval-notifications-target', 'dead');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 1 of 1 delivery(s).'
      );
    });
    await page.click('#download-approval-notifications-replay-dead');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Replayed 1 dead notification delivery(s): 1 of 1 delivery(s) loaded.'
      );
    });
    const replayedRow =
      (await page
        .locator(
          `#download-approval-notifications-rows tr[data-download-approval-notification="${deadEntry.deliveryId}"]`,
        )
        .textContent()) ?? '';
    assert.match(replayedRow, /dead/);
    assert.equal(
      await page
        .locator(
          `#download-approval-notifications-rows button[data-download-approval-notification-replay="${deadEntry.deliveryId}"]`,
        )
        .count(),
      1,
    );

    await page.click('#download-approval-notifications-purge');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Purged 1 terminal notification delivery(s): 0 of 0 delivery(s) loaded.'
      );
    });
    assert.match(
      (await page.locator('#download-approval-notifications-rows').textContent()) ?? '',
      /No download approval notifications recorded\./,
    );
    assert.deepEqual(
      await page.locator('#download-approval-notification-summary li').allTextContents(),
      [
        'dead: 0 pending, 0 delivered, 0 dead, 0 cancelled (0 total).',
        'healthy: 0 pending, 1 delivered, 0 dead, 0 cancelled (1 total).',
        'stalled: 0 pending, 0 delivered, 0 dead, 1 cancelled (1 total).',
      ],
    );

    await page.selectOption('#download-approval-notifications-target', '');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Notification deliveries loaded: 2 of 2 delivery(s).'
      );
    });
    await page.click('#download-approval-notifications-purge');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#download-approval-notifications-status')?.textContent ===
        'Purged 2 terminal notification delivery(s): 0 of 0 delivery(s) loaded.'
      );
    });
    assert.equal(await page.locator('#download-approval-notifications-rows tr').count(), 1);
    assert.deepEqual(
      await page.locator('#download-approval-notification-summary li').allTextContents(),
      [
        'dead: 0 pending, 0 delivered, 0 dead, 0 cancelled (0 total).',
        'healthy: 0 pending, 0 delivered, 0 dead, 0 cancelled (0 total).',
        'stalled: 0 pending, 0 delivered, 0 dead, 0 cancelled (0 total).',
      ],
    );

    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});


test('workbench notification panel shows signed inbound receipts in rows and delivery details', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-notifications-receipt-'));
  const receiver = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(204);
      response.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as { port: number }).port;
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, {
    workbenchDownloadApproval: {
      ttlMs: 60_000,
      notify: {
        url: `http://127.0.0.1:${receiverPort}/receipt-hook`,
        secret: 'browser-secret',
        maxAttempts: 1,
        baseDelayMs: 10,
        timeoutMs: 2_000,
      },
    },
    workbenchDownloadApprovalDeliveryIntervalMs: 15,
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const listNotifications = async (): Promise<NotificationPageView> => {
    const response = await fetch(`${base}/workbench/download-approvals/notifications`, {
      headers: { accept: 'application/json' },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { results: NotificationPageView | null };
    assert.ok(body.results !== null);
    return body.results;
  };
  try {
    const requested = await fetch(`${base}/workbench/overview/history/export`, {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);
    await requested.text();
    let deliveredId: string | null = null;
    for (let attempt = 0; attempt < 200 && deliveredId === null; attempt += 1) {
      const page = await listNotifications();
      const delivered = page.notifications.find((entry) => entry.state === 'delivered');
      if (delivered !== undefined) deliveredId = delivered.deliveryId;
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(deliveredId !== null);
    const receiptInput = {
      deliveryId: deliveredId,
      status: 'acknowledged' as const,
      actor: 'ops-bot',
      note: 'ticket-99 handled',
    };
    const timestamp = Date.now();
    const receiptResponse = await fetch(
      `${base}/workbench/download-approvals/notifications/${deliveredId}/receipt`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER]: String(timestamp),
          [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER]:
            workbenchDownloadApprovalNotificationReceiptSignature(
              'browser-secret',
              receiptInput,
              timestamp,
            ),
        },
        body: JSON.stringify(receiptInput),
      },
    );
    assert.equal(receiptResponse.status, 201);
    await receiptResponse.text();

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(`${base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('html[data-workbench="ready"]');
    await page.waitForSelector('#download-approval-notifications-status[data-state="ready"]');
    const runAxe = await attachAxe(page);
    const row =
      (await page
        .locator(
          `#download-approval-notifications-rows tr[data-download-approval-notification="${deliveredId}"]`,
        )
        .textContent()) ?? '';
    assert.match(row, /acknowledged/);
    await page.click(
      `#download-approval-notifications-rows button[data-download-approval-notification-view="${deliveredId}"]`,
    );
    assert.equal(await page.locator('#download-approval-notification-detail').isVisible(), true);
    assert.equal(
      await page.locator('#download-approval-notification-detail-status').textContent(),
      `Notification delivery ${deliveredId} details.`,
    );
    const fields =
      (await page.locator('#download-approval-notification-detail-fields').textContent()) ?? '';
    assert.match(fields, /acknowledged/);
    assert.match(fields, /ops-bot/);
    assert.match(fields, /ticket-99 handled/);
    assert.match(fields, /Receipt received/);
    assert.match(fields, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
