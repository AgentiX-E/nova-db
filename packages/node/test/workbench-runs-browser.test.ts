import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';

const require = createRequire(import.meta.url);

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
        axe: { run: () => Promise<{ violations: { id: string; help: string }[] }> };
      };
      const report = await scope.axe.run();
      return report.violations.map((violation) => `${violation.id}: ${violation.help}`);
    });
}

async function waitText(page: Page, selector: string, pattern: RegExp): Promise<void> {
  await page.waitForFunction(
    (args: { selector: string; source: string }) => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return new RegExp(args.source).test(
        scope.document.querySelector(args.selector)?.textContent ?? '',
      );
    },
    { selector, source: pattern.source },
  );
}

test('workbench runs and object ledger panels drive run progress and conditional writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-runs-browser-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    snapshotSchedules: { autoTickMs: null },
    runProgress: {},
    storageWriteLedger: {},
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
    await page.waitForSelector('#runs-status[data-state="ready"]');
    await page.waitForSelector('#ledger-status[data-state="ready"]');

    assert.match((await page.locator('#runs-body').textContent()) ?? '', /No tracked runs\./);
    assert.match(
      (await page.locator('#ledger-body').textContent()) ?? '',
      /No object writes tracked\./,
    );
    assert.match((await page.locator('#runs-metrics').textContent()) ?? '', /Run metrics: 0 events/);

    // Start a run, advance a step, replay its events and complete it.
    await page.fill('#runs-begin-id', 'build-1');
    await page.fill('#runs-begin-steps', 'extract, load');
    await page.click('#runs-begin-submit');
    await waitText(page, '#runs-status', /Run build-1 started\./);
    await waitText(page, '#runs-body', /build-1[\s\S]*running[\s\S]*0\/2 done/);

    await page.fill('#runs-step-id', 'build-1');
    await page.fill('#runs-step-name', 'extract');
    await page.selectOption('#runs-step-status', 'succeeded');
    await page.fill('#runs-step-detail', 'rows copied');
    await page.click('#runs-step-submit');
    await waitText(page, '#runs-status', /Step extract recorded as succeeded\./);
    await waitText(page, '#runs-body', /build-1[\s\S]*running[\s\S]*1\/2 done/);

    await page.fill('#runs-replay-id', 'build-1');
    await page.fill('#runs-replay-after', '0');
    await page.click('#runs-replay-submit');
    await waitText(page, '#runs-replay-status', /Run build-1: 2 event\(s\) after seq 0\./);
    const eventsText = (await page.locator('#runs-events').textContent()) ?? '';
    assert.match(eventsText, /1 \| run\.started \| - \| running \| -/);
    assert.match(eventsText, /2 \| step\.updated \| extract \| succeeded \| -/);

    await page.fill('#runs-complete-id', 'build-1');
    await page.selectOption('#runs-complete-status', 'succeeded');
    await page.fill('#runs-complete-detail', 'all done');
    await page.click('#runs-complete-submit');
    await waitText(page, '#runs-status', /Run build-1 completed\./);
    await waitText(page, '#runs-body', /build-1[\s\S]*succeeded[\s\S]*1\/2 done/);
    await waitText(page, '#runs-metrics', /Run metrics: 4 events/);

    await page.fill('#runs-replay-id', 'build-1');
    await page.fill('#runs-replay-after', '2');
    await page.click('#runs-replay-submit');
    await waitText(page, '#runs-replay-status', /Run build-1: 2 event\(s\) after seq 2\./);
    const tailEvents = (await page.locator('#runs-events').textContent()) ?? '';
    assert.match(tailEvents, /3 \| step\.updated \| load \| skipped \| -/);
    assert.match(tailEvents, /4 \| run\.completed \| - \| succeeded \| -/);

    // Follow the live stream so a new run appears without manual refresh.
    await page.click('#runs-follow');
    await waitText(page, '#runs-follow-status', /Live follow connected/);
    await page.fill('#runs-begin-id', 'live-1');
    await page.fill('#runs-begin-steps', 'scan, report');
    await page.click('#runs-begin-submit');
    await waitText(page, '#runs-follow-status', /Live follow connected; 5 event\(s\), last seq 5\./);
    await waitText(page, '#runs-body', /live-1[\s\S]*running/);
    await waitText(page, '#runs-events', /5 \| run\.started \| - \| running \| -/);

    await page.fill('#runs-step-id', 'live-1');
    await page.fill('#runs-step-name', 'scan');
    await page.selectOption('#runs-step-status', 'succeeded');
    await page.click('#runs-step-submit');
    await waitText(page, '#runs-follow-status', /Live follow connected; 6 event\(s\), last seq 6\./);
    await waitText(page, '#runs-events', /6 \| step\.updated \| scan \| succeeded \| -/);

    await page.fill('#runs-complete-id', 'live-1');
    await page.selectOption('#runs-complete-status', 'failed');
    await page.selectOption('#runs-complete-reason', 'backend-error');
    await page.click('#runs-complete-submit');
    await waitText(page, '#runs-follow-status', /Live follow connected; 8 event\(s\), last seq 8\./);
    await waitText(page, '#runs-events', /7 \| step\.updated \| report \| skipped \| -/);
    await waitText(page, '#runs-events', /8 \| run\.completed \| - \| failed \| backend-error/);
    await waitText(page, '#runs-body', /live-1[\s\S]*failed[\s\S]*backend-error/);
    await waitText(page, '#runs-metrics', /Run metrics: 8 events/);

    await page.click('#runs-follow');
    await waitText(page, '#runs-follow-status', /Live follow stopped\./);

    // Client-side validation surfaces without calling the server.
    await page.fill('#runs-begin-id', 'bad');
    await page.fill('#runs-begin-steps', '');
    await page.click('#runs-begin-submit');
    await waitText(page, '#runs-status', /Run action failed\./);
    assert.match(
      (await page.locator('#runs-error').textContent()) ?? '',
      /Run id and at least one step are required\./,
    );

    // Commit an object write, then prove create-only conflicts report the server error.
    const firstSha = 'a'.repeat(64);
    const secondSha = 'b'.repeat(64);
    await page.fill('#ledger-commit-target', 'b1');
    await page.fill('#ledger-commit-key', 'obj');
    await page.fill('#ledger-commit-sha', firstSha);
    await page.fill('#ledger-commit-size', '128');
    await page.click('#ledger-commit-submit');
    await waitText(page, '#ledger-status', /Committed 1 object\(s\); ledger holds 1\./);
    await waitText(page, '#ledger-body', /b1[\s\S]*obj[\s\S]*1[\s\S]*128/);
    assert.match(
      (await page.locator('#ledger-head').textContent()) ?? '',
      new RegExp(`Object b1/obj: generation 1, size 128, etag "${firstSha}"`),
    );

    await page.check('#ledger-commit-create');
    await page.click('#ledger-commit-submit');
    await waitText(page, '#ledger-status', /Ledger action failed\./);
    assert.match(
      (await page.locator('#runs-error').textContent()) ?? '',
      /E_PRECONDITION_FAILED: precondition failed for b1\/obj: object already exists/,
    );

    await page.uncheck('#ledger-commit-create');
    await page.fill('#ledger-commit-generation', '1');
    await page.fill('#ledger-commit-sha', secondSha);
    await page.fill('#ledger-commit-size', '256');
    await page.click('#ledger-commit-submit');
    await waitText(page, '#ledger-status', /Committed 1 object\(s\); ledger holds 1\./);
    await waitText(page, '#ledger-body', /b1[\s\S]*obj[\s\S]*2[\s\S]*256/);
    assert.match(
      (await page.locator('#ledger-head').textContent()) ?? '',
      new RegExp(`Object b1/obj: generation 2, size 256, etag "${secondSha}"`),
    );

    // Head lookup and a missing object report deterministic results.
    await page.fill('#ledger-head-target', 'b1');
    await page.fill('#ledger-head-key', 'obj');
    await page.click('#ledger-head-submit');
    await waitText(page, '#ledger-status', /Object lookup completed\./);
    assert.match((await page.locator('#ledger-head').textContent()) ?? '', /generation 2, size 256/);
    await page.fill('#ledger-head-key', 'missing');
    await page.click('#ledger-head-submit');
    await waitText(page, '#ledger-head', /Object b1\/missing is not tracked\./);

    // Reloading reads both documents back from disk.
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('#runs-status[data-state="ready"]');
    await page.waitForSelector('#ledger-status[data-state="ready"]');
    await waitText(page, '#runs-body', /build-1[\s\S]*succeeded/);
    await waitText(page, '#ledger-body', /b1[\s\S]*obj[\s\S]*2[\s\S]*256/);
    const runAxe = await attachAxe(page);

    await page.setViewportSize({ width: 420, height: 900 });
    const mobileScrollWidth = await page.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { scrollWidth: number } };
        }
      ).document;
      return doc.documentElement.scrollWidth;
    });
    assert.ok(
      mobileScrollWidth <= 420,
      `runs panel overflows the 420px viewport: ${mobileScrollWidth}`,
    );
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.deepEqual(await runAxe(), []);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
