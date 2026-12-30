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
import { createServer } from 'node:http';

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

test('workbench storage actions capture restore lock retain and request gated recycle', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({
    registry,
    approvals: { operations: ['recycle'], approvers: ['ops@team'] },
  });
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    await createTable(ts.base, 'default');
    const first = await call(ts.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'PUT', key: { partitionKey: 'a' }, value: { n: 1 } }],
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    const runAction = async (action: string): Promise<void> => {
      await page.selectOption('#storage-action-name', action);
      await page.click('#storage-action-submit');
    };
    const waitReady = async (message: string | RegExp): Promise<void> => {
      if (typeof message === 'string') {
        await page.waitForFunction(
          (expected: string) => {
            const scope = globalThis as unknown as {
              document: { querySelector(selector: string): { textContent: string | null } | null };
            };
            return scope.document.querySelector('#storage-status')?.textContent === expected;
          },
          message,
        );
        return;
      }
      await page.waitForFunction(
        (source: string) => {
          const scope = globalThis as unknown as {
            document: { querySelector(selector: string): { textContent: string | null } | null };
          };
          return new RegExp(source).test(
            scope.document.querySelector('#storage-status')?.textContent ?? '',
          );
        },
        message.source,
      );
    };

    await runAction('capture');
    await waitReady('Storage action failed.');
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /Table is required\./,
    );

    await page.fill('#storage-action-table', 'orders');
    await runAction('capture');
    await waitReady('Storage action capture completed.');
    assert.match(
      (await page.locator('#storage-snapshots-body').textContent()) ?? '',
      /s1[\s\S]*orders/,
    );

    await page.fill('#storage-action-lock-seconds', 'abc');
    await page.fill('#storage-action-snapshot', 's1');
    await runAction('lock');
    await waitReady('Storage action failed.');
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /Lock seconds must be an integer of at least 1\./,
    );
    await page.fill('#storage-action-lock-seconds', '3600');
    await runAction('lock');
    await waitReady('Storage action lock completed.');
    const locked = await call(ts.base, 'GET', '/snapshots');
    const lockedDescriptor = (resultsOf(locked)['snapshots'] as Record<string, unknown>[])[0];
    assert.equal(typeof lockedDescriptor?.['lockedUntil'], 'string');

    const second = await call(ts.base, 'POST', '/tables/orders/items', {
      items: [{ op: 'PUT', key: { partitionKey: 'b' }, value: { n: 2 } }],
    });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    const targetLsn = second.json?.['applied'];
    assert.equal(typeof targetLsn, 'number');
    await page.fill('#storage-action-target-lsn', String(targetLsn));
    await runAction('restore');
    await waitReady('Storage action restore completed.');
    const replayed = await call(ts.base, 'GET', '/tables/orders/items?limit=100');
    const replayedRows = resultsOf(replayed)['rows'] as Record<string, unknown>[];
    assert.deepEqual(
      replayedRows.map((row) => (row['key'] as Record<string, unknown>)['partitionKey']),
      ['a', 'b'],
    );

    await page.fill('#storage-action-target-lsn', '');
    await runAction('restore');
    await waitReady('Storage action restore completed.');
    const verbatim = await call(ts.base, 'GET', '/tables/orders/items?limit=100');
    const verbatimRows = resultsOf(verbatim)['rows'] as Record<string, unknown>[];
    assert.deepEqual(
      verbatimRows.map((row) => (row['key'] as Record<string, unknown>)['partitionKey']),
      ['a'],
    );

    await page.fill('#storage-action-interval-seconds', '1800');
    await page.fill('#storage-action-keep-last', '3');
    await page.fill('#storage-action-max-age-seconds', '86400');
    await page.fill('#storage-action-retry-max', '2');
    await page.fill('#storage-action-retry-base-seconds', '30');
    await page.fill('#storage-action-retry-max-delay-seconds', '60');
    await runAction('create-schedule');
    await waitReady('Storage action create-schedule completed.');
    assert.match(
      (await page.locator('#storage-schedules-body').textContent()) ?? '',
      /c1[\s\S]*orders[\s\S]*1800[\s\S]*3[\s\S]*86400[\s\S]*2 retries, 30-60 s/,
    );

    await runAction('tick-schedules');
    await waitReady('Storage action tick-schedules completed.');

    await page.fill('#storage-action-max-age-seconds', '');
    await runAction('apply-retention');
    await waitReady('Storage action apply-retention completed.');

    await runAction('recycle');
    await waitReady(/^Approval requested: a[0-9]+\.$/);
    const approvalText = (await page.locator('#storage-approvals').textContent()) ?? '';
    assert.match(approvalText, /recycle tenant snapshots[\s\S]*pending/);
    assert.match((await page.locator('#storage-summary').textContent()) ?? '', /1 pending/);

    await page.fill('#storage-principal', 'ops@team');
    const approve = page.locator('button[data-snapshot-decision="approve"]').first();
    await approve.click();
    await waitReady(
      'Storage observed: 1 active snapshots, 1 schedules, 1 approvals, 0 deliveries.',
    );
    const approvalsAfter = await call(ts.base, 'GET', '/snapshots/approvals');
    const decided = (resultsOf(approvalsAfter)['approvals'] as Record<string, unknown>[])[0];
    assert.equal(decided?.['state'], 'completed');
    assert.equal(decided?.['decidedBy'], 'ops@team');

    const requested = await call(ts.base, 'POST', '/snapshots/recycle');
    assert.equal(requested.status, 202, JSON.stringify(requested.json));
    await page.selectOption('#storage-approval-state', 'pending');
    await page.waitForFunction(
      () => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        const status = scope.document.querySelector('#storage-status')?.textContent ?? '';
        const approvals = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
        return status.includes('1 approvals') && approvals.includes('pending') && !approvals.includes('completed');
      },
    );
    await page.selectOption('#storage-approval-state', 'completed');
    await page.waitForFunction(
      () => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        const approvals = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
        return approvals.includes('completed') && !approvals.includes('pending');
      },
    );
    await page.selectOption('#storage-approval-state', 'rejected');
    await page.waitForFunction(
      () => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        return (scope.document.querySelector('#storage-approvals')?.textContent ?? '').includes(
          'No snapshot approvals.',
        );
      },
    );
    await page.selectOption('#storage-approval-state', 'all');
    await page.waitForFunction(
      () => {
        const scope = globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        };
        const status = scope.document.querySelector('#storage-status')?.textContent ?? '';
        return status.includes('2 approvals');
      },
    );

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

    await page.fill('#storage-action-table', '');
    await runAction('capture');
    await waitReady('Storage action failed.');
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /Table is required\./,
    );
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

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

test('workbench storage approvals show quorum progress and settle on the second approver', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({
    registry,
    approvals: {
      operations: ['delete'],
      approvers: ['ops@acme', 'lead@acme'],
      forbidSelfApproval: true,
      requiredApprovals: 2,
      ttlMs: null,
    },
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
    const requestedDelete = await call(ts.base, 'DELETE', `/snapshots/${s1}`);
    assert.equal(requestedDelete.status, 202, JSON.stringify(requestedDelete.json));
    const a1 = resultsOf(requestedDelete)['approval'] as Record<string, unknown>;
    assert.equal(a1['approvalId'], 'a1');

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    await page.waitForSelector('#storage-snapshots-body tr');
    const runAxe = await attachAxe(page);
    const approvalsText = (): Promise<string | null> =>
      page.locator('#storage-approvals').textContent();
    assert.match((await approvalsText()) ?? '', /a1[\s\S]*pending[\s\S]*approvals 0\/2/);
    assert.deepEqual(await runAxe(), []);

    const approveA1 = page.locator(
      'button[data-snapshot-approval-id="a1"][data-snapshot-decision="approve"]',
    );
    await page.fill('#storage-principal', 'ops@acme');
    await page.fill('#storage-approval-reason', 'first ok');
    await approveA1.click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Approval recorded: a1 (1 of 2 approvals).'
      );
    });
    assert.match((await approvalsText()) ?? '', /a1[\s\S]*pending[\s\S]*approvals 1\/2 \(ops@acme\)/);
    const afterFirst = await call(ts.base, 'GET', '/snapshots');
    assert.equal((resultsOf(afterFirst)['snapshots'] as unknown[]).length, 1);

    await approveA1.click();
    await page.waitForSelector('#storage-status[data-state="error"]');
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /E_SNAPSHOT_APPROVAL_STATE: snapshot approval a1 was already approved by ops@acme/,
    );
    assert.match((await approvalsText()) ?? '', /approvals 1\/2/);

    await page.fill('#storage-principal', 'lead@acme');
    await page.fill('#storage-approval-reason', 'second ok');
    await approveA1.click();
    await page.waitForFunction((snapshotId: string) => {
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
        approvals.includes('approvals 2/2 (ops@acme, lead@acme)') &&
        approvals.includes('decided by lead@acme')
      );
    }, s1);
    const settled = await call(ts.base, 'GET', '/snapshots/approvals/a1');
    const decided = resultsOf(settled)['approval'] as Record<string, unknown>;
    assert.equal(decided['state'], 'completed');
    assert.equal(decided['decidedBy'], 'lead@acme');
    assert.deepEqual(
      (decided['votes'] as Array<Record<string, unknown>>).map((vote) => vote['principal']),
      ['ops@acme', 'lead@acme'],
    );
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench storage approvals search filter paginate and sweep', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = Date.now();
  const clock = (): number => clockMs;
  const ts = await startServer({
    registry,
    approvals: {
      operations: ['delete', 'recycle'],
      ttlMs: 60_000,
      remindBeforeMs: 30_000,
      now: clock,
    },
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
    const snapshotId = await createSnapshot(ts.base, 'default');
    const deleted = await call(ts.base, 'DELETE', `/snapshots/${snapshotId}`);
    assert.equal(deleted.status, 202, JSON.stringify(deleted.json));
    for (let index = 0; index < 52; index += 1) {
      const recycled = await call(ts.base, 'POST', '/snapshots/recycle', {});
      assert.equal(recycled.status, 202, JSON.stringify(recycled.json));
    }

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    await page.waitForSelector('#storage-approvals li');
    const runAxe = await attachAxe(page);
    const approvalsText = async (): Promise<string> =>
      (await page.locator('#storage-approvals').textContent()) ?? '';
    const olderDisabled = (): Promise<boolean> => page.locator('#storage-approval-older').isDisabled();

    const firstPage = await approvalsText();
    assert.match(firstPage, /a53 \| recycle/);
    assert.match(firstPage, /a4 \| recycle/);
    assert.ok(!firstPage.includes('a3 | recycle'));
    assert.equal(await olderDisabled(), false);

    await page.fill('#storage-approval-search', snapshotId);
    await page.locator('#storage-approval-search').blur();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const list = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
      return list.includes('delete') && !list.includes('a53 |');
    });
    assert.match(await approvalsText(), /a1 \| delete/);
    assert.equal(await olderDisabled(), true);

    await page.fill('#storage-approval-search', '');
    await page.locator('#storage-approval-search').blur();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const list = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
      return list.includes('a53 |');
    });

    await page.selectOption('#storage-approval-operation', 'delete');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const list = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
      return list.includes('a1 | delete') && !list.includes('a53 |');
    });
    assert.equal(await olderDisabled(), true);

    await page.selectOption('#storage-approval-operation', 'all');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const list = scope.document.querySelector('#storage-approvals')?.textContent ?? '';
      return list.includes('a53 |');
    });
    await page.click('#storage-approval-older');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null; dataset?: { state?: string } } | null;
        };
      };
      const status = scope.document.querySelector('#storage-status');
      return status?.dataset?.state === 'ready' && status?.textContent === 'Loaded 3 older approvals (53 shown).';
    });
    const allText = await approvalsText();
    assert.match(allText, /a1 \| delete/);
    assert.match(allText, /a53 \| recycle/);
    assert.equal(await olderDisabled(), true);

    clockMs += 35_000;
    await page.click('#storage-approval-sweep');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Approval sweep completed: 0 expired, 53 reminded.'
      );
    });
    const reminded = await call(ts.base, 'GET', '/snapshots/approvals/a53');
    const remindedRecord = resultsOf(reminded)['approval'] as Record<string, unknown>;
    assert.equal(remindedRecord['remindedAt'], new Date(clockMs).toISOString());
    assert.equal(remindedRecord['state'], 'pending');

    clockMs += 60_000;
    await page.click('#storage-approval-sweep');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Approval sweep completed: 53 expired, 0 reminded.'
      );
    });
    assert.match(await approvalsText(), /a53 \| recycle tenant snapshots \| expired/);
    assert.equal(await olderDisabled(), false);

    await page.setViewportSize({ width: 420, height: 900 });
    const mobileScrollWidth = await page.evaluate(() => {
      const scope = globalThis as unknown as {
        document: { documentElement: { scrollWidth: number } };
      };
      return scope.document.documentElement.scrollWidth;
    });
    assert.ok(mobileScrollWidth <= 420, `storage panel overflows the 420px viewport: ${mobileScrollWidth}`);
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

interface BrowserWebhook {
  readonly url: string;
  readonly received: number[];
  setStatus(status: number): void;
  close(): Promise<void>;
}

async function startBrowserWebhook(status: number): Promise<BrowserWebhook> {
  const received: number[] = [];
  let current = status;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      received.push(current);
      res.writeHead(current).end(current === 200 ? 'ok' : 'failed');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${String(address.port)}/webhook`,
    received,
    setStatus(next: number): void {
      current = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test('workbench storage approval deliveries observe flush and replay dead letters', async () => {
  const hook = await startBrowserWebhook(500);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = Date.now();
  const clock = (): number => clockMs;
  const ts = await startServer({
    registry,
    approvals: {
      operations: ['recycle'],
      ttlMs: null,
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
      outbox: { maxAttempts: 2, retryBaseMs: 1_000, retryMaxDelayMs: 5_000 },
      now: clock,
    },
  });
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const first = await call(ts.base, 'POST', '/snapshots/recycle', {});
    assert.equal(first.status, 202, JSON.stringify(first.json));
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    await page.waitForSelector('#storage-outbox li');
    const runAxe = await attachAxe(page);
    const deliveriesText = async (): Promise<string> =>
      (await page.locator('#storage-outbox').textContent()) ?? '';
    const waitStatus = async (text: string): Promise<void> => {
      await page.waitForFunction((expected: string) => {
        const scope = globalThis as unknown as {
          document: {
            querySelector(selector: string): { textContent: string | null; dataset?: { state?: string } } | null;
          };
        };
        const status = scope.document.querySelector('#storage-status');
        return status?.dataset?.state === 'ready' && status?.textContent === expected;
      }, text);
    };

    assert.match(await deliveriesText(), /d1 \| requested \| a1 \| pending \| attempts 1 \| next /);
    assert.equal(
      await page.locator('#storage-outbox-scheduler').textContent(),
      'Auto flush: disabled.',
    );
    assert.equal(
      await page.locator('#storage-outbox-metrics').textContent(),
      'Metrics: 1 pending, 0 due, 0 in flight, 0 delivered, 0 dead, 0 expired | oldest pending 0 ms',
    );
    assert.equal(await page.locator('#storage-outbox-older').isDisabled(), true);
    assert.equal(await page.locator('button[data-outbox-delivery-id="d1"]').count(), 0);
    assert.deepEqual(await runAxe(), []);

    hook.setStatus(200);
    clockMs += 1_000;
    await page.click('#storage-outbox-flush');
    await waitStatus('Delivery flush completed: 1 delivered, 0 retried, 0 dead.');
    assert.equal(
      await page.locator('#storage-outbox-metrics').textContent(),
      'Metrics: 0 pending, 0 due, 0 in flight, 1 delivered, 0 dead, 0 expired | latency avg 1000 ms (min 1000, max 1000)',
    );
    assert.match(
      await deliveriesText(),
      /d1 \| requested \| a1 \| delivered \| attempts 2 \| delivered /,
    );
    assert.equal(await page.locator('button[data-outbox-delivery-id="d1"]').count(), 1);

    hook.setStatus(500);
    const second = await call(ts.base, 'POST', '/snapshots/recycle', {});
    assert.equal(second.status, 202, JSON.stringify(second.json));
    await page.click('#storage-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const list = scope.document.querySelector('#storage-outbox')?.textContent ?? '';
      return list.includes('d2 | requested | a2 | pending | attempts 1');
    });
    clockMs += 1_000;
    await page.click('#storage-outbox-flush');
    await waitStatus('Delivery flush completed: 0 delivered, 0 retried, 1 dead.');
    assert.match(await deliveriesText(), /d2 \| requested \| a2 \| dead \| attempts 2 /);

    await page.selectOption('#storage-outbox-state', 'dead');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const list = scope.document.querySelector('#storage-outbox')?.textContent ?? '';
      return list.includes('d2 |') && !list.includes('d1 |');
    });
    await page.selectOption('#storage-outbox-state', 'pending');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-outbox')?.textContent === 'No approval deliveries.'
      );
    });
    await page.selectOption('#storage-outbox-state', 'all');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const list = scope.document.querySelector('#storage-outbox')?.textContent ?? '';
      return list.includes('d1 |') && list.includes('d2 |');
    });

    hook.setStatus(200);
    await page.locator('button[data-outbox-delivery-id="d2"]').click();
    await waitStatus('Delivery replayed: d2 is delivered.');
    assert.match(await deliveriesText(), /d2 \| requested \| a2 \| delivered \| attempts 1 \| delivered /);

    await page.route('**/snapshots/approvals/outbox/flush', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'E_TEST_FAILURE', detail: 'flush failed' }),
      });
    });
    await page.click('#storage-outbox-flush');
    await page.waitForSelector('#storage-status[data-state="error"]');
    assert.match(
      (await page.locator('#storage-status').textContent()) ?? '',
      /Storage outbox flush failed\./,
    );
    assert.match((await page.locator('#storage-error').textContent()) ?? '', /E_TEST_FAILURE/);
    await page.unroute('**/snapshots/approvals/outbox/flush');
    await page.route('**/snapshots/approvals/outbox/*/replay', async (route) => {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'E_SNAPSHOT_APPROVAL_OUTBOX_STATE', detail: 'not replayable' }),
      });
    });
    await page.locator('button[data-outbox-delivery-id="d2"]').click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Storage delivery replay failed.'
      );
    });
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /E_SNAPSHOT_APPROVAL_OUTBOX_STATE/,
    );
    await page.unroute('**/snapshots/approvals/outbox/*/replay');
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="ready"]');

    await page.setViewportSize({ width: 420, height: 900 });
    const mobileScrollWidth = await page.evaluate(() => {
      const scope = globalThis as unknown as {
        document: { documentElement: { scrollWidth: number } };
      };
      return scope.document.documentElement.scrollWidth;
    });
    assert.ok(mobileScrollWidth <= 420, `storage panel overflows the 420px viewport: ${mobileScrollWidth}`);
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await hook.close();
    await ts.close();
  }
});


test('workbench storage approval deliveries display automatic flush scheduler status', async () => {
  const hook = await startBrowserWebhook(500);
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  let clockMs = Date.now();
  const clock = (): number => clockMs;
  const ts = await startServer({
    registry,
    approvals: {
      operations: ['recycle'],
      ttlMs: null,
      notify: { url: hook.url, timeoutMs: 2_000, maxAttempts: 1 },
      outbox: {
        maxAttempts: 3,
        retryBaseMs: 100,
        retryMaxDelayMs: 500,
        autoFlushMs: 50,
        retryJitterPercent: 0,
      },
      now: clock,
    },
  });
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const first = await call(ts.base, 'POST', '/snapshots/recycle', {});
    assert.equal(first.status, 202, JSON.stringify(first.json));
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    await page.waitForSelector('#storage-outbox li');
    assert.match(
      (await page.locator('#storage-outbox-scheduler').textContent()) ?? '',
      /^Auto flush: every 50 ms \| runs \d+/,
    );
    assert.equal(
      await page.locator('#storage-outbox-breakers').textContent(),
      'Breakers: default: closed (1 consecutive failures)',
    );
    assert.equal(
      await page.locator('#storage-outbox-concurrency').textContent(),
      'Concurrency: default 0/4',
    );
    assert.equal(
      await page.locator('#storage-approval-callback').textContent(),
      'Callback verification: disabled.',
    );
    assert.equal(
      await page.locator('#storage-outbox-policy').textContent(),
      'Policy: delivery ttl disabled | priorities all normal.',
    );
    assert.match(
      (await page.locator('#storage-outbox').textContent()) ?? '',
      /d1 \| requested \| a1 \| pending \| attempts 1/,
    );
    const runAxe = await attachAxe(page);

    hook.setStatus(200);
    clockMs += 1_000;
    const deadline = Date.now() + 5_000;
    let delivered = false;
    while (Date.now() < deadline) {
      const listed = await call(ts.base, 'GET', '/snapshots/approvals/outbox');
      const results = (listed.json?.['results'] ?? {}) as { deliveries?: { state?: string }[] };
      if (results.deliveries?.[0]?.state === 'delivered') {
        delivered = true;
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(delivered, true, 'auto flush did not deliver the pending outbox entry');
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="ready"]');
    assert.match(
      (await page.locator('#storage-outbox').textContent()) ?? '',
      /d1 \| requested \| a1 \| delivered \| attempts 2 \| delivered/,
    );
    const schedulerText = (await page.locator('#storage-outbox-scheduler').textContent()) ?? '';
    assert.match(
      schedulerText,
      /^Auto flush: every 50 ms \| runs [1-9]\d* \| last \d{4}-.+ \| \d+ delivered, \d+ retried, \d+ dead$/,
    );

    await page.route('**/snapshots/approvals/outbox/scheduler', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'OK',
          results: {
            autoFlushMs: 50,
            runs: 3,
            lastRunAt: '2026-12-29T00:00:00.000Z',
            lastResult: { attempted: 1, delivered: 1, retried: 0, dead: 0 },
            lastError: 'persist failed',
            breakers: [
              { endpointId: 'audit', consecutiveFailures: 0, openUntil: null, blocked: false },
              { endpointId: 'ops', consecutiveFailures: 2, openUntil: null, blocked: false },
              {
                endpointId: 'legacy',
                consecutiveFailures: 4,
                openUntil: '2026-12-29T00:00:05.000Z',
                blocked: true,
              },
            ],
            concurrency: [
              { endpointId: 'audit', maxConcurrent: 2, inFlight: 0 },
              { endpointId: 'ops', maxConcurrent: 4, inFlight: 2 },
            ],
          },
        }),
      });
    });
    await page.route('**/snapshots/approvals/outbox/metrics', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'OK',
          results: {
            total: 5,
            pending: 2,
            delivered: 2,
            dead: 1,
            expired: 1,
            due: 1,
            inFlight: 1,
            latency: { minMs: 120, maxMs: 480, averageMs: 300 },
            oldestPendingAgeMs: 900,
          },
        }),
      });
    });
    await page.route('**/snapshots/approvals/callback', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'OK',
          results: {
            enabled: true,
            maxSkewMs: 5000,
            keyId: 'k2',
            previousKeyIds: ['k1'],
            nonceTtlMs: 60000,
          },
        }),
      });
    });
    await page.route('**/snapshots/approvals/outbox/policy', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'OK',
          results: {
            enabled: true,
            deliveryTtlMs: 60000,
            eventPriorities: {
              requested: 'normal',
              voted: 'normal',
              completed: 'high',
              failed: 'normal',
              rejected: 'normal',
              reminder: 'low',
              expired: 'normal',
            },
          },
        }),
      });
    });
    await page.route('**/snapshots/approvals/outbox?*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'OK',
          results: {
            deliveries: [
              {
                deliveryId: 'd7',
                tenant: 'default',
                approvalId: 'a7',
                endpointId: 'default',
                event: 'completed',
                digest: 'a'.repeat(64),
                body: '{}',
                state: 'expired',
                attempts: 1,
                createdAt: '2026-12-29T00:00:00.000Z',
                nextAttemptAt: null,
                lastAttemptAt: '2026-12-29T00:00:01.000Z',
                lastStatus: 500,
                lastError: 'HTTP 500',
                deliveredAt: null,
                priority: 'high',
                expiresAt: '2026-12-29T00:01:00.000Z',
                expiredAt: '2026-12-29T00:01:00.000Z',
              },
            ],
            nextBefore: null,
          },
        }),
      });
    });
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="ready"]');
    assert.match(
      (await page.locator('#storage-outbox-scheduler').textContent()) ?? '',
      /runs 3 \| last 2026-12-29T00:00:00\.000Z \| 1 delivered, 0 retried, 0 dead \| error persist failed$/,
    );
    assert.equal(
      await page.locator('#storage-outbox-breakers').textContent(),
      'Breakers: audit: healthy | ops: closed (2 consecutive failures) | legacy: open until 2026-12-29T00:00:05.000Z (4 consecutive failures)',
    );
    assert.equal(
      await page.locator('#storage-outbox-concurrency').textContent(),
      'Concurrency: audit 0/2 | ops 2/4',
    );
    assert.equal(
      await page.locator('#storage-outbox-metrics').textContent(),
      'Metrics: 2 pending, 1 due, 1 in flight, 2 delivered, 1 dead, 1 expired | latency avg 300 ms (min 120, max 480) | oldest pending 900 ms',
    );
    assert.equal(
      await page.locator('#storage-approval-callback').textContent(),
      'Callback verification: enabled (max skew 5000 ms | key k2 | previous keys k1 | nonce ttl 60000 ms).',
    );
    assert.equal(
      await page.locator('#storage-outbox-policy').textContent(),
      'Policy: delivery ttl 60000 ms | priorities completed=high, reminder=low.',
    );
    assert.match(
      (await page.locator('#storage-outbox').textContent()) ?? '',
      /d7 \| completed \| a7 \| expired \| attempts 1 \| status 500 \| error HTTP 500 \| priority high \| expires 2026-12-29T00:01:00\.000Z \| expired 2026-12-29T00:01:00\.000Z/,
    );

    await page.route('**/snapshots/approvals/outbox/metrics', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'OK', results: null }),
      });
    });
    await page.route('**/snapshots/approvals/callback', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'OK', results: null }),
      });
    });
    await page.route('**/snapshots/approvals/outbox/policy', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'OK', results: null }),
      });
    });
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="ready"]');
    assert.equal(
      await page.locator('#storage-outbox-metrics').textContent(),
      'Metrics: unavailable.',
    );
    assert.equal(
      await page.locator('#storage-approval-callback').textContent(),
      'Callback verification: unavailable.',
    );
    assert.equal(
      await page.locator('#storage-outbox-policy').textContent(),
      'Policy: unavailable.',
    );
    await page.unroute('**/snapshots/approvals/outbox/metrics');
    await page.unroute('**/snapshots/approvals/outbox/policy');
    await page.unroute('**/snapshots/approvals/outbox?*');

    await page.route('**/snapshots/approvals/outbox/scheduler', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'OK',
          results: {
            autoFlushMs: null,
            runs: 0,
            lastRunAt: null,
            lastResult: null,
            lastError: null,
          },
        }),
      });
    });
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="ready"]');
    assert.equal(
      await page.locator('#storage-outbox-concurrency').textContent(),
      'Concurrency: unavailable.',
    );
    assert.equal(
      await page.locator('#storage-outbox-breakers').textContent(),
      'Breakers: unavailable.',
    );
    await page.unroute('**/snapshots/approvals/outbox/scheduler');

    await page.route('**/snapshots/approvals/outbox/scheduler', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'E_TEST_FAILURE', detail: 'scheduler down' }),
      });
    });
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="error"]');
    assert.match(
      (await page.locator('#storage-status').textContent()) ?? '',
      /Storage observation failed\./,
    );
    await page.unroute('**/snapshots/approvals/outbox/scheduler');
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-status[data-state="ready"]');

    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await hook.close();
    await ts.close();
  }
});

test('workbench storage schedule jobs show the retry timeline and retry failed jobs', async () => {
  const inner = new InMemoryStorageBackend();
  let failUpload = true;
  const backend: IStorageBackend = {
    name: 'hook',
    upload: async (sourcePath, destKey) => {
      if (failUpload) throw new Error('simulated upload failure');
      await inner.upload(sourcePath, destKey);
    },
    download: (sourceKey, destPath) => inner.download(sourceKey, destPath),
    list: (prefix) => inner.list(prefix),
    delete: (key) => inner.delete(key),
    health: () => inner.health(),
    getUsageBytes: () => inner.getUsageBytes(),
  };
  const ts = await startServer({
    registry: new ObjectStoreRegistry([registration(backend)]),
  });
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    await createTable(ts.base, 'default');
    const schedule = await call(ts.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 1,
      retention: { keepLast: 1 },
      retryPolicy: { maxRetries: 1, baseDelaySeconds: 1, maxDelaySeconds: 1 , jitterPercent: 0, nonRetryableErrorCodes: [] },
      concurrencyPolicy: 'forbid',
      startingDeadlineSeconds: 45,
      activeDeadlineSeconds: 30,
    });
    assert.equal(schedule.status, 200, JSON.stringify(schedule.json));
    assert.equal(resultsOf(schedule)['startingDeadlineSeconds'], 45);
    assert.equal(resultsOf(schedule)['activeDeadlineSeconds'], 30);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const tick = await call(ts.base, 'POST', '/snapshots/schedules/tick', {});
    assert.equal(tick.status, 200, JSON.stringify(tick.json));
    const runs = resultsOf(tick)['runs'] as Record<string, unknown>[];
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!['jobId'], 'j1');
    assert.equal(runs[0]!['status'], 'failed');

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    await page.waitForSelector('#storage-schedule-jobs li');
    const runAxe = await attachAxe(page);

    assert.equal(
      await page.locator('#storage-schedule-jobs-status').textContent(),
      'Schedule jobs: 1 shown, 1 failed.',
    );
    assert.equal(
      await page.locator('#storage-schedule-runs-status').textContent(),
      'Schedule runs: 1 total | 0 captured | 0 running | 1 failed | 0 replaced | 0 lease lost | 0 cancelled | 0 abandoned | 1 unsuccessful.',
    );
    const failedTimeline = (await page.locator('#storage-schedule-jobs').textContent()) ?? '';
    assert.match(
      failedTimeline,
      /j1 \| c1 \| schedule attempt 1 \| failed \| error E_SNAPSHOT_WRITE_FAILED: snapshot chunk 0 upload failed: simulated upload failure \| finished [^|]+ \| next retry /,
    );
    assert.equal(await page.locator('button[data-schedule-job-id="j1"]').count(), 1);
    assert.equal(await page.locator('button[data-schedule-cancel-id="j1"]').count(), 1);
    assert.equal(
      await page
        .locator('button[data-schedule-toggle-id="c1"][data-schedule-toggle-action="pause"]')
        .count(),
      1,
    );
    assert.match(
      (await page.locator('#storage-schedules thead').textContent()) ?? '',
      /Concurrency/,
    );
    assert.match(
      (await page.locator('#storage-schedules thead').textContent()) ?? '',
      /Deadline/,
    );
    assert.match(
      (await page.locator('#storage-schedules thead').textContent()) ?? '',
      /Timeout/,
    );
    assert.match(
      (await page.locator('#storage-schedules thead').textContent()) ?? '',
      /Misfire/,
    );
    assert.match(
      (await page.locator('#storage-schedules thead').textContent()) ?? '',
      /Missed/,
    );
    assert.match(
      (await page.locator('#storage-schedules-body tr').first().textContent()) ?? '',
      /skip/,
    );
    assert.equal(
      await page.locator('#storage-activity-type option[value="schedule.run_missed"]').count(),
      1,
    );
    assert.equal(
      await page.locator('#storage-activity-type option[value="schedule.run_timed_out"]').count(),
      1,
    );
    assert.equal(
      await page.locator('#storage-activity-type option[value="schedule.run_cancelled"]').count(),
      1,
    );
    assert.equal(
      await page.locator('#storage-activity-type option[value="schedule.run_abandoned"]').count(),
      1,
    );
    assert.equal(
      await page.locator('#storage-activity-type option[value="schedule.run_requeued"]').count(),
      1,
    );
    assert.equal(
      await page.locator('#storage-activity-type option[value="schedule.runs_compacted"]').count(),
      1,
    );
    assert.equal(
      await page.locator('#storage-activity-type option[value="schedule.updated"]').count(),
      1,
    );
    assert.match((await page.locator('#storage-schedules-body tr').first().textContent()) ?? '', /active/);
    assert.match(
      (await page.locator('#storage-schedules-body tr').first().textContent()) ?? '',
      /forbid/,
    );
    assert.match(
      (await page.locator('#storage-schedules-body tr').first().textContent()) ?? '',
      /45 s/,
    );
    assert.match(
      (await page.locator('#storage-schedules-body tr').first().textContent()) ?? '',
      /30 s/,
    );
    assert.match(
      (await page.locator('#storage-schedules-body tr').first().textContent()) ?? '',
      /20 ok \/ 20 failed/,
    );
    assert.deepEqual(await runAxe(), []);

    await page
      .locator('button[data-schedule-toggle-id="c1"][data-schedule-toggle-action="pause"]')
      .click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Schedule paused: c1.'
      );
    });
    assert.match((await page.locator('#storage-schedules-body tr').first().textContent()) ?? '', /paused/);
    assert.equal(
      await page
        .locator('button[data-schedule-toggle-id="c1"][data-schedule-toggle-action="resume"]')
        .count(),
      1,
    );
    assert.deepEqual(await runAxe(), []);

    await page
      .locator('button[data-schedule-toggle-id="c1"][data-schedule-toggle-action="resume"]')
      .click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Schedule resumed: c1.'
      );
    });
    assert.match((await page.locator('#storage-schedules-body tr').first().textContent()) ?? '', /active/);
    assert.equal(
      await page
        .locator('button[data-schedule-toggle-id="c1"][data-schedule-toggle-action="pause"]')
        .count(),
      1,
    );
    assert.deepEqual(await runAxe(), []);

    await page.locator('button[data-schedule-cancel-id="j1"]').click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Schedule retry cancelled: j1.'
      );
    });
    const cancelledTimeline = (await page.locator('#storage-schedule-jobs').textContent()) ?? '';
    assert.match(cancelledTimeline, /j1 \| c1 \| schedule attempt 1 \| failed \| error [^|]+\| finished [^|]+\| retry cancelled /);
    assert.equal(await page.locator('button[data-schedule-cancel-id="j1"]').count(), 0);
    assert.equal(await page.locator('button[data-schedule-job-id="j1"]').count(), 1);
    assert.deepEqual(await runAxe(), []);

    failUpload = false;
    await page.locator('button[data-schedule-job-id="j1"]').click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Schedule job retried: j2 attempt 2 (captured).'
      );
    });
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-schedule-jobs')?.textContent ?? ''
      ).includes('j2 | c1 | retry attempt 2 retryOf j1 | captured | snapshot');
    });
    const retriedTimeline = (await page.locator('#storage-schedule-jobs').textContent()) ?? '';
    assert.match(retriedTimeline, /j2 \| c1 \| retry attempt 2 retryOf j1 \| captured \| snapshot s\d+/);
    assert.match(retriedTimeline, /j1 \| c1 \| schedule attempt 1 \| failed/);
    assert.equal(
      await page.locator('#storage-schedule-jobs-status').textContent(),
      'Schedule jobs: 2 shown, 1 failed.',
    );
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-schedule-runs-status')?.textContent ===
        'Schedule runs: 2 total | 1 captured | 0 running | 1 failed | 0 replaced | 0 lease lost | 0 cancelled | 0 abandoned | 1 unsuccessful.'
      );
    });
    assert.deepEqual(await runAxe(), []);

    await page.locator('button[data-schedule-job-id="j1"]').click();
    await page.waitForSelector('#storage-status[data-state="error"]');
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE/,
    );
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench storage schedules edit jitter and non-retryable policies and mark suppressed jobs', async () => {
  const inner = new InMemoryStorageBackend();
  let failUpload = true;
  const backend: IStorageBackend = {
    name: 'hook',
    upload: async (sourcePath, destKey) => {
      if (failUpload) throw new Error('simulated upload failure');
      await inner.upload(sourcePath, destKey);
    },
    download: (sourceKey, destPath) => inner.download(sourceKey, destPath),
    list: (prefix) => inner.list(prefix),
    delete: (key) => inner.delete(key),
    health: () => inner.health(),
    getUsageBytes: () => inner.getUsageBytes(),
  };
  const ts = await startServer({
    registry: new ObjectStoreRegistry([registration(backend)]),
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

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    await page.fill('#storage-action-table', 'orders');
    await page.fill('#storage-action-interval-seconds', '3600');
    await page.fill('#storage-action-keep-last', '2');
    await page.fill('#storage-action-retry-max', '2');
    await page.fill('#storage-action-retry-base-seconds', '10');
    await page.fill('#storage-action-retry-max-delay-seconds', '30');
    await page.fill('#storage-action-retry-jitter', '51');
    await page.selectOption('#storage-action-name', 'create-schedule');
    await page.click('#storage-action-submit');
    await page.waitForSelector('#storage-status[data-state="error"]');
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /Retry jitter percent must not exceed 50\./,
    );

    await page.fill('#storage-action-retry-jitter', '25');
    await page.fill('#storage-action-non-retryable', ' E_CUSTOM_ONE , E_CUSTOM_TWO ');
    await page.click('#storage-action-submit');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Storage action create-schedule completed.'
      );
    });
    assert.match(
      (await page.locator('#storage-schedules-body').textContent()) ?? '',
      /c1[\s\S]*2 retries, 10-30 s, jitter 25%, non-retryable E_CUSTOM_ONE,E_CUSTOM_TWO/,
    );
    const schedules = resultsOf(await call(ts.base, 'GET', '/snapshots/schedules'))[
      'schedules'
    ] as Record<string, unknown>[];
    assert.deepEqual(schedules[0]!['retryPolicy'], {
      maxRetries: 2,
      baseDelaySeconds: 10,
      maxDelaySeconds: 30,
      jitterPercent: 25,
      nonRetryableErrorCodes: ['E_CUSTOM_ONE', 'E_CUSTOM_TWO'],
    });

    const created = await call(ts.base, 'POST', '/snapshots/schedules', {
      table: 'orders',
      intervalSeconds: 3600,
      retention: { keepLast: 1 },
      retryPolicy: {
        maxRetries: 1,
        baseDelaySeconds: 5,
        maxDelaySeconds: 10,
        jitterPercent: 10,
        nonRetryableErrorCodes: ['E_SNAPSHOT_WRITE_FAILED'],
      },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(resultsOf(created)['scheduleId'], 'c2');
    const failed = await call(ts.base, 'POST', '/snapshots/schedules/c2/run', {});
    assert.equal(failed.status, 200, JSON.stringify(failed.json));
    assert.equal(resultsOf(failed)['jobId'], 'j1');
    assert.equal(resultsOf(failed)['status'], 'failed');
    assert.equal(resultsOf(failed)['retrySuppressed'], true);
    assert.equal(resultsOf(failed)['nextRetryAt'], null);

    await page.click('#storage-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      const schedulesText = scope.document.querySelector('#storage-schedules-body')?.textContent ?? '';
      const jobsText = scope.document.querySelector('#storage-schedule-jobs')?.textContent ?? '';
      return schedulesText.includes('c2') && jobsText.includes('non-retryable');
    });
    assert.match(
      (await page.locator('#storage-schedules-body').textContent()) ?? '',
      /c2[\s\S]*1 retries, 5-10 s, jitter 10%, non-retryable E_SNAPSHOT_WRITE_FAILED/,
    );
    const suppressedTimeline = (await page.locator('#storage-schedule-jobs').textContent()) ?? '';
    assert.match(
      suppressedTimeline,
      /j1 \| c2 \| manual attempt 1 \| failed \| error E_SNAPSHOT_WRITE_FAILED[^|]*\| finished [^|]*\| non-retryable/,
    );
    assert.equal(await page.locator('button[data-schedule-cancel-id="j1"]').count(), 0);
    assert.equal(await page.locator('button[data-schedule-job-id="j1"]').count(), 1);
    assert.equal(
      await page.locator('#storage-schedule-jobs-status').textContent(),
      'Schedule jobs: 1 shown, 1 failed.',
    );
    assert.deepEqual(await runAxe(), []);

    failUpload = false;
    await page.locator('button[data-schedule-job-id="j1"]').click();
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-status')?.textContent ===
        'Schedule job retried: j2 attempt 2 (captured).'
      );
    });
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-schedule-jobs')?.textContent ?? ''
      ).includes('j2 | c2 | retry attempt 2 retryOf j1 | captured | snapshot');
    });
    const retriedTimeline = (await page.locator('#storage-schedule-jobs').textContent()) ?? '';
    assert.match(
      retriedTimeline,
      /j2 \| c2 \| retry attempt 2 retryOf j1 \| captured \| snapshot s\d+/,
    );
    assert.match(retriedTimeline, /j1 \| c2 \| manual attempt 1 \| failed[^\n]*\| non-retryable/);
    assert.equal(await page.locator('button[data-schedule-job-id="j2"]').count(), 0);
    assert.equal(await page.locator('button[data-schedule-job-id="j1"]').count(), 1);
    assert.equal(
      await page.locator('#storage-schedule-jobs-status').textContent(),
      'Schedule jobs: 2 shown, 1 failed.',
    );
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench storage schedules configure catchup backfill and missed-run auto-pause', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer({ registry });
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
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    const runAxe = await attachAxe(page);
    const runAction = async (action: string): Promise<void> => {
      await page.selectOption('#storage-action-name', action);
      await page.click('#storage-action-submit');
    };
    const waitStatus = async (expected: string | RegExp): Promise<void> => {
      if (typeof expected === 'string') {
        await page.waitForFunction(
          (text: string) => {
            const scope = globalThis as unknown as {
              document: { querySelector(selector: string): { textContent: string | null } | null };
            };
            return scope.document.querySelector('#storage-status')?.textContent === text;
          },
          expected,
        );
        return;
      }
      await page.waitForFunction(
        (source: string) => {
          const scope = globalThis as unknown as {
            document: { querySelector(selector: string): { textContent: string | null } | null };
          };
          return new RegExp(source).test(
            scope.document.querySelector('#storage-status')?.textContent ?? '',
          );
        },
        expected.source,
      );
    };

    assert.match(
      (await page.locator('#storage-schedules thead').textContent()) ?? '',
      /Threshold/,
    );
    await page.fill('#storage-action-table', 'orders');
    await page.fill('#storage-action-interval-seconds', '1');
    await page.fill('#storage-action-keep-last', '1');
    await page.fill('#storage-action-starting-deadline', '1');
    await page.selectOption('#storage-action-misfire', 'catchup');
    await page.fill('#storage-action-missed-threshold', 'abc');
    await runAction('create-schedule');
    await waitStatus('Storage action failed.');
    assert.match(
      (await page.locator('#storage-error').textContent()) ?? '',
      /Missed run threshold must be an integer of at least 1\./,
    );

    await page.fill('#storage-action-missed-threshold', '');
    await runAction('create-schedule');
    await waitStatus('Storage action create-schedule completed.');
    const catchupRow = (await page.locator('#storage-schedules-body tr').first().textContent()) ?? '';
    assert.match(catchupRow, /c1[\s\S]*catchup[\s\S]*-\s*[\s\S]*active/);

    await new Promise((resolve) => setTimeout(resolve, 2300));
    await runAction('tick-schedules');
    await waitStatus('Storage action tick-schedules completed.');
    await page.waitForSelector('#storage-schedule-jobs li');
    const jobsText = (await page.locator('#storage-schedule-jobs').textContent()) ?? '';
    assert.match(jobsText, /catchup attempt 1 \| captured \| snapshot s\d+ \| finished [^|]+\| for /);
    assert.match(jobsText, /snapshot s\d+/);
    const afterCatchup = (await page.locator('#storage-schedules-body tr').first().textContent()) ?? '';
    assert.match(afterCatchup, /catchup[\s\S]*[\s\S]*active/);

    await page.fill('#storage-action-table', 'orders');
    await page.fill('#storage-action-interval-seconds', '1');
    await page.fill('#storage-action-keep-last', '1');
    await page.fill('#storage-action-starting-deadline', '1');
    await page.selectOption('#storage-action-misfire', 'skip');
    await page.fill('#storage-action-missed-threshold', '1');
    await runAction('create-schedule');
    await waitStatus('Storage action create-schedule completed.');
    await new Promise((resolve) => setTimeout(resolve, 2100));
    await runAction('tick-schedules');
    await waitStatus('Storage action tick-schedules completed.');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-schedules-body')?.textContent ?? ''
      ).includes('paused (missed-run-threshold)');
    });
    const c2Row = page.locator('#storage-schedules-body tr').nth(1);
    const c2Cells = await c2Row.locator('td').allTextContents();
    assert.equal(c2Cells[0], 'c2');
    assert.equal(c2Cells[9], 'skip');
    assert.ok(Number(c2Cells[10]) >= 1, `expected at least one missed run, got ${c2Cells[10]}`);
    assert.equal(c2Cells[11], '1');
    assert.equal(c2Cells[15], 'paused (missed-run-threshold)');
    assert.deepEqual(await runAxe(), []);

    await page
      .locator('button[data-schedule-toggle-id="c2"][data-schedule-toggle-action="resume"]')
      .click();
    await waitStatus('Schedule resumed: c2.');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
          querySelectorAll(
            selector: string,
          ): ArrayLike<{ textContent: string | null }>;
        };
      };
      const rows = Array.from(
        scope.document.querySelectorAll('#storage-schedules-body tr'),
      ).map((row) => row.textContent ?? '');
      const c2 = rows.find((text) => text.startsWith('c2')) ?? '';
      return c2.includes('active') && !c2.includes('paused');
    });
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});
