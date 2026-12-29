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

const require = createRequire(import.meta.url);

interface TestServer {
  base: string;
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

async function startServer(registry: ObjectStoreRegistry): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-storage-activity-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: {
      fsync: false,
      tiers: [{ tier: 'archive', location: 's3://novadb-archive/snapshots?region=us-east-1' }],
    },
  });
  const options: NovaServerOptions = {
    objectStoreRegistry: registry,
    snapshotSchedules: { autoTickMs: null },
  };
  const server: NovaServer = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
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

test('workbench storage activity streams live events, pauses, resumes and isolates tenants', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = new ObjectStoreRegistry([registration(inner)]);
  const ts = await startServer(registry);
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const created = await call(ts.base, 'POST', '/tables', {
      tableName: 'orders',
      key: { partitionKey: 'pk' },
    });
    assert.equal(created.status, 202, JSON.stringify(created.json));
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#storage-status[data-state="ready"]');
    await page.waitForSelector('#storage-live-status[data-state="ready"]');
    const runAxe = await attachAxe(page);

    assert.equal(
      await page.locator('#storage-activity').textContent(),
      'No storage activity.',
    );
    assert.equal(await page.locator('#storage-live').getAttribute('aria-pressed'), 'true');

    await page.fill('#storage-action-table', 'orders');
    await page.selectOption('#storage-action-name', 'capture');
    await page.click('#storage-action-submit');
    await page.waitForSelector('#storage-activity li[data-storage-event-id="storage-1"]');
    assert.match(
      (await page.locator('#storage-activity').textContent()) ?? '',
      /snapshot\.created \[s1\] \| Snapshot s1 captured for table orders at LSN \d+/,
    );

    const verified = await call(ts.base, 'POST', '/snapshots/s1/verify');
    assert.equal(verified.status, 200, JSON.stringify(verified.json));
    await page.waitForSelector('#storage-activity li[data-storage-event-id="storage-2"]');
    assert.match(
      (await page.locator('#storage-activity').textContent()) ?? '',
      /snapshot\.verified \[s1\] \| Snapshot s1 verified \(\d+ entries\)/,
    );

    await page.click('#storage-live');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-live-status')?.textContent ===
          'Activity stream: paused.' &&
        scope.document.querySelector('#storage-live')?.textContent === 'Live activity'
      );
    });
    const locked = await call(ts.base, 'POST', '/snapshots/s1/lock', { seconds: 300 });
    assert.equal(locked.status, 200, JSON.stringify(locked.json));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(
      await page.locator('#storage-activity li[data-storage-event-id="storage-3"]').count(),
      0,
    );

    await page.click('#storage-live');
    await page.waitForSelector('#storage-live-status[data-state="ready"]');
    await page.waitForSelector('#storage-activity li[data-storage-event-id="storage-3"]');
    assert.match(
      (await page.locator('#storage-activity').textContent()) ?? '',
      /snapshot\.locked \[s1\] \| Snapshot s1 lock (?:set|extended) until /,
    );
    assert.match(
      (await page.locator('#storage-snapshots-body').textContent()) ?? '',
      /s1[\s\S]*orders/,
    );

    await page.selectOption('#storage-activity-type', 'snapshot.locked');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity')?.textContent ===
        scope.document.querySelector('#storage-activity li[data-storage-event-id="storage-3"]')?.textContent
      );
    });
    const filteredVerify = await call(ts.base, 'POST', '/snapshots/s1/verify');
    assert.equal(filteredVerify.status, 200, JSON.stringify(filteredVerify.json));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(
      await page.locator('#storage-activity li[data-storage-event-id="storage-4"]').count(),
      0,
    );
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#storage-activity-export'),
    ]);
    assert.equal(
      download.suggestedFilename(),
      'storage-activity-default-snapshot.locked.ndjson',
    );
    const downloadPath = await download.path();
    assert.ok(downloadPath !== null);
    const exported = readFileSync(downloadPath, 'utf8').trim().split('\n');
    assert.equal(exported.length, 1);
    assert.match(exported[0]!, /"eventId":"storage-3","sequence":3,"type":"snapshot.locked"/);
    assert.equal(
      await page.locator('#storage-activity-history').textContent(),
      'Activity export: 1 event(s) downloaded.',
    );

    await page.selectOption('#storage-activity-type', 'approval.approved');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity')?.textContent ===
        'No storage activity for this type.'
      );
    });
    await page.selectOption('#storage-activity-type', '');
    await page.waitForSelector('#storage-activity li[data-storage-event-id="storage-4"]');
    assert.equal(
      await page.locator('#storage-activity li').count(),
      4,
    );

    await page.fill('#storage-activity-subject', 'missing-subject');
    await page.dispatchEvent('#storage-activity-subject', 'change');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity')?.textContent ===
        'No storage activity for this filter.'
      );
    });
    await page.fill('#storage-activity-subject', '');
    await page.dispatchEvent('#storage-activity-subject', 'change');
    await page.waitForSelector('#storage-activity li[data-storage-event-id="storage-4"]');
    assert.equal(await page.locator('#storage-activity li').count(), 4);

    await page.fill('#storage-activity-pattern', 's?');
    await page.dispatchEvent('#storage-activity-pattern', 'change');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity-history')?.textContent ===
        'Activity history: 4 event(s) for all types subject matching s?.'
      );
    });
    assert.equal(await page.locator('#storage-activity li').count(), 4);
    const [patternDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#storage-activity-export'),
    ]);
    assert.equal(
      patternDownload.suggestedFilename(),
      'storage-activity-default-pattern-s_.ndjson',
    );
    const patternPath = await patternDownload.path();
    assert.ok(patternPath !== null);
    assert.equal(readFileSync(patternPath, 'utf8').trim().split('\n').length, 4);
    assert.equal(
      await page.locator('#storage-activity-history').textContent(),
      'Activity export: 4 event(s) downloaded.',
    );
    await page.fill('#storage-activity-pattern', 'missing-*');
    await page.dispatchEvent('#storage-activity-pattern', 'change');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity')?.textContent ===
        'No storage activity for this filter.'
      );
    });
    await page.fill('#storage-activity-pattern', '');
    await page.dispatchEvent('#storage-activity-pattern', 'change');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity-history')?.textContent ===
        'Activity history: 4 event(s) for all types.'
      );
    });
    assert.equal(await page.locator('#storage-activity li').count(), 4);

    await page.fill('#storage-activity-topic', 's1');
    await page.dispatchEvent('#storage-activity-topic', 'change');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity-history')?.textContent ===
        'Activity history: 4 event(s) for all types subject topic s1.'
      );
    });
    assert.equal(await page.locator('#storage-activity li').count(), 4);
    const [topicDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#storage-activity-export'),
    ]);
    assert.equal(topicDownload.suggestedFilename(), 'storage-activity-default-topic-s1.ndjson');
    const topicPath = await topicDownload.path();
    assert.ok(topicPath !== null);
    assert.equal(readFileSync(topicPath, 'utf8').trim().split('\n').length, 4);
    await page.fill('#storage-activity-topic', 'missing.>');
    await page.dispatchEvent('#storage-activity-topic', 'change');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity')?.textContent ===
        'No storage activity for this filter.'
      );
    });
    await page.fill('#storage-activity-topic', '*');
    await page.dispatchEvent('#storage-activity-topic', 'change');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity-history')?.textContent ===
        'Activity history: 4 event(s) for all types subject topic *.'
      );
    });
    assert.equal(await page.locator('#storage-activity li').count(), 4);
    await page.fill('#storage-activity-topic', '');
    await page.dispatchEvent('#storage-activity-topic', 'change');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#storage-activity-history')?.textContent ===
        'Activity history: 4 event(s) for all types.'
      );
    });
    assert.equal(await page.locator('#storage-activity li').count(), 4);
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return /^Activity streams: \d+ opened, \d+ active, \d+ slow-consumer closes, \d+ dropped frames, \d+ dropped bytes\.$/.test(
        scope.document.querySelector('#storage-activity-metrics')?.textContent ?? '',
      );
    });

    const betaTenant = await call(ts.base, 'POST', '/tenants', {
      tenantId: 'beta',
      displayName: 'beta',
      quota: { concurrency: 8, rows: 100, bytes: 100_000 },
    });
    assert.equal(betaTenant.status, 201, JSON.stringify(betaTenant.json));
    await page.fill('#tenant', 'beta');
    await page.click('#storage-refresh');
    await page.waitForSelector('#storage-live-status[data-state="ready"]');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return scope.document.querySelector('#storage-activity')?.textContent === 'No storage activity.';
    });
    const betaTable = await call(
      ts.base,
      'POST',
      '/tables',
      { tableName: 'orders', key: { partitionKey: 'pk' } },
      { 'x-nova-tenant': 'beta' },
    );
    assert.equal(betaTable.status, 202, JSON.stringify(betaTable.json));
    const betaEvents = await call(
      ts.base,
      'POST',
      '/tables/orders/items',
      { items: [{ op: 'PUT', key: { partitionKey: 'b' }, value: { n: 1 } }] },
      { 'x-nova-tenant': 'beta' },
    );
    assert.equal(betaEvents.status, 200, JSON.stringify(betaEvents.json));
    const betaLsn = betaEvents.json?.['applied'];
    assert.equal(typeof betaLsn, 'number');
    const betaCapture = await call(
      ts.base,
      'POST',
      '/snapshots',
      { table: 'orders', lsn: betaLsn, chunks: 1 },
      { 'x-nova-tenant': 'beta' },
    );
    assert.equal(betaCapture.status, 200, JSON.stringify(betaCapture.json));
    await page.waitForSelector('#storage-activity li[data-storage-event-id="storage-1"]');
    assert.match(
      (await page.locator('#storage-activity').textContent()) ?? '',
      /snapshot\.created \[s2\] \| Snapshot s2 captured for table orders/,
    );

    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
  }
});
