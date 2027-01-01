import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

const require = createRequire(import.meta.url);

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

async function startServer(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-browser-'));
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

async function runAxe(page: Page): Promise<string[]> {
  await page.evaluate(readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'));
  return page.evaluate(async () => {
    const scope = globalThis as unknown as {
      axe: { run: () => Promise<{ violations: { id: string; help: string }[] }> };
    };
    const report = await scope.axe.run();
    return report.violations.map((violation) => `${violation.id}: ${violation.help}`);
  });
}

async function push(
  base: string,
  connectorId: string,
  items: unknown[],
  reason?: string,
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const response = await fetch(`${base}/connectors/${connectorId}/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-novadb-principal': 'bob@platform' },
    body: JSON.stringify({ items, ...(reason === undefined ? {} : { reason }) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
    text,
  };
}

test('workbench aws connector panel renders connectors, approvals and filters', async () => {
  const ts = await startServer();
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const register = await fetch(`${ts.base}/admin/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'orders-bucket',
        kind: 's3',
        location: 's3://orders-bucket',
        approval: 'required',
      }),
    });
    assert.equal(register.status, 200, await register.text());

    const first = await push(ts.base, 'orders-bucket', [{ key: 'kv/a' }], 'rotate values');
    assert.equal(first.status, 202, first.text);
    const second = await push(ts.base, 'orders-bucket', [{ key: 'kv/b' }, { key: 'kv/c' }]);
    assert.equal(second.status, 202, second.text);
    const secondId = (second.body.results as { approval: { approvalId: string } }).approval
      .approvalId;
    const reject = await fetch(`${ts.base}/aws/push-approvals/${secondId}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-novadb-principal': 'bob@platform' },
      body: JSON.stringify({ reason: 'not needed' }),
    });
    assert.equal(reject.status, 200, await reject.text());

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#aws-status[data-state="ready"]');
    await page.waitForSelector('#aws-connectors-body tr');
    await page.waitForSelector('#aws-approvals-body tr');

    assert.deepEqual(
      await page.locator('#aws-connectors thead th').allTextContents(),
      ['Connector', 'Kind', 'Location', 'Credentials', 'Priority', 'Approval', 'Capabilities'],
    );
    assert.equal(await page.locator('#aws-connectors-body tr').count(), 1);
    assert.deepEqual(
      await page.locator('#aws-connectors-body tr').nth(0).locator('td').allTextContents(),
      [
        'orders-bucket',
        's3',
        's3://orders-bucket',
        'aws://default',
        '100',
        'required',
        'batch-read, batch-write',
      ],
    );

    assert.equal(await page.locator('#aws-approvals-body tr').count(), 2);
    const firstRow = page.locator('#aws-approvals-body tr').nth(0);
    assert.equal(await firstRow.getAttribute('data-approval-state'), 'rejected');
    const firstCells = await firstRow.locator('td').allTextContents();
    assert.equal(firstCells[0], secondId);
    assert.equal(firstCells[1], 'orders-bucket');
    assert.equal(firstCells[2], 's3');
    assert.equal(firstCells[3], 'rejected');
    assert.equal(firstCells[4], '2');
    assert.equal(firstCells[5], 'bob@platform');
    assert.match(firstCells[6] ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(firstCells[7], 'bob@platform');
    assert.equal(firstCells[8], 'not needed');
    const secondRow = page.locator('#aws-approvals-body tr').nth(1);
    assert.equal(await secondRow.getAttribute('data-approval-state'), 'pending');
    const secondCells = await secondRow.locator('td').allTextContents();
    assert.equal(secondCells[3], 'pending');
    assert.equal(secondCells[4], '1');
    assert.equal(secondCells[8], 'rotate values');

    assert.equal(
      await page.locator('#aws-summary').textContent(),
      'Connectors 1 | push approvals 2 (pending 1, approved 0, completed 0, failed 0, rejected 1)',
    );
    assert.equal(await page.locator('#aws-approval-distribution li').count(), 5);
    assert.deepEqual(
      await page.locator('#aws-approval-distribution .aws-distribution-count').allTextContents(),
      ['1', '0', '0', '0', '1'],
    );
    assert.equal(
      await page.locator('#aws-approval-distribution progress').nth(0).getAttribute('value'),
      '1',
    );

    await page.selectOption('#aws-approval-state', 'rejected');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelectorAll(selector: string): { length: number } };
      };
      return scope.document.querySelectorAll('#aws-approvals-body tr').length === 1;
    });
    const filtered = page.locator('#aws-approvals-body tr');
    assert.equal(await filtered.nth(0).getAttribute('data-approval-state'), 'rejected');
    assert.equal(
      await page.locator('#aws-status').textContent(),
      'AWS connectors refreshed: 1 connectors, 1 push approvals shown.',
    );

    await page.selectOption('#aws-approval-state', '');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelectorAll(selector: string): { length: number } };
      };
      return scope.document.querySelectorAll('#aws-approvals-body tr').length === 2;
    });

    const third = await push(ts.base, 'orders-bucket', [{ key: 'kv/d' }]);
    assert.equal(third.status, 202, third.text);
    await page.click('#aws-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
          querySelectorAll(selector: string): { length: number };
        };
      };
      return (
        scope.document.querySelectorAll('#aws-approvals-body tr').length === 3 &&
        (scope.document.querySelector('#aws-summary')?.textContent ?? '').includes(
          'pending 2',
        )
      );
    });
    assert.equal(
      await page.locator('#aws-summary').textContent(),
      'Connectors 1 | push approvals 3 (pending 2, approved 0, completed 0, failed 0, rejected 1)',
    );
    assert.equal(await page.locator('#aws-approvals-body tr').nth(0).getAttribute('data-approval-state'), 'pending');

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);
  } finally {
    await browser.close();
    await ts.close();
  }
});
