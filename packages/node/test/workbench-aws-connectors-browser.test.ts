import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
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

interface ProtocolServer {
  base: string;
  requests: Array<{ method: string; path: string; authorization: string; body: string }>;
  close(): Promise<void>;
}

async function startProtocolServer(): Promise<ProtocolServer> {
  const requests: ProtocolServer['requests'] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      requests.push({
        method: req.method ?? '',
        path,
        authorization: String(req.headers['authorization'] ?? ''),
        body,
      });
      if (req.method === 'PUT') {
        res.writeHead(200, { etag: '"etag-put"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain', etag: '"etag-get"' });
      res.end('value');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

async function startServer(awsEndpoint: string): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-browser-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    aws: {
      region: 'us-east-1',
      endpoint: awsEndpoint,
      requestTimeoutMs: 2000,
      pushApprovalGroups: [
        { name: 'release-approvers', members: ['root@platform', 'bob@platform'] },
      ],
    },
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

test('workbench aws connector panel renders connectors, approvals, filters and decisions', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIABROWSER';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'browser-secret';
  const protocol = await startProtocolServer();
  let ts: TestServer | null = null;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    ts = await startServer(protocol.base);
    const register = await fetch(`${ts.base}/admin/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'orders-bucket',
        kind: 's3',
        location: 's3://orders-bucket',
        approval: 'required',
        approvalQuorum: 1,
        approvalApprovers: ['root@platform', 'bob@platform'],
        approvalGroups: ['release-approvers'],
        approvalTtlMs: 600000,
      }),
    });
    assert.equal(register.status, 200, await register.text());

    const first = await push(
      ts.base,
      'orders-bucket',
      [{ key: 'kv/a', body: 'alpha' }],
      'rotate values',
    );
    assert.equal(first.status, 202, first.text);
    const second = await push(ts.base, 'orders-bucket', [
      { key: 'kv/b', body: 'beta' },
      { key: 'kv/c', body: 'gamma' },
    ]);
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
    await page.waitForSelector('#aws-live-state[data-state="live"]');
    await page.waitForSelector('#aws-connectors-body tr');
    await page.waitForSelector('#aws-approvals-body tr');

    assert.equal(await page.locator('#aws-live-state').textContent(), 'Live');
    assert.equal(await page.locator('#aws-approval-state option[value="expired"]').count(), 1);
    assert.deepEqual(
      await page.locator('#aws-connectors thead th').allTextContents(),
      [
        'Connector',
        'Kind',
        'Location',
        'Credentials',
        'Priority',
        'Approval',
        'Policy',
        'Capabilities',
      ],
    );
    assert.deepEqual(
      await page.locator('#aws-approvals thead th').allTextContents(),
      [
        'Approval',
        'Connector',
        'Kind',
        'State',
        'Items',
        'Requested by',
        'Requested at',
        'Expires at',
        'Approvals',
        'Groups',
        'Decided by',
        'Outcome',
        'History',
        'Actions',
      ],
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
        'quorum 1, approvers 2, groups release-approvers, ttl 600000ms',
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
    assert.match(firstCells[7] ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.ok((firstCells[7] ?? '') > (firstCells[6] ?? ''));
    assert.equal(firstCells[8], '0/1');
    assert.equal(firstCells[9], 'release-approvers');
    assert.equal(firstCells[10], 'bob@platform');
    assert.equal(firstCells[11], 'not needed');
    assert.match(firstCells[12] ?? '', /^requested \S+ bob@platform \| rejected \S+ bob@platform \(not needed\)$/);
    assert.equal(firstCells[13], '-');
    assert.equal(await firstRow.locator('button').count(), 0);
    const secondRow = page.locator('#aws-approvals-body tr').nth(1);
    assert.equal(await secondRow.getAttribute('data-approval-state'), 'pending');
    const secondCells = await secondRow.locator('td').allTextContents();
    assert.equal(secondCells[3], 'pending');
    assert.equal(secondCells[4], '1');
    assert.equal(secondCells[8], '0/1');
    assert.equal(secondCells[9], 'release-approvers');
    assert.equal(secondCells[10], '-');
    assert.equal(secondCells[11], 'rotate values');
    assert.match(secondCells[12] ?? '', /^requested \S+ bob@platform \(rotate values\)$/);
    assert.equal(secondCells[13], 'ApproveReject');
    assert.equal(await secondRow.locator('button').count(), 2);
    assert.equal(
      await secondRow.locator('button[data-aws-decision="approve"]').getAttribute('aria-label'),
      'Approve AWS push approval awspush-1',
    );

    assert.equal(
      await page.locator('#aws-summary').textContent(),
      'Connectors 1 | push approvals 2 (pending 1, approved 0, completed 0, failed 0, rejected 1, expired 0)',
    );
    assert.match(
      (await page.locator('#aws-audit').textContent()) ?? '',
      /^Audit: 3 entries \| head #3 [0-9a-f]{12} \| chain verified$/,
    );
    assert.match(
      (await page.locator('#aws-connector-audit').textContent()) ?? '',
      /^Connector audit: 1 entries \| head #1 [0-9a-f]{12} \| chain verified$/,
    );
    assert.deepEqual(await page.locator('#aws-audit-history thead th').allTextContents(), [
      'Sequence',
      'Recorded at',
      'Action',
      'Connector',
      'Kind',
      'Digest',
    ]);
    assert.equal(await page.locator('#aws-audit-history-body tr').count(), 1);
    const auditCells = await page
      .locator('#aws-audit-history-body tr')
      .nth(0)
      .locator('td')
      .allTextContents();
    assert.equal(auditCells[0], '1');
    assert.match(auditCells[1] ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(auditCells[2], 'register');
    assert.equal(auditCells[3], 'orders-bucket');
    assert.equal(auditCells[4], 's3');
    assert.match(auditCells[5] ?? '', /^[0-9a-f]{12}$/);
    await page.selectOption('#aws-audit-action', 'update');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#aws-audit-history-body')?.textContent ?? ''
      ).includes('No AWS connector audit entries.');
    });
    await page.selectOption('#aws-audit-action', '');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#aws-audit-history-body tr td')?.textContent ?? ''
      ) === '1';
    });
    assert.equal(await page.locator('#aws-approval-distribution li').count(), 6);
    assert.deepEqual(
      await page.locator('#aws-approval-distribution .aws-distribution-count').allTextContents(),
      ['1', '0', '0', '0', '1', '0'],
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

    const third = await push(ts.base, 'orders-bucket', [{ key: 'kv/d', body: 'delta' }]);
    assert.equal(third.status, 202, third.text);
    // The open live stream pushes the change; no refresh click is issued.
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
        ) &&
        (scope.document.querySelector('#aws-audit')?.textContent ?? '').includes(
          'Audit: 4 entries',
        )
      );
    });
    assert.equal(
      await page.locator('#aws-summary').textContent(),
      'Connectors 1 | push approvals 3 (pending 2, approved 0, completed 0, failed 0, rejected 1, expired 0)',
    );
    assert.match(
      (await page.locator('#aws-audit').textContent()) ?? '',
      /^Audit: 4 entries \| head #4 [0-9a-f]{12} \| chain verified$/,
    );
    assert.equal(await page.locator('#aws-approvals-body tr').nth(0).getAttribute('data-approval-state'), 'pending');

    await page.fill('#aws-decision-reason', 'reviewed by ops');
    await page.click('button[data-aws-approval-id="awspush-1"][data-aws-decision="approve"]');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null; dataset: Record<string, string> } | null;
        };
      };
      return (
        scope.document.querySelector('#aws-status')?.textContent ===
        'Push approval awspush-1 approved.'
      );
    });
    const approvedRow = page.locator('#aws-approvals-body tr[data-approval-state="completed"]');
    assert.equal(await approvedRow.count(), 1);
    const approvedCells = await approvedRow.locator('td').allTextContents();
    assert.equal(approvedCells[0], 'awspush-1');
    assert.equal(approvedCells[3], 'completed');
    assert.equal(approvedCells[8], '1/1: root@platform (reviewed by ops)');
    assert.equal(approvedCells[9], 'release-approvers');
    assert.equal(approvedCells[10], 'root@platform');
    assert.equal(approvedCells[11], 'applied 1');
    assert.match(
      approvedCells[12] ?? '',
      /^requested \S+ bob@platform \(rotate values\) \| approved \S+ root@platform \(reviewed by ops\) \| completed \S+ root@platform$/,
    );
    assert.equal(approvedCells[13], '-');
    assert.match(
      (await page.locator('#aws-audit').textContent()) ?? '',
      /^Audit: 6 entries \| head #6 [0-9a-f]{12} \| chain verified$/,
    );
    assert.equal(await page.inputValue('#aws-decision-reason'), '');
    assert.equal(protocol.requests.length, 1);
    assert.equal(protocol.requests[0]?.method, 'PUT');
    assert.equal(protocol.requests[0]?.path, '/orders-bucket/kv/a');
    assert.equal(protocol.requests[0]?.body, 'alpha');
    assert.match(
      protocol.requests[0]?.authorization ?? '',
      /^AWS4-HMAC-SHA256 Credential=AKIABROWSER\//,
    );

    await page.fill('#aws-decision-reason', 'not needed now');
    await page.click('button[data-aws-approval-id="awspush-3"][data-aws-decision="reject"]');
    await page.waitForFunction(() => {
      const scope = globalThis as unknown as {
        document: {
          querySelector(selector: string): { textContent: string | null } | null;
        };
      };
      return (
        scope.document.querySelector('#aws-status')?.textContent ===
        'Push approval awspush-3 rejected.'
      );
    });
    assert.equal(
      await page.locator('#aws-summary').textContent(),
      'Connectors 1 | push approvals 3 (pending 0, approved 0, completed 1, failed 0, rejected 2, expired 0)',
    );
    assert.deepEqual(
      await page.locator('#aws-approval-distribution .aws-distribution-count').allTextContents(),
      ['0', '0', '1', '0', '2', '0'],
    );
    const rejectedNewRow = page.locator(
      '#aws-approvals-body tr[data-approval-state="rejected"]',
    );
    assert.equal(await rejectedNewRow.count(), 2);
    const rejectedNewCells = await rejectedNewRow.nth(0).locator('td').allTextContents();
    assert.equal(rejectedNewCells[0], 'awspush-3');
    assert.equal(rejectedNewCells[3], 'rejected');
    assert.equal(rejectedNewCells[8], '0/1');
    assert.equal(rejectedNewCells[9], 'release-approvers');
    assert.equal(rejectedNewCells[10], 'root@platform');
    assert.equal(rejectedNewCells[11], 'not needed now');
    assert.match(
      rejectedNewCells[12] ?? '',
      /^requested \S+ bob@platform \| rejected \S+ root@platform \(not needed now\)$/,
    );
    assert.equal(rejectedNewCells[13], '-');
    assert.match(
      (await page.locator('#aws-audit').textContent()) ?? '',
      /^Audit: 7 entries \| head #7 [0-9a-f]{12} \| chain verified$/,
    );
    assert.equal(protocol.requests.length, 1);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(await runAxe(page), []);
  } finally {
    await browser.close();
    if (ts !== null) await ts.close();
    await protocol.close();
    if (savedId === undefined) delete process.env['AWS_ACCESS_KEY_ID'];
    else process.env['AWS_ACCESS_KEY_ID'] = savedId;
    if (savedSecret === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
    else process.env['AWS_SECRET_ACCESS_KEY'] = savedSecret;
  }
});

test('workbench aws live stream reconnects with the Last-Event-ID of the last seen frame', async () => {
  const savedId = process.env['AWS_ACCESS_KEY_ID'];
  const savedSecret = process.env['AWS_SECRET_ACCESS_KEY'];
  process.env['AWS_ACCESS_KEY_ID'] = 'AKIARESUME';
  process.env['AWS_SECRET_ACCESS_KEY'] = 'resume-secret';
  const protocol = await startProtocolServer();
  let ts: TestServer | null = null;
  const browser = await chromium.launch({
    executablePath: resolveBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    ts = await startServer(protocol.base);
    const page = await browser.newPage();
    const seen: Array<string | undefined> = [];
    const digest = '0123456789abcdef';
    await page.route('**/workbench/aws/connectors/stream*', async (route) => {
      seen.push(route.request().headers()['last-event-id']);
      if (seen.length === 1) {
        await route.fulfill({
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
          },
          body: `id: ${digest}\nevent: ready\ndata: {"digest":"${digest}"}\n\n`,
        });
        return;
      }
      await route.fulfill({
        status: 503,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'E_TEST_END' }),
      });
    });
    await page.goto(`${ts.base}/workbench/ui/`, { waitUntil: 'load' });
    const started = Date.now();
    while (seen.length < 2) {
      if (Date.now() - started > 5000) {
        throw new Error(`stream resume was not observed: ${JSON.stringify(seen)}`);
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    assert.equal(seen[0], undefined);
    assert.equal(seen[1], digest);
    process.env['AWS_ACCESS_KEY_ID'] = savedId;
    process.env['AWS_SECRET_ACCESS_KEY'] = savedSecret;
  } finally {
    await browser.close();
    if (ts !== null) await ts.close();
    await protocol.close();
  }
});
