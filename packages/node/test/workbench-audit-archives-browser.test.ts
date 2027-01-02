import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-archives-browser-'));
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

interface ExpectedArchive {
  readonly chain: string;
  readonly archiveFile: string;
  readonly present: boolean;
  readonly valid: boolean;
  readonly checked: number;
  readonly head: { seq: number; hash: string } | null;
  readonly anchor: { seq: number; hash: string } | null;
  readonly brokenAt: number | null;
  readonly reason: string | null;
}

function anchorText(anchor: ExpectedArchive['head']): string {
  return anchor === null ? '-' : `${anchor.seq} @ ${anchor.hash.slice(0, 12)}`;
}

function expectedRow(archive: ExpectedArchive): string[] {
  const state = !archive.valid ? 'Invalid' : archive.present ? 'Verified' : 'Absent';
  return [
    archive.chain,
    archive.archiveFile,
    state,
    String(archive.checked),
    anchorText(archive.head),
    anchorText(archive.anchor),
    archive.brokenAt === null ? '-' : String(archive.brokenAt),
    archive.reason ?? '-',
  ];
}

async function domRows(page: Page): Promise<string[][]> {
  const rows: string[][] = [];
  const count = await page.locator('#audit-archives-body tr').count();
  for (let index = 0; index < count; index += 1) {
    rows.push(await page.locator('#audit-archives-body tr').nth(index).locator('td').allTextContents());
  }
  return rows;
}

test('workbench audit archive panel verifies chains and surfaces tampering over refresh', async () => {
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
    ]) {
      const created = await call(running.base, 'POST', '/admin/gcp/connectors', registration);
      assert.equal(created.status, 200, created.text);
    }
    const initial = await call(running.base, 'GET', '/workbench/audit-archives');
    assert.equal(initial.status, 200, initial.text);
    const initialBody = JSON.parse(initial.text) as {
      results: { ok: boolean; verified: number; invalid: number; archives: ExpectedArchive[] };
    };
    assert.equal(initialBody.results.ok, true);
    assert.equal(initialBody.results.verified, 1);
    assert.equal(initialBody.results.invalid, 0);

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${running.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#audit-archive-status[data-state="ready"]');
    await page.waitForSelector('#audit-archives-body tr');

    assert.equal(await page.locator('.workbench-nav a[href="#audit-archives-section"]').count(), 1);
    assert.equal(await page.locator('#audit-archive-refresh-state').textContent(), 'Ready');
    assert.deepEqual(
      await page.locator('#audit-archives thead th').allTextContents(),
      ['Chain', 'Archive', 'State', 'Checked', 'Head', 'Anchor', 'Broken at', 'Reason'],
    );
    assert.deepEqual(await domRows(page), initialBody.results.archives.map(expectedRow));
    assert.equal(await page.locator('#audit-archives-body tr').count(), 5);
    assert.equal(
      await page.locator('#audit-archive-summary').textContent(),
      'Audit archives: all verified | verified 1 | invalid 0',
    );
    assert.equal(
      await page.locator('#audit-archive-status').textContent(),
      'Audit archives refreshed: 5 chains, 0 invalid.',
    );
    const gcpArchive = initialBody.results.archives.find(
      (archive) => archive.chain === 'gcp-connector-audit',
    );
    assert.ok(gcpArchive !== undefined);
    assert.equal(gcpArchive.checked, 2);
    const gcpRow = (await domRows(page)).find((row) => row[0] === 'gcp-connector-audit');
    assert.ok(gcpRow !== undefined);
    assert.equal(gcpRow[2], 'Verified');
    assert.match(gcpRow[4] ?? '', /^2 @ [0-9a-f]{12}$/);

    const archivePath = join(running.dir, gcpArchive.archiveFile);
    const lines = readFileSync(archivePath, 'utf8').trimEnd().split('\n');
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    const digest = first['hash'];
    assert.ok(typeof digest === 'string' && digest.length === 64);
    first['hash'] = `${digest.slice(0, 63)}${digest.endsWith('0') ? '1' : '0'}`;
    lines[0] = JSON.stringify(first);
    writeFileSync(archivePath, `${lines.join('\n')}\n`, 'utf8');

    await page.click('#audit-archive-refresh');
    await waitForText(page, '#audit-archive-status', 'Audit archives refreshed: 5 chains, 1 invalid.');
    assert.equal(
      await page.locator('#audit-archive-summary').textContent(),
      'Audit archives: verification failed | verified 1 | invalid 1',
    );
    const tamperedRows = await domRows(page);
    const tamperedGcp = tamperedRows.find((row) => row[0] === 'gcp-connector-audit');
    assert.ok(tamperedGcp !== undefined);
    assert.deepEqual(tamperedGcp, [
      'gcp-connector-audit',
      gcpArchive.archiveFile,
      'Invalid',
      '0',
      '-',
      anchorText(gcpArchive.anchor),
      '1',
      'digest mismatch',
    ]);
    assert.equal(tamperedRows.length, 5);
    assert.equal(tamperedRows.filter((row) => row[2] === 'Absent').length, 4);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);
  } finally {
    await browser.close();
    await running.close();
  }
});
