import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium, type Page } from 'playwright-core';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer, type NovaServerOptions } from '../src/http/server.ts';
import type { ExtensionLifecycleGate } from '../src/http/extension-approvals.ts';
import type { ExtensionUpgradePorts } from '../src/http/extension-upgrades.ts';
import { EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT } from '../src/http/extension-observation.ts';
import { EXTENSION_UPGRADE_AUDIT_FILE } from '../src/http/upgrade-audit.ts';

const require = createRequire(import.meta.url);

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface Registry {
  readonly url: string;
  publish(packageName: string, version: string, files: Readonly<Record<string, string>>): void;
  close(): Promise<void>;
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function makeTarball(files: Readonly<Record<string, string>>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    chunks.push(tarHeader(`package/${name}`, data.length));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function extensionSource(version: string): string {
  return `const VERSION = ${JSON.stringify(version)};
export function beforeLoad(context, scope) {}
export function load(context, scope) { return { loaded: scope.version }; }
export function beforeStart(context, scope) {}
export function activate(context) { return { slot: 'ui', version: VERSION }; }
export function beforeStop(context, scope, activation) {}
export function deactivate(context, activation) {}
export function afterStop(context, scope) {}
export function beforeUnload(context, scope) {}
export function unload(context, scope) {}
export function afterUnload(context, scope) {}
`;
}

async function startRegistry(): Promise<Registry> {
  const packages = new Map<string, Map<string, { readonly tarball: Buffer; readonly integrity: string }>>();
  const tarballs = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/tarballs/')) {
      const key = decodeURIComponent(url.pathname.slice('/tarballs/'.length));
      const bytes = tarballs.get(key);
      if (bytes === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(bytes);
      return;
    }
    const name = decodeURIComponent(url.pathname.slice(1));
    const versions = packages.get(name);
    if (versions === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not_found"}');
      return;
    }
    const origin = `http://${req.headers.host ?? ''}`;
    const document = {
      name,
      versions: Object.fromEntries(
        [...versions.entries()].map(([version, info]) => [
          version,
          {
            name,
            version,
            dist: {
              tarball: `${origin}/tarballs/${encodeURIComponent(`${name}@${version}`)}`,
              integrity: info.integrity,
            },
          },
        ]),
      ),
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(document));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  return {
    url: `http://127.0.0.1:${address.port}`,
    publish(packageName: string, version: string, files: Readonly<Record<string, string>>): void {
      const manifest = JSON.stringify({ name: packageName, version, module: 'index.js', type: 'module' });
      const tarball = makeTarball({ 'package.json': manifest, ...files });
      const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
      let versions = packages.get(packageName);
      if (versions === undefined) {
        versions = new Map();
        packages.set(packageName, versions);
      }
      versions.set(version, { tarball, integrity });
      tarballs.set(`${packageName}@${version}`, tarball);
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

async function startServer(options: NovaServerOptions = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-ext-browser-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, options);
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

async function call(base: string, method: string, path: string, body?: unknown): Promise<Response> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return fetch(`${base}${path}`, init);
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

async function waitForCondition(
  condition: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function waitForAuditPage(page: Page, expected: string): Promise<void> {
  await page.waitForFunction(
    (text: string) => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return scope.document.querySelector('#extensions-audits-page')?.textContent === text;
    },
    expected,
  );
}

async function selectAuditSlot(page: Page, value: string, expected: string): Promise<void> {
  const response = page.waitForResponse((reply) =>
    reply.url().includes('/workbench/extensions/audits?'),
  );
  await page.selectOption('#extensions-audit-slot', value);
  await response;
  await waitForAuditPage(page, expected);
}

function headerOf(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

test('workbench extension panel renders observed slots and pending approvals accessibly', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('ai', '2.0.0', { 'index.js': extensionSource('2.0.0') });
  let decision: 'allow' | 'pending' = 'allow';
  let alarmFailures = 0;
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision }),
    remind: () => {},
    escalate: () => {},
    alarm: () => {
      if (alarmFailures > 0) {
        alarmFailures -= 1;
        throw new Error('alarm sink down');
      }
    },
  };
  const upgrades: ExtensionUpgradePorts = {
    configuredVersion: (slotId: string) => (slotId === 'ai' ? '1.0.0' : undefined),
    load: async () => {},
  };
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-ui',
      registries: [{ url: registry.url }],
      approvals: {
        gate,
        nearDueMs: 8_640_000,
        templates: {
          reviewer: { requiredApprovals: 1, ttlMs: 8_640_000 },
          director: { requiredApprovals: 1, ttlMs: 8_640_000 },
        },
        reminder: {
          intervalMs: 3_600_000,
          maxAttempts: 3,
          escalationChain: ['reviewer', 'director'],
        },
        alarms: { intervalMs: 3_600_000, backoffMs: 0 },
      },
    },
    extensionUpgrades: upgrades,
  });
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    // Keep the recorded lifecycle timestamps at least one millisecond apart so
    // the activity timeline has a non-empty time range to zoom into.
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const action of ['install', 'load', 'start']) {
      const response = await call(ts.base, 'POST', `/control/extensions/lifecycle/ai/${action}`, {
        version: '1.0.0',
      });
      assert.equal(response.status, 200, `${action}: ${await response.text()}`);
    }
    decision = 'pending';
    const pending = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/stop', {
      version: '1.0.0',
    });
    const pendingText = await pending.text();
    assert.equal(pending.status, 202, pendingText);
    const pendingBody = JSON.parse(pendingText) as {
      results: { approval: { id: string; state: string } };
    };
    const approvalId = pendingBody.results.approval.id;
    const reminded = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approvalId}/remind`,
    );
    assert.equal(reminded.status, 200, await reminded.text());
    const escalated = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approvalId}/escalate`,
    );
    assert.equal(escalated.status, 200, await escalated.text());
    const reEscalated = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approvalId}/escalate`,
    );
    assert.equal(reEscalated.status, 200, await reEscalated.text());
    alarmFailures = 1;
    const failedAlarm = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/approvals/alarms',
    );
    const failedAlarmText = await failedAlarm.text();
    assert.equal(failedAlarm.status, 200, failedAlarmText);
    assert.equal(
      ((JSON.parse(failedAlarmText) as { results: { delivered: number } }).results).delivered,
      0,
    );
    const upgradeResponse = await call(ts.base, 'POST', '/control/extensions/ai/upgrade', {
      version: '2.0.0',
    });
    const upgradeText = await upgradeResponse.text();
    assert.ok(upgradeResponse.status === 200 || upgradeResponse.status === 202, upgradeText);

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    const streamHeaders: Record<string, string>[] = [];
    let streamRequests = 0;
    await page.route('**/workbench/extensions/stream**', async (route) => {
      const request = route.request();
      streamHeaders.push({ ...request.headers() });
      streamRequests += 1;
      if (streamRequests === 1) {
        const url = new URL(request.url());
        url.searchParams.set('timeoutMs', '5000');
        await route.continue({ url: url.toString() });
        return;
      }
      await route.continue();
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#extensions-status[data-state="ready"]');
    await page.waitForSelector('#extensions-slots tbody tr');
    await page.waitForSelector('#extensions-approvals li .approval-label');
    assert.match(
      (await page.locator('#extensions-approvals li .approval-label').textContent()) ?? '',
      / \[alarm retry 1\] /,
    );
    const approvalDetail = await call(
      ts.base,
      'GET',
      `/control/extensions/lifecycle/approvals/${approvalId}`,
    );
    const approvalDetailText = await approvalDetail.text();
    assert.equal(approvalDetail.status, 200, approvalDetailText);
    const deadlineAt = (
      JSON.parse(approvalDetailText) as {
        results: { approval: { deadlineAt: number } };
      }
    ).results.approval.deadlineAt;
    const snoozed = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approvalId}/alarms/snooze`,
      { kind: 'near-due', deadlineAt, snoozeMs: 600, snoozedBy: 'ops' },
    );
    const snoozedText = await snoozed.text();
    assert.equal(snoozed.status, 200, snoozedText);
    const snoozedUntil = (
      JSON.parse(snoozedText) as {
        results: { approval: { nearDueAlarmSnooze: { snoozedUntil: number } } };
      }
    ).results.approval.nearDueAlarmSnooze.snoozedUntil;
    const blocked = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/approvals/alarms',
    );
    const blockedText = await blocked.text();
    assert.equal(blocked.status, 200, blockedText);
    assert.equal(
      ((JSON.parse(blockedText) as { results: { delivered: number } }).results).delivered,
      0,
    );
    await page.click('#extensions-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document
          .querySelector('#extensions-approvals li .approval-label')
          ?.textContent?.includes('[alarm snoozed]') ?? false
      );
    });
    assert.match(
      (await page.locator('#extensions-approvals li .approval-label').textContent()) ?? '',
      / \[alarm retry 1\] \[alarm snoozed\] /,
    );
    const waitMs = snoozedUntil - Date.now() + 30;
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const alarmed = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/approvals/alarms',
    );
    const alarmedText = await alarmed.text();
    assert.equal(alarmed.status, 200, alarmedText);
    assert.equal(
      ((JSON.parse(alarmedText) as { results: { delivered: number } }).results).delivered,
      1,
    );
    await page.click('#extensions-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        (scope.document
          .querySelector('#extensions-approvals li .approval-label')
          ?.textContent?.includes('[alarmed]') ?? false) &&
        !(scope.document
          .querySelector('#extensions-approvals li .approval-label')
          ?.textContent?.includes('[alarm snoozed]') ?? true)
      );
    });
    const acked = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approvalId}/alarms/ack`,
      { kind: 'near-due', deadlineAt, acknowledgedBy: 'ops' },
    );
    const ackedText = await acked.text();
    assert.equal(acked.status, 200, ackedText);
    await page.click('#extensions-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document
          .querySelector('#extensions-approvals li .approval-label')
          ?.textContent?.includes('[alarm ack]') ?? false
      );
    });
    assert.match(
      (await page.locator('#extensions-approvals li .approval-label').textContent()) ?? '',
      / \[alarmed\] \[alarm ack\] \(/,
    );
    assert.match(
      (await page.locator('#extensions-summary').textContent()) ?? '',
      /\(expired 0, near due 1, acked 1, snoozed 0\)/,
    );
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document
          .querySelector('#extensions-alarm-activity')
          ?.textContent?.includes('near-due acknowledged') ?? false
      );
    });
    assert.equal(await page.locator('#extensions-alarm-activity li').count(), 2);
    assert.match(
      (await page.locator('#extensions-alarm-activity li').first().textContent()) ?? '',
      /near-due snoozed \| ai \| .* \| ops \| quiet 600ms until .* \[quiet (active|ended)\]$/,
    );
    assert.match(
      (await page.locator('#extensions-alarm-activity li').nth(1).textContent()) ?? '',
      /near-due acknowledged \| ai \| .* \| ops$/,
    );
    assert.equal(
      await page.locator('#extensions-alarm-summary').textContent(),
      'Alarm activity: acked 1, snoozed 1 across 1 actor.',
    );
    assert.equal(
      await page.locator('#extensions-alarm-events').textContent(),
      'No live alarm events.',
    );
    assert.equal(await page.locator('#extensions-alarm-load-older').isDisabled(), true);

    // Filtering goes through the Workbench alarm activity route and keeps the export link in sync.
    await page.selectOption('#extensions-alarm-filter-activity', 'snoozed');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelectorAll(selector: string): { length: number; [index: number]: { textContent: string | null } };
        };
      };
      const items = scope.document.querySelectorAll('#extensions-alarm-activity li');
      return items.length === 1 && (items[0]?.textContent ?? '').includes('near-due snoozed');
    });
    assert.match(
      (await page.locator('#extensions-alarm-activity li').textContent()) ?? '',
      /near-due snoozed/,
    );
    assert.equal(
      await page.locator('#extensions-alarm-export').getAttribute('href'),
      '/workbench/extensions/alarm-activity/export?activity=snoozed&format=csv',
    );
    await page.selectOption('#extensions-alarm-filter-activity', '');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelectorAll(selector: string): { length: number; [index: number]: { textContent: string | null } };
        };
      };
      const items = scope.document.querySelectorAll('#extensions-alarm-activity li');
      return items.length === 2 && (items[1]?.textContent ?? '').includes('near-due acknowledged');
    });

    assert.equal(
      await page.locator('#extensions-status').textContent(),
      'Extensions observed: 7 slots, 1 pending approvals.',
    );
    assert.equal(await page.locator('#extensions-slots thead th[scope="col"]').count(), 5);
    assert.deepEqual(await page.locator('#extensions-slots thead th').allTextContents(), [
      'Slot',
      'State',
      'Version',
      'Installed versions',
      'Busy',
    ]);
    assert.equal(await page.locator('#extensions-slots tbody tr').count(), 7);
    assert.deepEqual(await page.locator('#extensions-slots tbody tr').nth(1).locator('td').allTextContents(), [
      'ai',
      'active',
      '1.0.0',
      '1.0.0',
      'no',
    ]);
    assert.deepEqual(await page.locator('#extensions-slots tbody tr').nth(0).locator('td').allTextContents(), [
      'workbench',
      'absent',
      '-',
      '-',
      'no',
    ]);
    assert.deepEqual(await page.locator('#extensions-rollouts thead th').allTextContents(), [
      'Slot',
      'Version',
      'Policy',
      'Phase',
      'Confirmed',
      'Ready',
      'Reason',
    ]);
    assert.equal(await page.locator('#extensions-rollouts tbody tr').count(), 1);
    assert.deepEqual(
      await page.locator('#extensions-rollouts tbody tr td').allTextContents(),
      ['No rollouts.'],
    );
    assert.deepEqual(await page.locator('#extensions-leases thead th').allTextContents(), [
      'Slot',
      'Active',
      'Retiring',
      'Revoked',
    ]);
    assert.equal(await page.locator('#extensions-leases tbody tr').count(), 7);
    assert.deepEqual(await page.locator('#extensions-leases tbody tr').nth(0).locator('td').allTextContents(), [
      'workbench',
      '-',
      '-',
      '-',
    ]);
    assert.deepEqual(await page.locator('#extensions-leases tbody tr').nth(1).locator('td').allTextContents(), [
      'ai',
      '2.0.0',
      '-',
      '1.0.0',
    ]);
    assert.equal(await page.locator('#extensions-lease-timeline svg').count(), 1);
    assert.equal(await page.locator('#extensions-lease-timeline svg').getAttribute('role'), 'img');
    assert.match(
      (await page.locator('#extensions-lease-timeline svg').getAttribute('aria-label')) ?? '',
      /^Extension lease timeline: \d+ bars? across \d+ slots?$/,
    );
    assert.match(
      (await page.locator('#extensions-lease-timeline-status').textContent()) ?? '',
      /^Lease timeline: \d+ bars? across \d+ slots?\.$/,
    );
    assert.equal(await page.locator('#extensions-lease-timeline rect.lease-bar-active').count(), 1);
    assert.equal(await page.locator('#extensions-lease-timeline rect.lease-bar-retiring').count(), 0);
    assert.deepEqual(await page.locator('#extensions-lease-timeline text.lease-row-label').allTextContents(), ['ai']);
    assert.match(
      (await page.locator('#extensions-lease-timeline rect.lease-bar-active title').textContent()) ?? '',
      /^\d{4}-\d{2}-\d{2}T.* ai 2\.0\.0 active$/,
    );
    assert.equal(await page.locator('#extensions-progress li').count(), 1);
    assert.equal(await page.locator('#extensions-progress li').textContent(), 'No rollout progress.');
    assert.equal(await page.locator('#extensions-activity svg').count(), 1);
    assert.equal(await page.locator('#extensions-activity svg').getAttribute('role'), 'img');
    assert.match(
      (await page.locator('#extensions-activity svg').getAttribute('aria-label')) ?? '',
      /^Extension activity timeline: \d+ markers across \d+ lanes$/,
    );
    const activityEventPoints = await page.locator('#extensions-activity circle.activity-event').count();
    assert.ok(activityEventPoints >= 3, `activity event points: ${activityEventPoints}`);
    assert.ok(
      (await page.locator('#extensions-activity text.activity-lane-label').allTextContents()).includes('ai'),
    );
    const activityWindowText = (await page.locator('#extensions-activity-window').textContent()) ?? '';
    const windowMatch = /^Window: (\S+) to (\S+) showing (\d+) of (\d+) markers$/.exec(activityWindowText);
    assert.ok(windowMatch !== null, activityWindowText);
    const allMarkerCount = Number(windowMatch?.[4]);
    assert.equal(Number(windowMatch?.[3]), allMarkerCount);
    assert.equal(await page.locator('#extensions-activity circle').count(), allMarkerCount);
    assert.equal(await page.locator('#extensions-activity-zoom-in').isDisabled(), false);
    assert.equal(await page.locator('#extensions-activity-zoom-out').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-zoom-reset').isDisabled(), true);

    await page.click('#extensions-activity-zoom-in');
    const zoomedWindowText = (await page.locator('#extensions-activity-window').textContent()) ?? '';
    const zoomedMatch = /^Window: (\S+) to (\S+) showing (\d+) of (\d+) markers$/.exec(zoomedWindowText);
    assert.ok(zoomedMatch !== null, zoomedWindowText);
    assert.notEqual(zoomedWindowText, activityWindowText);
    assert.equal(Number(zoomedMatch?.[4]), allMarkerCount);
    const zoomedMarkers = Number(zoomedMatch?.[3]);
    assert.ok(zoomedMarkers < allMarkerCount, `zoomed markers: ${zoomedMarkers}/${allMarkerCount}`);
    assert.equal(await page.locator('#extensions-activity circle').count(), zoomedMarkers);
    assert.match(
      (await page.locator('#extensions-activity svg').getAttribute('aria-label')) ?? '',
      new RegExp(`^Extension activity timeline: ${zoomedMarkers} markers across \\d+ lanes$`),
    );
    assert.equal(await page.locator('#extensions-activity-zoom-out').isDisabled(), false);
    assert.equal(await page.locator('#extensions-activity-zoom-reset').isDisabled(), false);

    for (let clicks = 1; clicks < 4; clicks += 1) {
      if (await page.locator('#extensions-activity-zoom-in').isDisabled()) break;
      await page.click('#extensions-activity-zoom-in');
    }
    assert.equal(await page.locator('#extensions-activity-zoom-in').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-zoom-out').isDisabled(), false);

    await page.click('#extensions-activity-zoom-reset');
    assert.equal(await page.locator('#extensions-activity-window').textContent(), activityWindowText);
    assert.equal(await page.locator('#extensions-activity circle').count(), allMarkerCount);
    assert.equal(await page.locator('#extensions-activity-zoom-in').isDisabled(), false);
    assert.equal(await page.locator('#extensions-activity-zoom-out').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-zoom-reset').isDisabled(), true);

    await page.click('#extensions-activity-zoom-in');
    await page.click('#extensions-activity-zoom-out');
    assert.equal(await page.locator('#extensions-activity-window').textContent(), activityWindowText);
    assert.equal(await page.locator('#extensions-activity-zoom-out').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-zoom-in').isDisabled(), false);
    assert.deepEqual(await page.locator('#extensions-audits thead th').allTextContents(), [
      'Seq',
      'Slot',
      'Action',
      'Time',
      'Result',
      'Events',
    ]);
    assert.equal(await page.locator('#extensions-audits tbody tr').count(), 1);
    const firstAudit = await page.locator('#extensions-audits tbody tr').first().locator('td').allTextContents();
    assert.equal(firstAudit[0], '1');
    assert.equal(firstAudit[1], 'ai');
    assert.equal(firstAudit[2], 'upgrade');
    assert.match(firstAudit[3] ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(firstAudit[4], 'ok');
    assert.ok((firstAudit[5] ?? '').includes('version_loaded 2.0.0'), firstAudit.join(' | '));
    assert.equal(
      await page.locator('#extensions-audits-page').textContent(),
      'Showing 1 of 1 audits (seq 1-1).',
    );
    assert.equal(await page.locator('#extensions-audits-older').isDisabled(), true);
    assert.equal(await page.locator('#extensions-audits-newer').isDisabled(), true);
    await selectAuditSlot(page, 'monitor', 'No upgrade audit entries.');
    assert.equal(await page.locator('#extensions-audits tbody tr').count(), 1);
    assert.equal(
      await page.locator('#extensions-audits tbody tr td').textContent(),
      'No upgrade audit entries.',
    );
    await selectAuditSlot(page, 'ai', 'Showing 1 of 1 audits (seq 1-1).');
    assert.equal(await page.locator('#extensions-audits tbody tr').count(), 1);
    assert.equal(await page.locator('#extensions-audits tbody tr').first().locator('td').nth(1).textContent(), 'ai');
    await selectAuditSlot(page, '', 'Showing 1 of 1 audits (seq 1-1).');
    assert.equal(await page.locator('#extensions-audits tbody tr').count(), 1);
    assert.equal(await page.locator('#extensions-release').textContent(), 'No release manifest configured.');
    assert.equal(await page.locator('#extensions-release-manifest').textContent(), 'No manifest body available.');
    assert.equal(await page.locator('#extensions-release-events li').count(), 1);
    assert.equal(await page.locator('#extensions-release-events li').textContent(), 'No release events.');
    const eventItems = await page.locator('#extensions-events li').allTextContents();
    assert.ok(eventItems.length >= 3, eventItems.join('\n'));
    assert.equal(
      eventItems.some((text) => text.includes(' | ai | installed | 1.0.0 | node-ui')),
      true,
      eventItems.join('\n'),
    );
    const summaryText = await page.locator('#extensions-summary').textContent();
    assert.ok(summaryText?.includes('Slots 7 (busy 0)'), summaryText ?? 'missing summary');
    assert.ok(summaryText?.includes('pending approvals 1 of 1'), summaryText ?? 'missing summary');
    assert.ok(summaryText?.includes('expired 0, near due 1'), summaryText ?? 'missing summary');
    assert.ok(summaryText?.includes('audits 1 (failed 0)'), summaryText ?? 'missing summary');

    const auditPath = join(ts.dir, EXTENSION_UPGRADE_AUDIT_FILE);
    const originalAudit = readFileSync(auditPath, 'utf8');
    const extraAudits = [2, 3, 4, 5, 6].map((seq) =>
      JSON.stringify({
        seq,
        action: 'upgrade',
        slotId: 'monitor',
        timestamp: Date.now() + seq,
        ok: true,
        outcome: {},
        events: [],
      }),
    );
    appendFileSync(auditPath, `${extraAudits.join('\n')}\n`, 'utf8');
    await page.click('#extensions-refresh');
    await waitForAuditPage(page, 'Showing 5 of 6 audits (seq 2-6).');
    assert.equal(await page.locator('#extensions-audits tbody tr').count(), 5);
    assert.equal(
      await page.locator('#extensions-audits tbody tr').first().locator('td').first().textContent(),
      '2',
    );
    assert.equal(
      await page.locator('#extensions-audits tbody tr').last().locator('td').first().textContent(),
      '6',
    );
    assert.equal(await page.locator('#extensions-audits-older').isDisabled(), false);
    assert.equal(await page.locator('#extensions-audits-newer').isDisabled(), true);
    assert.ok((await page.locator('#extensions-summary').textContent())?.includes('audits 6 (failed 0)'));

    await page.click('#extensions-audits-older');
    await waitForAuditPage(page, 'Showing 1 of 6 audits (seq 1-1).');
    assert.equal(await page.locator('#extensions-audits tbody tr').count(), 1);
    const olderAuditRow = await page
      .locator('#extensions-audits tbody tr')
      .first()
      .locator('td')
      .allTextContents();
    assert.equal(olderAuditRow[0], '1');
    assert.equal(olderAuditRow[1], 'ai');
    assert.equal(await page.locator('#extensions-audits-older').isDisabled(), true);
    assert.equal(await page.locator('#extensions-audits-newer').isDisabled(), false);

    await page.click('#extensions-audits-newer');
    await waitForAuditPage(page, 'Showing 5 of 6 audits (seq 2-6).');
    assert.equal(await page.locator('#extensions-audits-older').isDisabled(), false);
    assert.equal(await page.locator('#extensions-audits-newer').isDisabled(), true);

    await selectAuditSlot(page, 'monitor', 'Showing 5 of 5 audits (seq 2-6).');
    assert.equal(await page.locator('#extensions-audits-older').isDisabled(), true);
    assert.equal(await page.locator('#extensions-audits-newer').isDisabled(), true);
    await selectAuditSlot(page, '', 'Showing 5 of 6 audits (seq 2-6).');
    assert.deepEqual(await runAxe(page), []);

    writeFileSync(auditPath, originalAudit, 'utf8');
    await page.click('#extensions-refresh');
    await waitForAuditPage(page, 'Showing 1 of 1 audits (seq 1-1).');
    assert.equal(await page.locator('#extensions-audits tbody tr').count(), 1);
    assert.equal(await page.locator('#extensions-audits-older').isDisabled(), true);
    assert.equal(await page.locator('#extensions-audits-newer').isDisabled(), true);

    assert.equal(await page.locator('#extensions-approvals li').count(), 1);
    const approvalLabel =
      (await page.locator('#extensions-approvals li .approval-label').textContent()) ?? '';
    assert.ok(
      approvalLabel.startsWith('ai stop 1.0.0 [reminded 1x] [escalated director #2] [due in '),
      approvalLabel,
    );
    assert.match(approvalLabel, / \[due in \d+[smhd]\] \[due soon\] \[alarmed\] /);
    assert.ok(approvalLabel.endsWith(` (${approvalId})`), approvalLabel);
    assert.equal(
      await page.locator('#extensions-approvals li .approval-label.approval-due-soon').count(),
      1,
    );
    assert.equal(await page.locator('#extensions-approvals li button').count(), 2);
    assert.deepEqual(await page.locator('#extensions-approvals li button').allTextContents(), [
      'Approve',
      'Reject',
    ]);
    assert.equal(await page.locator('#extensions-live').getAttribute('aria-pressed'), 'false');
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);

    decision = 'allow';
    await page.click('#extensions-approvals li button[data-decision="approve"]');
    await page.waitForFunction(
      () =>
        (
          globalThis as unknown as {
            document: { querySelector(selector: string): { textContent: string | null } | null };
          }
        ).document.querySelector('#extensions-approvals li')?.textContent === 'No pending approvals.',
    );
    assert.equal(
      await page.locator('#extensions-status').textContent(),
      'Extensions observed: 7 slots, 0 pending approvals.',
    );
    assert.equal(await page.locator('#extensions-slots tbody tr').nth(1).locator('td').nth(1).textContent(), 'loaded');

    await page.click('#extensions-live');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null; getAttribute(name: string): string | null } | null;
        };
      };
      return (scope.document.querySelector('#extensions-status')?.textContent ?? '').startsWith('Live:');
    });
    assert.equal(await page.locator('#extensions-live').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#extensions-live').textContent(), 'Stop live');

    decision = 'pending';
    const pendingUnload = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/unload', {
      version: '1.0.0',
    });
    const pendingUnloadText = await pendingUnload.text();
    assert.equal(pendingUnload.status, 202, pendingUnloadText);
    const unloadApprovalId = (
      JSON.parse(pendingUnloadText) as { results: { approval: { id: string } } }
    ).results.approval.id;
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#extensions-approvals li .approval-label')?.textContent ?? ''
      ).includes('ai unload 1.0.0');
    });
    assert.equal(await page.locator('#extensions-approvals li button').count(), 2);

    // The alarm timeline follows the node push channel: a delivered alarm and
    // its acknowledgement arrive as live alarm frames and refresh the activity
    // panel without clicking Refresh. Escalating to the reviewer template puts
    // the unload approval inside the near-due window.
    const pushedEscalate = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${unloadApprovalId}/escalate`,
    );
    assert.equal(pushedEscalate.status, 200, await pushedEscalate.text());
    const pushedScan = await call(ts.base, 'POST', '/control/extensions/lifecycle/approvals/alarms');
    const pushedScanText = await pushedScan.text();
    assert.equal(pushedScan.status, 200, pushedScanText);
    assert.equal(
      ((JSON.parse(pushedScanText) as { results: { delivered: number } }).results).delivered,
      1,
    );
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#extensions-alarm-events')?.textContent ?? ''
      ).includes('alarm.delivered');
    });
    const unloadDetail = await call(
      ts.base,
      'GET',
      `/control/extensions/lifecycle/approvals/${unloadApprovalId}`,
    );
    const unloadDetailText = await unloadDetail.text();
    assert.equal(unloadDetail.status, 200, unloadDetailText);
    const unloadDeadlineAt = (
      JSON.parse(unloadDetailText) as { results: { approval: { deadlineAt: number } } }
    ).results.approval.deadlineAt;
    const pushedAck = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${unloadApprovalId}/alarms/ack`,
      { kind: 'near-due', deadlineAt: unloadDeadlineAt, acknowledgedBy: 'ops' },
    );
    assert.equal(pushedAck.status, 200, await pushedAck.text());
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
          querySelectorAll(selector: string): { length: number };
        };
      };
      const doc = scope.document;
      return (
        (doc.querySelector('#extensions-alarm-events')?.textContent ?? '').includes(
          'alarm.acknowledged',
        ) &&
        (doc.querySelector('#extensions-alarm-activity')?.textContent ?? '').includes(
          'near-due acknowledged',
        ) &&
        doc.querySelectorAll('#extensions-alarm-activity li').length === 3
      );
    });
    const pushedEvents = (await page.locator('#extensions-alarm-events').textContent()) ?? '';
    assert.ok(pushedEvents.includes('alarm.enqueued'), pushedEvents);
    assert.ok(pushedEvents.includes(`alarm.delivered | near-due | ${unloadApprovalId}`), pushedEvents);
    assert.ok(
      pushedEvents.includes(`alarm.acknowledged | near-due | ${unloadApprovalId} | ops`),
      pushedEvents,
    );
    assert.match(
      (await page.locator('#extensions-alarm-activity li').last().textContent()) ?? '',
      new RegExp(`near-due acknowledged \\| ai \\| ${unloadApprovalId} \\| ops$`),
    );

    // Named alarm subscribers, leases and rolling quota usage project onto the
    // Workbench panel from the same lifecycle surface.
    const subscriberDeclared = await call(
      ts.base,
      'PUT',
      '/control/extensions/lifecycle/approvals/alarms/subscribers/tenant-a/ops-dash',
      { types: ['alarm.acknowledged'], cursor: 0 },
    );
    assert.equal(subscriberDeclared.status, 200, await subscriberDeclared.text());
    const subscriberLease = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/approvals/alarms/subscribers/tenant-a/ops-dash/lease',
      { owner: 'worker-1', ttlMs: 60_000 },
    );
    assert.equal(subscriberLease.status, 200, await subscriberLease.text());
    const subscriberRead = await call(
      ts.base,
      'GET',
      '/control/extensions/lifecycle/approvals/alarms/subscribers/tenant-a/ops-dash/events?limit=1',
    );
    assert.equal(subscriberRead.status, 200, await subscriberRead.text());
    await page.click('#extensions-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#extensions-subscriber-summary')?.textContent ===
        'Alarm subscribers: 1 across 1 tenant (leased 1).'
      );
    });
    assert.deepEqual(await page.locator('#extensions-subscribers thead th').allTextContents(), [
      'Tenant',
      'Subscriber',
      'Cursor',
      'Types',
      'Lease holder',
      'Lease expires',
      'Epoch',
    ]);
    const subscriberCells = await page
      .locator('#extensions-subscribers tbody tr')
      .first()
      .locator('td')
      .allTextContents();
    assert.deepEqual(subscriberCells.slice(0, 5), [
      'tenant-a',
      'ops-dash',
      '0',
      'alarm.acknowledged',
      'worker-1',
    ]);
    assert.match(subscriberCells[5] ?? '', /^\d{4}-\d{2}-\d{2}T.*Z \[active\]$/);
    assert.equal(subscriberCells[6], '1');
    assert.deepEqual(await page.locator('#extensions-subscriber-quotas thead th').allTextContents(), [
      'Tenant',
      'Subscribers',
      'Events window',
      'Resets',
    ]);
    const quotaCells = await page
      .locator('#extensions-subscriber-quotas tbody tr')
      .first()
      .locator('td')
      .allTextContents();
    assert.deepEqual(quotaCells.slice(0, 3), ['tenant-a', '1/32', '1/600']);
    assert.match(quotaCells[3] ?? '', /^\d{4}-\d{2}-\d{2}T.*Z$/);
    assert.deepEqual(await runAxe(page), []);

    await waitForCondition(
      () => streamHeaders.length >= 2,
      10_000,
      'extension live stream reconnect with a resume marker',
    );
    assert.equal(headerOf(streamHeaders[0]!, 'last-event-id'), undefined);
    const resumedEventId = headerOf(streamHeaders[1]!, 'last-event-id');
    assert.ok(
      resumedEventId !== undefined && /^[0-9a-f]{64}$/.test(resumedEventId),
      `unexpected resume marker ${String(resumedEventId)}`,
    );
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#extensions-status')?.textContent?.startsWith('Live:') === true
      );
    });
    assert.equal(
      (await page.locator('#extensions-status').textContent())?.startsWith('Live:'),
      true,
    );

    await page.click('#extensions-approvals li button[data-decision="reject"]');
    await page.waitForFunction(
      () =>
        (
          globalThis as unknown as {
            document: { querySelector(selector: string): { textContent: string | null } | null };
          }
        ).document.querySelector('#extensions-approvals li')?.textContent === 'No pending approvals.',
    );
    assert.equal(await page.locator('#extensions-slots tbody tr').nth(1).locator('td').nth(1).textContent(), 'loaded');
    await page.click('#extensions-live');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { getAttribute(name: string): string | null } | null;
        };
      };
      return scope.document.querySelector('#extensions-live')?.getAttribute('aria-pressed') === 'false';
    });
    assert.equal(await page.locator('#extensions-live').textContent(), 'Live updates');

    // Drive lifecycle actions from the Workbench form: a pending unload that
    // is approved in the panel, then a completed start and a validation error.
    decision = 'pending';
    await page.selectOption('#extensions-action-slot', 'ai');
    await page.selectOption('#extensions-action-name', 'unload');
    await page.fill('#extensions-action-version', '1.0.0');
    await page.click('#extensions-action-submit');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (scope.document.querySelector('#extensions-status')?.textContent ?? '').startsWith(
        'Approval requested:',
      );
    });
    assert.ok(
      ((await page.locator('#extensions-approvals li .approval-label').textContent()) ?? '').includes(
        'ai unload 1.0.0',
      ),
    );
    assert.deepEqual(await runAxe(page), []);

    decision = 'allow';
    await page.click('#extensions-approvals li button[data-decision="approve"]');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#extensions-status')?.textContent ===
        'Extensions observed: 7 slots, 0 pending approvals.'
      );
    });
    assert.equal(
      await page.locator('#extensions-slots tbody tr').nth(1).locator('td').nth(1).textContent(),
      'installed',
    );

    await page.selectOption('#extensions-action-name', 'start');
    await page.click('#extensions-action-submit');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return scope.document.querySelector('#extensions-status')?.textContent === 'Action start on ai completed.';
    });
    assert.equal(
      await page.locator('#extensions-slots tbody tr').nth(1).locator('td').nth(1).textContent(),
      'active',
    );

    await page.selectOption('#extensions-action-name', 'rolling-update');
    await page.fill('#extensions-action-version', '2.0.0');
    await page.fill('#extensions-action-nodes', 'node-ui');
    await page.click('#extensions-action-submit');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#extensions-status')?.textContent ===
        'Action rolling-update on ai completed.'
      );
    });
    assert.deepEqual(await page.locator('#extensions-slots tbody tr').nth(1).locator('td').allTextContents(), [
      'ai',
      'active',
      '2.0.0',
      '1.0.0, 2.0.0',
      'no',
    ]);
    assert.equal(await page.locator('#extensions-rollouts tbody tr').count(), 1);
    assert.deepEqual(
      await page.locator('#extensions-rollouts tbody tr').first().locator('td').allTextContents(),
      ['ai', '2.0.0', 'all', 'promoted', '1/1', 'yes', '-'],
    );
    assert.ok(
      ((await page.locator('#extensions-summary').textContent()) ?? '').includes('rollouts 1'),
    );
    assert.equal(await page.locator('#extensions-progress li').count(), 1);
    assert.equal(
      await page.locator('#extensions-progress .rollout-progress-label').textContent(),
      'ai 2.0.0 promoted',
    );
    assert.equal(
      await page.locator('#extensions-progress .rollout-progress-detail').textContent(),
      'confirmed 1, failed 0, missing 0',
    );
    assert.equal(
      await page.locator('#extensions-progress li .rollout-progress-bar .rollout-segment').count(),
      1,
    );
    assert.equal(
      await page
        .locator('#extensions-progress li .rollout-progress-bar .rollout-segment')
        .first()
        .getAttribute('class'),
      'rollout-segment rollout-confirmed',
    );
    assert.equal(
      await page
        .locator('#extensions-progress li .rollout-progress-bar .rollout-segment')
        .first()
        .evaluate((element) => (element as unknown as { style: { width: string } }).style.width),
      '100%',
    );

    await page.selectOption('#extensions-action-name', 'load');
    await page.fill('#extensions-action-version', '');
    await page.click('#extensions-action-submit');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return scope.document.querySelector('#extensions-status')?.textContent === 'Extensions action failed.';
    });
    assert.equal(await page.locator('#extensions-error').isVisible(), true);
    assert.ok(
      ((await page.locator('#extensions-error').textContent()) ?? '').includes('E_VALIDATION_FAILED'),
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);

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
  } finally {
    await browser.close();
    await ts.close();
    await registry.close();
  }
});

test('workbench extension panel reports an unconfigured observation without page errors', async () => {
  const ts = await startServer();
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
    await page.waitForSelector('#extensions-status[data-state="ready"]');
    assert.equal(
      await page.locator('#extensions-status').textContent(),
      'Extensions observation is not configured on this node.',
    );
    assert.equal(await page.locator('#extensions-slots tbody tr').count(), 1);
    assert.equal(await page.locator('#extensions-slots tbody tr td').textContent(), 'No slots.');
    assert.equal(await page.locator('#extensions-rollouts tbody tr').count(), 1);
    assert.equal(await page.locator('#extensions-rollouts tbody tr td').textContent(), 'No rollouts.');
    assert.equal(await page.locator('#extensions-leases tbody tr').count(), 1);
    assert.equal(
      await page.locator('#extensions-leases tbody tr td').textContent(),
      'No upgrade leases.',
    );
    assert.equal(await page.locator('#extensions-lease-timeline-status').textContent(), 'Lease timeline: no lease history.');
    assert.equal(
      await page.locator('#extensions-lease-timeline p.activity-empty').textContent(),
      'No lease history.',
    );
    assert.equal(await page.locator('#extensions-lease-window').textContent(), 'Window: no lease bars');
    assert.equal(await page.locator('#extensions-lease-zoom-in').isDisabled(), true);
    assert.equal(await page.locator('#extensions-lease-zoom-out').isDisabled(), true);
    assert.equal(await page.locator('#extensions-lease-pan-left').isDisabled(), true);
    assert.equal(await page.locator('#extensions-lease-pan-right').isDisabled(), true);
    assert.equal(await page.locator('#extensions-lease-zoom-reset').isDisabled(), true);
    assert.equal(await page.locator('#extensions-events li').count(), 1);
    assert.equal(await page.locator('#extensions-events li').textContent(), 'No recent events.');
    assert.equal(await page.locator('#extensions-progress li').count(), 1);
    assert.equal(await page.locator('#extensions-progress li').textContent(), 'No rollout progress.');
    assert.equal(await page.locator('#extensions-audits tbody tr').count(), 1);
    assert.equal(
      await page.locator('#extensions-audits tbody tr td').textContent(),
      'No upgrade audit entries.',
    );
    assert.equal(
      await page.locator('#extensions-audits-page').textContent(),
      'No upgrade audit entries.',
    );
    assert.equal(await page.locator('#extensions-audits-older').isDisabled(), true);
    assert.equal(await page.locator('#extensions-audits-newer').isDisabled(), true);
    assert.equal(await page.locator('#extensions-release').textContent(), 'No release manifest configured.');
    assert.equal(await page.locator('#extensions-release-manifest').textContent(), 'No manifest body available.');
    assert.equal(await page.locator('#extensions-release-events li').count(), 1);
    assert.equal(await page.locator('#extensions-release-events li').textContent(), 'No release events.');
    assert.equal(await page.locator('#extensions-activity p.activity-empty').textContent(), 'No activity timeline.');
    assert.equal(await page.locator('#extensions-activity-window').textContent(), 'Window: no activity');
    assert.equal(await page.locator('#extensions-activity-zoom-in').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-zoom-out').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-pan-left').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-pan-right').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-zoom-reset').isDisabled(), true);
    assert.equal(await page.locator('#extensions-histogram-status').textContent(), 'Histogram: no activity');
    assert.equal(
      await page.locator('#extensions-histogram p.activity-empty').textContent(),
      'No activity histogram.',
    );
    assert.equal(await page.locator('#extensions-approvals li').count(), 1);
    assert.equal(await page.locator('#extensions-approvals li').textContent(), 'No pending approvals.');
    assert.ok((await page.locator('#extensions-summary').textContent())?.includes('Slots 0'));
    assert.ok((await page.locator('#extensions-summary').textContent())?.includes('audits 0 (failed 0)'));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);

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
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench extension panel renders an activity timeline and release manifest body', async () => {
  const manifestDir = mkdtempSync(join(tmpdir(), 'novadb-wb-ext-manifest-'));
  const manifest = join(manifestDir, 'releases.json');
  const manifestText = JSON.stringify({
    slots: {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      mqs: { version: '1.0.0', entry: 'mqs/1.0.0/index.js' },
    },
  });
  writeFileSync(manifest, manifestText, 'utf8');
  const upgrades: ExtensionUpgradePorts = {
    configuredVersion: (slotId) => (slotId === 'ai' ? '1.9.0' : undefined),
    load: async () => {},
  };
  const ts = await startServer({ extensionUpgrades: upgrades, extensionReleases: { manifest } });
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const refresh = await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const refreshText = await refresh.text();
    assert.equal(refresh.status, 200, refreshText);
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#extensions-status[data-state="ready"]');
    const releaseText = await page.locator('#extensions-release').textContent();
    assert.ok(releaseText?.includes(`Release manifest ${manifest}`), releaseText ?? 'missing release');
    assert.equal(await page.locator('#extensions-release-manifest').textContent(), manifestText);
    assert.equal(await page.locator('#extensions-activity svg').count(), 1);
    assert.equal(await page.locator('#extensions-activity svg').getAttribute('role'), 'img');
    const releaseTextPoints = await page.locator('#extensions-activity circle.activity-release').count();
    const releaseEventItems = await page.locator('#extensions-release-events li').count();
    assert.ok(releaseEventItems >= 1, `release event items: ${releaseEventItems}`);
    assert.ok(releaseTextPoints >= 1, `release timeline points: ${releaseTextPoints}`);
    assert.ok((await page.locator('#extensions-activity text.activity-lane-label').allTextContents()).includes('node'));
    const cx = Number(await page.locator('#extensions-activity circle.activity-release').first().getAttribute('cx'));
    assert.ok(Number.isFinite(cx) && cx >= 96 && cx <= 624, `timeline cx: ${cx}`);
    assert.equal(await page.locator('#extensions-release-targets tbody tr').count(), 2);
    assert.deepEqual(
      await page.locator('#extensions-release-targets tbody tr').nth(0).locator('td').allTextContents(),
      ['ai', '2.0.0', '2.0.0', 'in sync', join(manifestDir, 'ai/2.0.0/index.js')],
    );
    assert.deepEqual(
      await page.locator('#extensions-release-targets tbody tr').nth(1).locator('td').allTextContents(),
      ['mqs', '1.0.0', '-', 'not installed', join(manifestDir, 'mqs/1.0.0/index.js')],
    );

    writeFileSync(
      manifest,
      JSON.stringify({
        slots: {
          ai: { version: '2.1.0', entry: 'ai/2.1.0/index.js' },
          mqs: { version: '1.0.0', entry: 'mqs/1.0.0/index.js' },
        },
      }),
      'utf8',
    );
    await page.click('#extensions-refresh');
    await page.waitForFunction(() => {
      const body = (
        globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        }
      ).document.querySelector('#extensions-release-targets-body');
      return body?.textContent?.includes('pending') ?? false;
    });
    assert.equal(await page.locator('#extensions-release-targets tbody tr').count(), 2);
    assert.deepEqual(
      await page.locator('#extensions-release-targets tbody tr').nth(0).locator('td').allTextContents(),
      ['ai', '2.1.0', '2.0.0', 'pending', join(manifestDir, 'ai/2.1.0/index.js')],
    );

    writeFileSync(manifest, '{"slots":', 'utf8');
    await page.click('#extensions-refresh');
    await page.waitForFunction(() => {
      const body = (
        globalThis as unknown as {
          document: { querySelector(selector: string): { textContent: string | null } | null };
        }
      ).document.querySelector('#extensions-release-targets-body');
      return body?.textContent?.includes('not a valid slot declaration') ?? false;
    });
    assert.equal(
      await page.locator('#extensions-release-targets tbody tr td').textContent(),
      'Release manifest is not a valid slot declaration.',
    );

    const oversized = 'y'.repeat(EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT + 23);
    writeFileSync(manifest, oversized, 'utf8');
    await page.click('#extensions-refresh');
    await page.waitForFunction(() => {
      const pre = (
        globalThis as unknown as { document: { querySelector(selector: string): { textContent: string | null } | null } }
      ).document.querySelector('#extensions-release-manifest');
      return pre?.textContent?.endsWith('... (truncated)') ?? false;
    });
    assert.equal(
      await page.locator('#extensions-release-manifest').textContent(),
      `${oversized.slice(0, EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT)}\n... (truncated)`,
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);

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
  } finally {
    await browser.close();
    await ts.close();
    rmSync(manifestDir, { recursive: true, force: true });
  }
});

test('workbench timelines support pan, zoom, lease history bands and server histograms', async () => {
  const live = new Set<string>();
  const upgrades: ExtensionUpgradePorts = {
    configuredVersion: (slotId: string) => (slotId === 'ai' ? '1.0.0' : undefined),
    load: async () => {},
    inUse: (_slotId: string, version: string) => live.has(version),
    sleep: async () => {},
  };
  const ts = await startServer({ extensionUpgrades: upgrades });
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const first = await call(ts.base, 'POST', '/control/extensions/ai/upgrade', { version: '1.0.0' });
    assert.equal(first.status, 200, await first.text());
    await new Promise((resolve) => setTimeout(resolve, 8));
    const second = await call(ts.base, 'POST', '/control/extensions/ai/upgrade', { version: '2.0.0' });
    assert.equal(second.status, 200, await second.text());
    await new Promise((resolve) => setTimeout(resolve, 8));
    live.add('2.0.0');
    const third = await call(ts.base, 'POST', '/control/extensions/ai/upgrade', {
      version: '3.0.0',
      retireTimeoutMs: 0,
    });
    assert.ok(third.status === 200 || third.status === 202, await third.text());
    await new Promise((resolve) => setTimeout(resolve, 8));
    live.delete('2.0.0');
    const retired = await call(ts.base, 'POST', '/control/extensions/ai/retire');
    assert.equal(retired.status, 200, await retired.text());

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#extensions-status[data-state="ready"]');
    await page.waitForSelector('#extensions-lease-timeline svg');
    await page.waitForSelector('#extensions-histogram svg');

    assert.equal(await page.locator('#extensions-lease-timeline svg').getAttribute('role'), 'img');
    assert.equal(
      await page.locator('#extensions-lease-timeline svg').getAttribute('aria-label'),
      'Extension lease timeline: 3 bars across 1 slot',
    );
    assert.equal(await page.locator('#extensions-lease-timeline rect.lease-bar-active').count(), 1);
    assert.equal(await page.locator('#extensions-lease-timeline rect.lease-bar-retiring').count(), 0);
    assert.equal(await page.locator('#extensions-lease-timeline rect.lease-bar-history').count(), 2);
    const historyTitles = await page
      .locator('#extensions-lease-timeline rect.lease-bar-history title')
      .allTextContents();
    assert.match(historyTitles[0] ?? '', /^\d{4}-\d{2}-\d{2}T.* ai 1\.0\.0 replaced$/);
    assert.match(historyTitles[1] ?? '', /^\d{4}-\d{2}-\d{2}T.* ai 2\.0\.0 retired$/);
    assert.match(
      (await page.locator('#extensions-lease-timeline rect.lease-bar-active title').textContent()) ?? '',
      /^\d{4}-\d{2}-\d{2}T.* ai 3\.0\.0 active$/,
    );
    const leaseWindow = (await page.locator('#extensions-lease-window').textContent()) ?? '';
    assert.match(leaseWindow, /^Window: \S+ to \S+ showing 3 of 3 bars$/);
    assert.equal(await page.locator('#extensions-lease-zoom-in').isDisabled(), false);
    assert.equal(await page.locator('#extensions-lease-zoom-out').isDisabled(), true);
    assert.equal(await page.locator('#extensions-lease-zoom-reset').isDisabled(), true);
    assert.equal(await page.locator('#extensions-lease-pan-left').isDisabled(), true);
    assert.equal(await page.locator('#extensions-lease-pan-right').isDisabled(), true);

    await page.click('#extensions-lease-zoom-in');
    const zoomedLeaseWindow = (await page.locator('#extensions-lease-window').textContent()) ?? '';
    assert.notEqual(zoomedLeaseWindow, leaseWindow);
    assert.match(zoomedLeaseWindow, /^Window: \S+ to \S+ showing \d+ of 3 bars$/);
    assert.equal(await page.locator('#extensions-lease-zoom-out').isDisabled(), false);
    assert.equal(await page.locator('#extensions-lease-zoom-reset').isDisabled(), false);
    assert.equal(await page.locator('#extensions-lease-pan-left').isDisabled(), false);
    assert.equal(await page.locator('#extensions-lease-pan-right').isDisabled(), false);
    await page.click('#extensions-lease-pan-right');
    const pannedLeaseWindow = (await page.locator('#extensions-lease-window').textContent()) ?? '';
    assert.notEqual(pannedLeaseWindow, zoomedLeaseWindow);
    assert.match(pannedLeaseWindow, /^Window: \S+ to \S+ showing \d+ of 3 bars$/);
    await page.click('#extensions-lease-zoom-reset');
    assert.match(
      (await page.locator('#extensions-lease-window').textContent()) ?? '',
      /^Window: \S+ to \S+ showing 3 of 3 bars$/,
    );
    assert.equal(await page.locator('#extensions-lease-timeline rect.lease-bar-active').count(), 1);
    assert.equal(await page.locator('#extensions-lease-timeline rect.lease-bar-history').count(), 2);
    assert.equal(await page.locator('#extensions-lease-zoom-out').isDisabled(), true);
    assert.equal(await page.locator('#extensions-lease-pan-right').isDisabled(), true);

    const activityWindow = (await page.locator('#extensions-activity-window').textContent()) ?? '';
    assert.match(activityWindow, /^Window: \S+ to \S+ showing 4 of 4 markers$/);
    assert.equal(await page.locator('#extensions-activity-zoom-in').isDisabled(), false);
    assert.equal(await page.locator('#extensions-activity-pan-left').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-pan-right').isDisabled(), true);
    await page.click('#extensions-activity-zoom-in');
    const zoomedActivityWindow = (await page.locator('#extensions-activity-window').textContent()) ?? '';
    assert.notEqual(zoomedActivityWindow, activityWindow);
    assert.match(zoomedActivityWindow, /^Window: \S+ to \S+ showing \d+ of 4 markers$/);
    assert.equal(await page.locator('#extensions-activity-pan-left').isDisabled(), false);
    assert.equal(await page.locator('#extensions-activity-pan-right').isDisabled(), false);
    await page.click('#extensions-activity-pan-right');
    const pannedActivityWindow = (await page.locator('#extensions-activity-window').textContent()) ?? '';
    assert.notEqual(pannedActivityWindow, zoomedActivityWindow);
    assert.match(pannedActivityWindow, /^Window: \S+ to \S+ showing \d+ of 4 markers$/);
    await page.click('#extensions-activity-zoom-reset');
    assert.equal(await page.locator('#extensions-activity-window').textContent(), activityWindow);
    assert.equal(await page.locator('#extensions-activity-pan-left').isDisabled(), true);
    assert.equal(await page.locator('#extensions-activity-pan-right').isDisabled(), true);

    assert.equal(await page.locator('#extensions-histogram svg').count(), 1);
    assert.equal(await page.locator('#extensions-histogram svg').getAttribute('role'), 'img');
    assert.match(
      (await page.locator('#extensions-histogram svg').getAttribute('aria-label')) ?? '',
      /^Extension activity histogram: \d+ buckets?$/,
    );
    assert.ok((await page.locator('#extensions-histogram rect.histogram-bar').count()) >= 1);
    assert.match(
      (await page.locator('#extensions-histogram rect.histogram-bar title').first().textContent()) ?? '',
      /^\d{4}-\d{2}-\d{2}T.* total \d+ events \d+ audits \d+ failed \d+ approvals \d+ releases \d+$/,
    );
    assert.match(
      (await page.locator('#extensions-histogram-status').textContent()) ?? '',
      /^Histogram: \d+ buckets?, 4 entries\.$/,
    );
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);
  } finally {
    await browser.close();
    await ts.close();
  }
});

test('workbench shows lifecycle slots replayed from the checkpoint after a real restart', async () => {
  const registry = await startRegistry();
  registry.publish('workbench', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-ext-restored-'));
  const options: NovaServerOptions = {
    extensionLifecycle: { nodeId: 'node-a', registries: [{ url: registry.url }] },
  };
  const startOnDir = async (): Promise<{ base: string; close(): Promise<void> }> => {
    const server = createNovaServer(
      parseUserConfig({
        dataDir: dir,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      options,
    );
    const { host, port } = await server.listen();
    return {
      base: `http://${host}:${port}`,
      async close(): Promise<void> {
        await server.close();
      },
    };
  };
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const first = await startOnDir();
    try {
      const installed = await call(first.base, 'POST', '/control/extensions/lifecycle/workbench/install', {
        version: '1.0.0',
      });
      assert.equal(installed.status, 200, await installed.text());
      const started = await call(first.base, 'POST', '/control/extensions/lifecycle/workbench/start', {
        version: '1.0.0',
      });
      assert.equal(started.status, 200, await started.text());
    } finally {
      await first.close();
    }

    const second = await startOnDir();
    try {
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (error) => {
        pageErrors.push(error.message);
      });
      await page.goto(`${second.base}/workbench/ui/`, { waitUntil: 'load' });
      await page.waitForSelector('#extensions-status[data-state="ready"]');
      await page.waitForSelector('#extensions-slots tbody tr');
      assert.equal(await page.locator('#extensions-slots tbody tr').count(), 7);
      const workbenchRow = page.locator('#extensions-slots tbody tr', { hasText: 'workbench' }).first();
      assert.deepEqual(await workbenchRow.locator('td').allTextContents(), [
        'workbench',
        'active',
        '1.0.0',
        '1.0.0',
        'no',
      ]);
      const summary = (await page.locator('#extensions-summary').textContent()) ?? '';
      assert.match(summary, /events 12/);
      assert.match(summary, /pending approvals 0 of 0/);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(await runAxe(page), []);
    } finally {
      await second.close();
    }
  } finally {
    await browser.close();
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench extension panel keeps live status when a manual refresh overlaps the active stream', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-ui',
      registries: [{ url: registry.url }],
    },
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
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#extensions-status[data-state="ready"]');
    await page.click('#extensions-live');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelector(selector: string): { textContent: string | null } | null };
      };
      return (
        scope.document.querySelector('#extensions-status')?.textContent?.startsWith('Live:') === true
      );
    });
    const overviewResponse = page.waitForResponse(
      (reply) => reply.url().endsWith('/workbench/extensions'),
    );
    await page.click('#extensions-refresh');
    await overviewResponse;
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { getAttribute(name: string): string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#extensions-status')?.getAttribute('data-state') !== 'loading'
      );
    });
    assert.equal(
      (await page.locator('#extensions-status').textContent())?.startsWith('Live:'),
      true,
    );
    await page.click('#extensions-live');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { getAttribute(name: string): string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#extensions-live')?.getAttribute('aria-pressed') === 'false'
      );
    });
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await ts.close();
    await registry.close();
  }
});
