import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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

async function startFakeGcp(): Promise<{ base: string; close(): Promise<void> }> {
  const fake = createServer((req, res) => {
    const url = req.url ?? '';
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
  return {
    base: `http://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      fake.closeAllConnections();
      await new Promise<void>((resolve) => fake.close(() => resolve()));
    },
  };
}

async function startServer(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-gcp-browser-'));
  const fake = await startFakeGcp();
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    gcp: { endpoint: fake.base, tokenSource: null },
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      await fake.close();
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

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, text: await response.text() };
}

function waitForCount(page: Page, selector: string, count: number): Promise<unknown> {
  return page.waitForFunction(
    ({ selector: target, count: expected }) => {
      const scope = globalThis as unknown as {
        document: { querySelectorAll(selector: string): { length: number } };
      };
      return scope.document.querySelectorAll(target).length === expected;
    },
    { selector, count },
  );
}

function waitForText(page: Page, selector: string, text: string): Promise<unknown> {
  return page.waitForFunction(
    ({ selector: target, text: expected }) => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return scope.document.querySelector(target)?.textContent === expected;
    },
    { selector, text },
  );
}

test('workbench gcp panel renders connectors, audit history, filters and refreshes', async () => {
  const running = await startServer();
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    for (const registration of [
      {
        id: 'events',
        kind: 'pubsub',
        location: 'pubsub://acme-analytics/orders-events',
        credentialsRef: 'gcp://analytics',
        priority: 100,
      },
      {
        id: 'lake',
        kind: 'gcs',
        location: 'gs://acme-lake',
        credentialsRef: 'gcp://analytics',
        priority: 250,
      },
      {
        id: 'bq-main',
        kind: 'bigquery',
        location: 'bigquery://acme-analytics/analytics/orders',
        priority: 150,
      },
    ]) {
      const created = await call(running.base, 'POST', '/admin/gcp/connectors', registration);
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

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${running.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#gcp-status[data-state="ready"]');
    await page.waitForSelector('#gcp-connectors-body tr');
    await page.waitForSelector('#gcp-audit-history-body tr');
    await page.waitForSelector('#gcp-bindings-body tr');
    await page.waitForSelector('#gcp-probe-history-body tr');

    assert.equal(await page.locator('.workbench-nav a[href="#gcp-section"]').count(), 1);
    assert.equal(await page.locator('#gcp-refresh-state').textContent(), 'Ready');
    assert.deepEqual(
      await page.locator('#gcp-connectors thead th').allTextContents(),
      ['Connector', 'Kind', 'Location', 'Credentials', 'Priority', 'Capabilities', 'Health'],
    );
    assert.equal(
      await page.locator('#gcp-credentials').textContent(),
      'Credentials: default-chain | provider default | expireAfterMs 900000 | chain environment > service-account > metadata | no secrets in config',
    );
    assert.deepEqual(
      await page.locator('#gcp-audit-history thead th').allTextContents(),
      ['Sequence', 'Recorded at', 'Action', 'Connector', 'Kind', 'Digest'],
    );
    assert.deepEqual(
      await page.locator('#gcp-bindings thead th').allTextContents(),
      ['Binding', 'Kind', 'Connectors', 'Provider', 'Source'],
    );
    assert.deepEqual(
      await page.locator('#gcp-probe-history thead th').allTextContents(),
      ['Probed at', 'Connector', 'Kind', 'Result', 'Latency (ms)', 'Message'],
    );
    const initialBindings: string[][] = [];
    for (let index = 0; index < 2; index += 1) {
      initialBindings.push(
        await page.locator('#gcp-bindings-body tr').nth(index).locator('td').allTextContents(),
      );
    }
    assert.deepEqual(initialBindings, [
      ['named-1', 'named', 'events', 'default', 'default-chain'],
      ['named-2', 'named', 'lake', 'default', 'default-chain'],
    ]);
    assert.equal(
      await page.locator('#gcp-probe-history-body').textContent(),
      'No GCP health probes recorded.',
    );
    assert.equal(await page.locator('#gcp-connectors-body tr').count(), 2);
    const lakeCells = await page.locator('#gcp-connectors-body tr').nth(0).locator('td').allTextContents();
    assert.deepEqual(lakeCells.slice(0, 6), [
      'lake', 'gcs', '[redacted]', '[redacted]', '50', 'batch-read, batch-write',
    ]);
    assert.match(lakeCells[6] ?? '', /^Probe/);
    const eventsCells = await page.locator('#gcp-connectors-body tr').nth(1).locator('td').allTextContents();
    assert.deepEqual(eventsCells.slice(0, 6), [
      'events', 'pubsub', '[redacted]', '[redacted]', '100', 'stream, batch-read, batch-write',
    ]);
    assert.match(eventsCells[6] ?? '', /^Probe/);

    assert.equal(await page.locator('#gcp-audit-history-body tr').count(), 5);
    const expectedAuditRows = [
      ['5', 'remove', 'bq-main', 'bigquery'],
      ['4', 'update', 'lake', 'gcs'],
      ['3', 'register', 'bq-main', 'bigquery'],
      ['2', 'register', 'lake', 'gcs'],
      ['1', 'register', 'events', 'pubsub'],
    ];
    for (const [index, expected] of expectedAuditRows.entries()) {
      const cells = await page
        .locator('#gcp-audit-history-body tr')
        .nth(index)
        .locator('td')
        .allTextContents();
      assert.deepEqual([cells[0], cells[2], cells[3], cells[4]], expected);
      assert.match(cells[1] ?? '', /^\d{4}-\d{2}-\d{2}T/);
      assert.match(cells[5] ?? '', /^[0-9a-f]{12}$/);
    }

    assert.equal(
      await page.locator('#gcp-summary').textContent(),
      'Connectors 2 | connector audit entries 5',
    );
    assert.match(
      (await page.locator('#gcp-audit').textContent()) ?? '',
      /^Connector audit: 5 entries \| head #5 [0-9a-f]{12} \| chain verified$/,
    );

    await page.selectOption('#gcp-audit-action', 'update');
    await waitForText(page, '#gcp-status', 'GCP connectors refreshed: 2 connectors, 1 audit entries shown.');
    assert.equal(await page.locator('#gcp-audit-history-body tr').count(), 1);
    const updatedEntry = await page
      .locator('#gcp-audit-history-body tr')
      .nth(0)
      .locator('td')
      .allTextContents();
    assert.equal(updatedEntry[0], '4');
    assert.equal(updatedEntry[2], 'update');
    assert.equal(updatedEntry[3], 'lake');
    assert.equal(updatedEntry[4], 'gcs');

    await page.selectOption('#gcp-audit-action', '');
    await waitForText(page, '#gcp-status', 'GCP connectors refreshed: 2 connectors, 5 audit entries shown.');
    assert.equal(await page.locator('#gcp-audit-history-body tr').count(), 5);

    const alerts = await call(running.base, 'POST', '/admin/gcp/connectors', {
      id: 'alerts',
      kind: 'pubsub',
      location: 'pubsub://acme-analytics/alerts',
      priority: 200,
    });
    assert.equal(alerts.status, 200, alerts.text);
    await page.waitForFunction(
      () => {
        const scope = globalThis as unknown as {
          document: {
            querySelector(selector: string): { textContent: string | null } | null;
          };
        };
        return (
          scope.document.querySelector('#gcp-summary')?.textContent ===
          'Connectors 3 | connector audit entries 6'
        );
      },
      undefined,
      { timeout: 12_000 },
    );
    assert.equal(await page.locator('#gcp-connectors-body tr').count(), 3);
    assert.equal(await page.locator('#gcp-audit-history-body tr').count(), 6);
    const autoEntry = await page
      .locator('#gcp-audit-history-body tr')
      .nth(0)
      .locator('td')
      .allTextContents();
    assert.equal(autoEntry[0], '6');
    assert.equal(autoEntry[2], 'register');
    assert.equal(autoEntry[3], 'alerts');

    const deleted = await call(running.base, 'DELETE', '/admin/gcp/connectors/events');
    assert.equal(deleted.status, 200, deleted.text);
    await page.click('#gcp-refresh');
    await waitForText(page, '#gcp-status', 'GCP connectors refreshed: 2 connectors, 7 audit entries shown.');
    assert.equal(await page.locator('#gcp-connectors-body tr').count(), 2);
    for (const [index, expected] of [
      ['lake', 'gcs'],
      ['alerts', 'pubsub'],
    ].entries()) {
      const cells = await page
        .locator('#gcp-connectors-body tr')
        .nth(index)
        .locator('td')
        .allTextContents();
      assert.deepEqual(cells.slice(0, 2), expected);
    }
    assert.equal(await page.locator('#gcp-audit-history-body tr').count(), 7);
    const deletedEntry = await page
      .locator('#gcp-audit-history-body tr')
      .nth(0)
      .locator('td')
      .allTextContents();
    assert.equal(deletedEntry[0], '7');
    assert.equal(deletedEntry[2], 'remove');
    assert.equal(deletedEntry[3], 'events');
    assert.equal(
      await page.locator('#gcp-summary').textContent(),
      'Connectors 2 | connector audit entries 7',
    );
    assert.match(
      (await page.locator('#gcp-audit').textContent()) ?? '',
      /^Connector audit: 7 entries \| head #7 [0-9a-f]{12} \| chain verified$/,
    );
    await waitForCount(page, '#gcp-audit-history-body tr', 7);

    const broken = await call(running.base, 'POST', '/admin/gcp/connectors', {
      id: 'broken',
      kind: 'gcs',
      location: 'gs://fail-lake',
      priority: 100,
    });
    assert.equal(broken.status, 200, broken.text);
    await page.click('#gcp-refresh');
    await waitForText(page, '#gcp-status', 'GCP connectors refreshed: 3 connectors, 8 audit entries shown.');

    assert.equal(
      await page.locator('#gcp-connectors-body tr').nth(0).locator('td').first().textContent(),
      'broken',
    );
    assert.equal(
      await page.locator('#gcp-connectors-body tr').nth(1).locator('td').first().textContent(),
      'lake',
    );
    const brokenBindings: string[][] = [];
    for (let index = 0; index < 2; index += 1) {
      brokenBindings.push(
        await page.locator('#gcp-bindings-body tr').nth(index).locator('td').allTextContents(),
      );
    }
    assert.deepEqual(brokenBindings, [
      ['default', 'default', 'broken, alerts', 'default', 'default-chain'],
      ['named-1', 'named', 'lake', 'default', 'default-chain'],
    ]);
    await page.locator('#gcp-connectors-body tr').nth(1).locator('button[data-gcp-health]').click();
    await waitForText(page, '#gcp-connectors-body tr:nth-child(2) .gcp-health-text', 'Healthy');
    await page.locator('#gcp-connectors-body tr').nth(0).locator('button[data-gcp-health]').click();
    await page.waitForFunction(
      () => {
        const scope = globalThis as unknown as {
          document: {
            querySelector(selector: string): { textContent: string | null } | null;
          };
        };
        const text =
          scope.document.querySelector('#gcp-connectors-body tr:nth-child(1) .gcp-health-text')
            ?.textContent ?? '';
        return text.startsWith('Unhealthy: ') && text.includes('500');
      },
      undefined,
      { timeout: 12_000 },
    );

    await waitForCount(page, '#gcp-probe-history-body tr', 2);
    const probeRows: string[][] = [];
    for (let index = 0; index < 2; index += 1) {
      probeRows.push(
        await page.locator('#gcp-probe-history-body tr').nth(index).locator('td').allTextContents(),
      );
    }
    assert.equal(probeRows[0]![1], 'broken');
    assert.equal(probeRows[0]![2], 'gcs');
    assert.equal(probeRows[0]![3], 'Unhealthy');
    assert.match(probeRows[0]![0]!, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(probeRows[0]![5]!, /500/);
    assert.equal(probeRows[1]![1], 'lake');
    assert.equal(probeRows[1]![3], 'Healthy');
    assert.equal(probeRows[1]![5], '-');

    const configured = await call(running.base, 'POST', '/admin/gcp/credentials', {
      provider: 'environment',
      expireAfterMs: 60000,
    });
    assert.equal(configured.status, 200, configured.text);
    await page.click('#gcp-refresh');
    await waitForText(
      page,
      '#gcp-credentials',
      'Credentials: configured | provider environment | expireAfterMs 60000 | chain environment > service-account > metadata | no secrets in config',
    );
    const configuredBindings = await page
      .locator('#gcp-bindings-body tr')
      .nth(0)
      .locator('td')
      .allTextContents();
    assert.deepEqual(configuredBindings, [
      'default',
      'default',
      'broken, alerts',
      'environment',
      'configured',
    ]);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);
  } finally {
    await browser.close();
    await running.close();
  }
});
