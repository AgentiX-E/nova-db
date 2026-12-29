import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer, type NovaServerOptions } from '../src/http/server.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';
import type { SnapshotApprovalsOptions } from '../src/http/storage-snapshot-approvals.ts';

const require = createRequire(import.meta.url);

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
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

function registration(backend: IStorageBackend): ObjectStoreBackendRegistration {
  return {
    name: 'aws-s3',
    package: '@agentix-e/novadb-extension-aws',
    schemes: ['s3'],
    priority: 100,
    configEpoch: 1,
    globalEpoch: 1,
    backend,
  };
}

async function startServer(options: {
  readonly registry: ObjectStoreRegistry;
  readonly approvals?: SnapshotApprovalsOptions;
}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-storage-browser-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: {
      fsync: false,
      tiers: [{ tier: 'archive', location: 's3://novadb-archive/snapshots?region=us-east-1' }],
    },
  });
  const serverOptions: NovaServerOptions = {
    objectStoreRegistry: options.registry,
    snapshotSchedules: { autoTickMs: null },
    ...(options.approvals === undefined ? {} : { snapshotApprovals: options.approvals }),
  };
  const server = createNovaServer(config, serverOptions);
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
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers = { ...headers, 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function resultsOf(result: { json: Record<string, unknown> | null }): Record<string, unknown> {
  const results = result.json?.['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results));
  return results as Record<string, unknown>;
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

async function createTable(base: string, tenant: string): Promise<void> {
  const response = await call(
    base,
    'POST',
    '/tables',
    { tableName: 'orders', key: { partitionKey: 'pk' } },
    { 'x-nova-tenant': tenant },
  );
  assert.equal(response.status, 202, JSON.stringify(response.json));
}

async function createSnapshot(base: string, tenant: string): Promise<string> {
  const table = await call(base, 'GET', '/tables/orders', undefined, { 'x-nova-tenant': tenant });
  assert.equal(table.status, 200, JSON.stringify(table.json));
  const lsn = table.json?.['applied'];
  assert.equal(typeof lsn, 'number');
  const captured = await call(
    base,
    'POST',
    '/snapshots',
    { table: 'orders', lsn, chunks: 1 },
    { 'x-nova-tenant': tenant },
  );
  assert.equal(captured.status, 200, JSON.stringify(captured.json));
  const snapshotId = resultsOf(captured)['snapshotId'];
  assert.equal(typeof snapshotId, 'string');
  return snapshotId as string;
}

test('workbench storage panel observes storage state and gates snapshot deletion through approval', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({
    registry,
    approvals: { operations: ['delete'], approvers: ['reviewer@ops'] },
  });
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    await createTable(ts.base, 'default');
    const seeded = await call(ts.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'PUT', key: { partitionKey: 'a' }, value: { n: 1 } }],
    });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.json));
    const s1 = await createSnapshot(ts.base, 'default');
    const schedule = await call(ts.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 3600,
      retention: { keepLast: 2 },
    });
    assert.equal(schedule.status, 200, JSON.stringify(schedule.json));
    const requestedDelete = await call(ts.base, 'DELETE', `/snapshots/${s1}`);
    assert.equal(requestedDelete.status, 202, JSON.stringify(requestedDelete.json));
    const a1 = resultsOf(requestedDelete)['approval'] as Record<string, unknown>;
    assert.equal(a1['state'], 'pending');

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    await page.waitForSelector('#storage-snapshots-body tr');
    const runAxe = await attachAxe(page);

    assert.match(
      (await page.locator('#storage-snapshots-body').textContent()) ?? '',
      new RegExp(`${s1}[\\s\\S]*orders`),
    );
    assert.match((await page.locator('#storage-schedules-body').textContent()) ?? '', /c1[\s\S]*3600/);
    assert.match((await page.locator('#storage-backends-body').textContent()) ?? '', /aws-s3[\s\S]*s3/);
    assert.match(
      (await page.locator('#storage-approvals').textContent()) ?? '',
      new RegExp(`${a1['approvalId']}[\\s\\S]*delete ${s1}[\\s\\S]*pending`),
    );
    assert.match((await page.locator('#storage-summary').textContent()) ?? '', /Snapshots 1/);
    assert.deepEqual(await runAxe(), []);

    const approveA1 = page.locator(
      `button[data-snapshot-approval-id="${String(a1['approvalId'])}"][data-snapshot-decision="approve"]`,
    );
    await approveA1.click();
    await page.waitForSelector('#storage-status[data-state="error"]');
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /E_SNAPSHOT_APPROVAL_FORBIDDEN/,
    );
    const stillActive = await call(ts.base, 'GET', '/snapshots');
    assert.equal((resultsOf(stillActive)['snapshots'] as unknown[]).length, 1);

    await page.fill('#storage-principal', 'reviewer@ops');
    await page.fill('#storage-approval-reason', 'approved for cleanup');
    await approveA1.click();
    await page.waitForFunction(
      (snapshotId: string) => {
        const scope = globalThis as unknown as {
          document: {
            querySelector(selector: string): { textContent: string | null; dataset?: { state?: string } } | null;
          };
        };
        const status = scope.document.querySelector('#storage-status');
        const snapshots = scope.document.querySelector('#storage-snapshots-body')?.textContent ?? '';
        const approvals = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
        return (
          status?.dataset?.state === 'ready' &&
          !snapshots.includes(snapshotId) &&
          approvals.includes('completed') &&
          approvals.includes('decided by reviewer@ops') &&
          approvals.includes('reason: approved for cleanup')
        );
      },
      s1,
    );
    const afterApprove = await call(
      ts.base,
      'GET',
      `/snapshots/approvals/${String(a1['approvalId'])}`,
    );
    const decided = resultsOf(afterApprove)['approval'] as Record<string, unknown>;
    assert.equal(decided['state'], 'completed');
    assert.equal(decided['decidedBy'], 'reviewer@ops');
    assert.equal(decided['reason'], 'approved for cleanup');
    const outcome = decided['result'] as Record<string, unknown>;
    assert.equal(outcome['physicalRecycle'], false);
    assert.equal(typeof outcome['applied'], 'number');
    assert.equal((resultsOf(await call(ts.base, 'GET', '/snapshots'))['snapshots'] as unknown[]).length, 0);

    const s2 = await createSnapshot(ts.base, 'default');
    const requestedReject = await call(ts.base, 'DELETE', `/snapshots/${s2}`);
    assert.equal(requestedReject.status, 202, JSON.stringify(requestedReject.json));
    const a2 = resultsOf(requestedReject)['approval'] as Record<string, unknown>;
    await page.click('#storage-refresh');
    await page.waitForFunction(
      (approvalId: string) => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        const approvals = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
        return approvals.includes(approvalId) && approvals.includes('pending');
      },
      String(a2['approvalId']),
    );
    await page.fill('#storage-approval-reason', 'not now');
    await page.locator(
      `button[data-snapshot-approval-id="${String(a2['approvalId'])}"][data-snapshot-decision="reject"]`,
    ).click();
    await page.waitForFunction(
      (approvalId: string) => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        const approvals = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
        return approvals.includes(approvalId) && approvals.includes('rejected');
      },
      String(a2['approvalId']),
    );
    const afterReject = await call(
      ts.base,
      'GET',
      `/snapshots/approvals/${String(a2['approvalId'])}`,
    );
    const rejected = resultsOf(afterReject)['approval'] as Record<string, unknown>;
    assert.equal(rejected['state'], 'rejected');
    assert.equal(rejected['reason'], 'not now');
    assert.equal((resultsOf(await call(ts.base, 'GET', '/snapshots'))['snapshots'] as unknown[]).length, 1);

    const createdTenant = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'other',
      displayName: 'other',
      quota: { concurrency: 8, rows: 100, bytes: 100_000 },
    });
    assert.equal(createdTenant.status, 201, JSON.stringify(createdTenant.json));
    await createTable(ts.base, 'other');
    const otherSnapshot = await createSnapshot(ts.base, 'other');
    await page.click('#storage-refresh');
    await page.waitForFunction(
      (snapshotId: string) => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        return (
          scope.document.querySelector('#storage-status')?.textContent?.includes('1 active snapshots') === true &&
          !(scope.document.querySelector('#storage-snapshots-body')?.textContent ?? '').includes(snapshotId)
        );
      },
      otherSnapshot,
    );
    await page.fill('#tenant', 'other');
    await page.click('#storage-refresh');
    await page.waitForFunction(
      (snapshotId: string) => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        return (
          scope.document.querySelector('#storage-snapshots-body')?.textContent?.includes(snapshotId) === true
        );
      },
      otherSnapshot,
    );
    await page.fill('#tenant', 'default');

    await page.setViewportSize({ width: 420, height: 900 });
    const mobileScrollWidth = await page.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { scrollWidth: number } };
        }
      ).document;
      return doc.documentElement.scrollWidth;
    });
    assert.ok(mobileScrollWidth <= 420, `storage panel overflows the 420px viewport: ${mobileScrollWidth}`);
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.deepEqual(await runAxe(), []);

    await page.route('**/snapshots', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'E_TEST_FAILURE', title: 'boom' }),
      });
    });
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="error"]');
    assert.match((await page.locator('#storage-error').textContent()) ?? '', /E_TEST_FAILURE/);
    await page.unroute('**/snapshots');
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="ready"]');
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});
