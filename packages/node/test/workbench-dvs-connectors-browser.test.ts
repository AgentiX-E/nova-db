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

async function startServer(options: { dataDir?: string; seed?: boolean } = {}): Promise<TestServer> {
  const dir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'novadb-wb-dvs-browser-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  if (options.seed === true) {
    const created = await fetch(`${base}/tables`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tableName: 'orders', key: { partitionKey: 'id' } }),
    });
    assert.equal(created.status, 202, await created.text());
    for (const [id, payload] of [
      ['a', { customer: 'ann', amount: 10 }],
      ['b', { customer: 'bob', amount: 5 }],
    ] as const) {
      const put = await fetch(`${base}/tables/orders/items/${id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(put.status, 200, await put.text());
    }
  }
  return {
    base,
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
  body: unknown,
  principal: string,
): Promise<{ status: number; text: string; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-novadb-principal': principal,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    body: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

test('workbench dvs panel renders connectors, pull approvals, filters and decisions', async () => {
  const peer = await startServer({ seed: true });
  const local = await startServer();
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const peerPort = new URL(peer.base).port;
    const register = await call(
      local.base,
      'POST',
      '/control/connectors',
      {
        id: 'peer-orders',
        kind: 'novadb',
        location: `novadb://127.0.0.1:${peerPort}`,
        credentialsRef: 'vault://peer-token',
        priority: 100,
        pullApproval: 'required',
        pullApprovalQuorum: 1,
        pullApprovalApprovers: ['root@platform', 'bob@platform'],
        pullApprovalTtlMs: 60_000,
      },
      'root@platform',
    );
    assert.equal(register.status, 200, register.text);

    const first = await call(
      local.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders', reason: 'rotate values' },
      'bob@platform',
    );
    assert.equal(first.status, 202, first.text);
    const second = await call(
      local.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      'bob@platform',
    );
    assert.equal(second.status, 202, second.text);
    const rejectSecond = await call(
      local.base,
      'POST',
      '/control/pull-approvals/dvspull-2/reject',
      { reason: 'not needed' },
      'bob@platform',
    );
    assert.equal(rejectSecond.status, 200, rejectSecond.text);

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    await page.goto(`${local.base}/workbench/ui/`, { waitUntil: 'load' });
    await page.waitForSelector('#dvs-status[data-state="ready"]');
    await page.waitForSelector('#dvs-connectors-body tr');
    await page.waitForSelector('#dvs-approvals-body tr');

    assert.equal(await page.locator('#dvs-refresh-state').textContent(), 'Ready');
    assert.deepEqual(
      await page.locator('#dvs-connectors thead th').allTextContents(),
      [
        'Connector',
        'Kind',
        'Location',
        'Credentials',
        'Priority',
        'Pull approval',
        'Policy',
        'Capabilities',
      ],
    );
    assert.deepEqual(
      await page.locator('#dvs-approvals thead th').allTextContents(),
      [
        'Approval',
        'Connector',
        'Kind',
        'Table',
        'State',
        'Requested by',
        'Requested at',
        'Expires at',
        'Approvals',
        'Decided by',
        'Outcome',
        'History',
        'Actions',
      ],
    );
    assert.equal(await page.locator('#dvs-connectors-body tr').count(), 1);
    assert.deepEqual(
      await page.locator('#dvs-connectors-body tr').nth(0).locator('td').allTextContents(),
      [
        'peer-orders',
        'novadb',
        '[redacted]',
        '[redacted]',
        '100',
        'required',
        'quorum 1, approvers 2, ttl 60000ms',
        'read',
      ],
    );

    assert.equal(await page.locator('#dvs-approvals-body tr').count(), 2);
    const rejectedRow = page.locator('#dvs-approvals-body tr').nth(0);
    assert.equal(await rejectedRow.getAttribute('data-approval-state'), 'rejected');
    const rejectedCells = await rejectedRow.locator('td').allTextContents();
    assert.equal(rejectedCells[0], 'dvspull-2');
    assert.equal(rejectedCells[1], 'peer-orders');
    assert.equal(rejectedCells[2], 'novadb');
    assert.equal(rejectedCells[3], 'orders');
    assert.equal(rejectedCells[4], 'rejected');
    assert.equal(rejectedCells[5], 'bob@platform');
    assert.match(rejectedCells[6] ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(rejectedCells[7] ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.ok((rejectedCells[7] ?? '') > (rejectedCells[6] ?? ''));
    assert.equal(rejectedCells[8], '0/1');
    assert.equal(rejectedCells[9], 'bob@platform');
    assert.equal(rejectedCells[10], 'not needed');
    assert.match(
      rejectedCells[11] ?? '',
      /^requested \S+ bob@platform \| rejected \S+ bob@platform \(not needed\)$/,
    );
    assert.equal(rejectedCells[12], '-');
    assert.equal(await rejectedRow.locator('button').count(), 0);

    const pendingRow = page.locator('#dvs-approvals-body tr').nth(1);
    assert.equal(await pendingRow.getAttribute('data-approval-state'), 'pending');
    const pendingCells = await pendingRow.locator('td').allTextContents();
    assert.equal(pendingCells[0], 'dvspull-1');
    assert.equal(pendingCells[4], 'pending');
    assert.equal(pendingCells[5], 'bob@platform');
    assert.equal(pendingCells[8], '0/1');
    assert.equal(pendingCells[9], '-');
    assert.equal(pendingCells[10], 'rotate values');
    assert.match(pendingCells[11] ?? '', /^requested \S+ bob@platform \(rotate values\)$/);
    assert.equal(pendingCells[12], 'ApproveReject');
    assert.equal(await pendingRow.locator('button').count(), 2);
    assert.equal(
      await pendingRow.locator('button[data-dvs-decision="approve"]').getAttribute('aria-label'),
      'Approve DVS pull approval dvspull-1',
    );

    assert.equal(
      await page.locator('#dvs-summary').textContent(),
      'Connectors 1 | pull approvals 2 (pending 1, approved 0, rejected 1, withdrawn 0, consumed 0, expired 0)',
    );
    assert.match(
      (await page.locator('#dvs-audit').textContent()) ?? '',
      /^Pull approval audit: 3 entries \| head #3 [0-9a-f]{12} \| chain verified$/,
    );
    assert.match(
      (await page.locator('#dvs-connector-audit').textContent()) ?? '',
      /^Connector audit: 1 entries \| head #1 [0-9a-f]{12} \| chain verified$/,
    );
    assert.equal(
      await page.locator('#dvs-usage').textContent(),
      'Data plane: 0 pulls, 0 refusals across 0 connectors | 0 of 0 decisions shown',
    );
    assert.deepEqual(await page.locator('#dvs-usage-table thead th').allTextContents(), [
      'Connector',
      'Pulls',
      'Refusals',
      'Last decision',
    ]);
    assert.equal(
      await page.locator('#dvs-usage-body').textContent(),
      'No DVS data-plane usage recorded.',
    );
    assert.deepEqual(await page.locator('#dvs-decisions thead th').allTextContents(), [
      'Decision',
      'Connector',
      'Kind',
      'Table',
      'Priority',
    ]);
    assert.equal(
      await page.locator('#dvs-decisions-body').textContent(),
      'No DVS pull decisions recorded.',
    );
    assert.deepEqual(await page.locator('#dvs-audit-history thead th').allTextContents(), [
      'Sequence',
      'Recorded at',
      'Action',
      'Connector',
      'Kind',
      'Digest',
    ]);
    assert.equal(await page.locator('#dvs-audit-history-body tr').count(), 1);
    const auditCells = await page
      .locator('#dvs-audit-history-body tr')
      .nth(0)
      .locator('td')
      .allTextContents();
    assert.equal(auditCells[0], '1');
    assert.match(auditCells[1] ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(auditCells[2], 'register');
    assert.equal(auditCells[3], 'peer-orders');
    assert.equal(auditCells[4], 'novadb');
    assert.match(auditCells[5] ?? '', /^[0-9a-f]{12}$/);
    await page.selectOption('#dvs-audit-action', 'update');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#dvs-audit-history-body')?.textContent ?? ''
      ).includes('No DVS connector audit entries.');
    });
    await page.selectOption('#dvs-audit-action', '');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#dvs-audit-history-body tr td')?.textContent ?? ''
      ) === '1';
    });
    assert.equal(await page.locator('#dvs-approval-distribution li').count(), 6);
    assert.deepEqual(
      await page.locator('#dvs-approval-distribution .dvs-distribution-count').allTextContents(),
      ['1', '0', '1', '0', '0', '0'],
    );
    assert.equal(
      await page.locator('#dvs-approval-distribution progress').nth(0).getAttribute('value'),
      '1',
    );

    await page.selectOption('#dvs-approval-state', 'rejected');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelectorAll(selector: string): { length: number } };
      };
      return scope.document.querySelectorAll('#dvs-approvals-body tr').length === 1;
    });
    assert.equal(
      await page.locator('#dvs-approvals-body tr').nth(0).getAttribute('data-approval-state'),
      'rejected',
    );
    assert.equal(
      await page.locator('#dvs-status').textContent(),
      'DVS connectors refreshed: 1 connectors, 1 pull approvals shown.',
    );
    await page.selectOption('#dvs-approval-state', '');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelectorAll(selector: string): { length: number } };
      };
      return scope.document.querySelectorAll('#dvs-approvals-body tr').length === 2;
    });

    await page.fill('#dvs-decision-reason', 'reviewed by ops');
    await page.click('button[data-dvs-approval-id="dvspull-1"][data-dvs-decision="approve"]');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#dvs-status')?.textContent ===
        'Pull approval dvspull-1 approved.'
      );
    });
    const approvedRow = page.locator('#dvs-approvals-body tr[data-approval-state="approved"]');
    assert.equal(await approvedRow.count(), 1);
    const approvedCells = await approvedRow.locator('td').allTextContents();
    assert.equal(approvedCells[0], 'dvspull-1');
    assert.equal(approvedCells[4], 'approved');
    assert.equal(approvedCells[8], '1/1: root@platform (reviewed by ops)');
    assert.equal(approvedCells[9], 'root@platform');
    assert.equal(approvedCells[10], 'reviewed by ops');
    assert.match(
      approvedCells[11] ?? '',
      /^requested \S+ bob@platform \(rotate values\) \| approved \S+ root@platform \(reviewed by ops\)$/,
    );
    assert.equal(approvedCells[12], '-');
    assert.equal(await page.inputValue('#dvs-decision-reason'), '');
    assert.match(
      (await page.locator('#dvs-audit').textContent()) ?? '',
      /^Pull approval audit: 4 entries \| head #4 [0-9a-f]{12} \| chain verified$/,
    );

    const pulled = await fetch(`${local.base}/control/connectors/peer-orders/pull`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-novadb-principal': 'bob@platform',
        'x-novadb-dvs-pull-approval': 'dvspull-1',
      },
      body: JSON.stringify({ table: 'orders' }),
    });
    const pulledText = await pulled.text();
    assert.equal(pulled.status, 200, pulledText);
    const pulledBody = JSON.parse(pulledText) as {
      results: { approvalId: string; rows: unknown[] };
    };
    assert.equal(pulledBody.results.approvalId, 'dvspull-1');
    assert.equal(pulledBody.results.rows.length, 2);

    await page.click('#dvs-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#dvs-status')?.textContent ===
        'DVS connectors refreshed: 1 connectors, 2 pull approvals shown.'
      );
    });
    const consumedRow = page.locator('#dvs-approvals-body tr[data-approval-state="consumed"]');
    assert.equal(await consumedRow.count(), 1);
    const consumedCells = await consumedRow.locator('td').allTextContents();
    assert.equal(consumedCells[0], 'dvspull-1');
    assert.equal(consumedCells[4], 'consumed');
    assert.equal(consumedCells[9], 'root@platform');
    assert.match(consumedCells[10] ?? '', /^consumed \d{4}-\d{2}-\d{2}T/);
    assert.match(
      consumedCells[11] ?? '',
      /^requested \S+ bob@platform \(rotate values\) \| approved \S+ root@platform \(reviewed by ops\) \| consumed \S+ bob@platform$/,
    );
    assert.equal(consumedCells[12], '-');
    assert.match(
      (await page.locator('#dvs-audit').textContent()) ?? '',
      /^Pull approval audit: 5 entries \| head #5 [0-9a-f]{12} \| chain verified$/,
    );
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#dvs-usage')?.textContent ===
        'Data plane: 1 pulls, 0 refusals across 1 connectors | 1 of 1 decisions shown'
      );
    });
    const usageCells = await page
      .locator('#dvs-usage-body tr')
      .nth(0)
      .locator('td')
      .allTextContents();
    assert.equal(usageCells[0], 'peer-orders');
    assert.equal(usageCells[1], '1');
    assert.equal(usageCells[2], '0');
    assert.match(usageCells[3] ?? '', /^dec-[0-9a-f]{16}$/);
    const decisionCells = await page
      .locator('#dvs-decisions-body tr')
      .nth(0)
      .locator('td')
      .allTextContents();
    assert.equal(decisionCells[0], usageCells[3]);
    assert.deepEqual(decisionCells.slice(1), ['peer-orders', 'novadb', 'orders', '100']);

    const third = await call(
      local.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      'bob@platform',
    );
    assert.equal(third.status, 202, third.text);
    await page.click('#dvs-refresh');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: { querySelectorAll(selector: string): { length: number } };
      };
      return scope.document.querySelectorAll('#dvs-approvals-body tr').length === 3;
    });
    await page.fill('#dvs-decision-reason', 'not needed now');
    await page.click('button[data-dvs-approval-id="dvspull-3"][data-dvs-decision="reject"]');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#dvs-status')?.textContent ===
        'Pull approval dvspull-3 rejected.'
      );
    });
    assert.equal(
      await page.locator('#dvs-summary').textContent(),
      'Connectors 1 | pull approvals 3 (pending 0, approved 0, rejected 2, withdrawn 0, consumed 1, expired 0)',
    );
    assert.deepEqual(
      await page.locator('#dvs-approval-distribution .dvs-distribution-count').allTextContents(),
      ['0', '0', '2', '0', '1', '0'],
    );
    const rejectedThird = page.locator('#dvs-approvals-body tr[data-approval-state="rejected"]').nth(0);
    const rejectedThirdCells = await rejectedThird.locator('td').allTextContents();
    assert.equal(rejectedThirdCells[0], 'dvspull-3');
    assert.equal(rejectedThirdCells[9], 'root@platform');
    assert.equal(rejectedThirdCells[10], 'not needed now');
    assert.equal(rejectedThirdCells[12], '-');
    assert.match(
      (await page.locator('#dvs-audit').textContent()) ?? '',
      /^Pull approval audit: 7 entries \| head #7 [0-9a-f]{12} \| chain verified$/,
    );

    const fourth = await call(
      local.base,
      'POST',
      '/control/connectors/peer-orders/pull',
      { table: 'orders' },
      'bob@platform',
    );
    assert.equal(fourth.status, 202, fourth.text);
    await page.waitForFunction(
      () => {
        const scope = globalThis as unknown as {
          document: { querySelectorAll(selector: string): { length: number } };
        };
        return scope.document.querySelectorAll('#dvs-approvals-body tr').length === 4;
      },
      undefined,
      { timeout: 12_000 },
    );

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);
  } finally {
    await browser.close();
    await local.close();
    await peer.close();
  }
});
