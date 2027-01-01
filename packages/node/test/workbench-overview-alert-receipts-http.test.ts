import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseWorkbenchOverviewAlertReceiptInput,
  workbenchOverviewAlertReceiptSignature,
  type WorkbenchOverviewAlertReceipt,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE } from '../src/http/workbench-overview-alert-receipts.ts';

interface Reply {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown>;
}

async function startServer(
  dir: string,
  options: Parameters<typeof createNovaServer>[1] = {},
): Promise<{ base: string; server: NovaServer }> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return { base: `http://${host}:${port}`, server };
}

async function request(
  base: string,
  method: string,
  path: string,
  input?: unknown,
): Promise<Reply> {
  const options =
    typeof input === 'object' && input !== null && ('body' in input || 'headers' in input)
      ? (input as { body?: unknown; headers?: Record<string, string> })
      : input === undefined
        ? {}
        : { body: input };
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(options.headers ?? {}),
  };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

function signedReceipt(
  secret: string,
  body: Record<string, unknown>,
  timestamp = Date.now(),
): { body: Record<string, unknown>; headers: Record<string, string> } {
  const input = parseWorkbenchOverviewAlertReceiptInput(body);
  return {
    body,
    headers: {
      'x-nova-alert-receipt-timestamp': String(timestamp),
      'x-nova-alert-receipt-signature':
        workbenchOverviewAlertReceiptSignature(secret, input, timestamp),
    },
  };
}

const INITIAL_SECRET = 'whsec_http_initial';

function notifyOptions() {
  return {
    receivers: [{ name: 'oncall', url: 'http://127.0.0.1:9/hook', secret: INITIAL_SECRET }],
  };
}

test('signed delivery receipts authenticate through rotations, audit and survive restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipts-http-'));
  let server = await startServer(dir, { overviewAlertNotify: notifyOptions() });
  try {
    const empty = await request(server.base, 'GET', '/workbench/overview/alerts/receipts');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.results, []);

    const acknowledged = signedReceipt(INITIAL_SECRET, {
      deliveryId: 'd1',
      receiver: 'oncall',
      status: 'acknowledged',
      actor: 'pager@ext',
      note: 'taken by the oncall rotation',
    });
    const created = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      acknowledged,
    );
    assert.equal(created.status, 201);
    const createdResults = created.body.results as {
      receipt: WorkbenchOverviewAlertReceipt;
      duplicate: boolean;
    };
    assert.equal(createdResults.duplicate, false);
    assert.equal(createdResults.receipt.sequence, 1);
    assert.equal(createdResults.receipt.deliveryId, 'd1');
    assert.equal(createdResults.receipt.status, 'acknowledged');
    assert.equal(createdResults.receipt.actor, 'pager@ext');
    assert.match(createdResults.receipt.receivedAt, /^\d{4}-\d{2}-\d{2}T/);

    const duplicateBody = {
      deliveryId: 'd1',
      receiver: 'oncall',
      status: 'acknowledged',
      actor: 'pager@ext',
    };
    const duplicate = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, duplicateBody),
    );
    assert.equal(duplicate.status, 200);
    const duplicateResults = duplicate.body.results as {
      receipt: WorkbenchOverviewAlertReceipt;
      duplicate: boolean;
    };
    assert.equal(duplicateResults.duplicate, true);
    assert.equal(duplicateResults.receipt.sequence, 1);

    const resolved = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, {
        deliveryId: 'd1',
        receiver: 'oncall',
        status: 'resolved',
        actor: 'pager@ext',
        note: 'recovered',
      }),
    );
    assert.equal(resolved.status, 201);
    assert.equal(
      (resolved.body.results as { receipt: WorkbenchOverviewAlertReceipt }).receipt.status,
      'resolved',
    );

    const rotated = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receivers/oncall/rotate-secret',
      {},
    );
    assert.equal(rotated.status, 200);
    const rotatedSecret = (rotated.body.results as { secret: string }).secret;
    assert.notEqual(rotatedSecret, INITIAL_SECRET);

    const previousSecretReceipt = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, {
        deliveryId: 'd2',
        receiver: 'oncall',
        status: 'acknowledged',
      }),
    );
    assert.equal(previousSecretReceipt.status, 201);
    assert.equal(
      (previousSecretReceipt.body.results as { receipt: WorkbenchOverviewAlertReceipt }).receipt
        .actor,
      '',
    );

    const rotatedReceipt = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(rotatedSecret, {
        deliveryId: 'd3',
        receiver: 'oncall',
        status: 'rejected',
        actor: 'pager@ext',
        note: 'unroutable page',
      }),
    );
    assert.equal(rotatedReceipt.status, 201);

    const listed = await request(server.base, 'GET', '/workbench/overview/alerts/receipts');
    assert.equal(listed.status, 200);
    const receipts = listed.body.results as WorkbenchOverviewAlertReceipt[];
    assert.deepEqual(
      receipts.map((receipt) => [receipt.deliveryId, receipt.status, receipt.sequence]),
      [
        ['d3', 'rejected', 4],
        ['d2', 'acknowledged', 3],
        ['d1', 'resolved', 2],
      ],
    );

    const audit = await request(
      server.base,
      'GET',
      '/workbench/overview/alerts/audit?action=receipt.recorded&limit=10',
    );
    assert.equal(audit.status, 200);
    const auditPage = audit.body.results as {
      events: Array<{
        action: string;
        receiver: string;
        format: string;
        actor: string;
        receiptStatus: string | null;
      }>;
      matched: number;
      total: number;
    };
    assert.equal(auditPage.matched, 4);
    assert.deepEqual(
      auditPage.events.map((event) => [event.receiver, event.actor, event.receiptStatus]),
      [
        ['oncall', 'pager@ext', 'rejected'],
        ['oncall', 'receipt:oncall', 'acknowledged'],
        ['oncall', 'pager@ext', 'resolved'],
        ['oncall', 'pager@ext', 'acknowledged'],
      ],
    );
    for (const event of auditPage.events) {
      assert.equal(event.action, 'receipt.recorded');
      assert.equal(event.format, 'json');
    }
    assert.equal(audit.text.includes(INITIAL_SECRET), false);
    assert.equal(audit.text.includes(rotatedSecret), false);

    const persisted = JSON.parse(
      readFileSync(join(dir, WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE), 'utf8'),
    ) as { schema: number; sequence: number; receipts: WorkbenchOverviewAlertReceipt[] };
    assert.equal(persisted.schema, 1);
    assert.equal(persisted.sequence, 4);
    assert.equal(persisted.receipts.length, 3);

    await server.server.close();
    server = await startServer(dir, { overviewAlertNotify: notifyOptions() });
    const restored = await request(server.base, 'GET', '/workbench/overview/alerts/receipts');
    assert.equal(restored.status, 200);
    assert.deepEqual(restored.body.results, receipts);
    const restoredAudit = await request(
      server.base,
      'GET',
      '/workbench/overview/alerts/audit?action=receipt.recorded',
    );
    assert.equal((restoredAudit.body.results as { matched: number }).matched, 4);
  } finally {
    await server.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipt route rejects unsigned, stale, malformed and conflicting requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipts-errors-'));
  const server = await startServer(dir, { overviewAlertNotify: notifyOptions() });
  try {
    const body = {
      deliveryId: 'd1',
      receiver: 'oncall',
      status: 'acknowledged',
      actor: 'pager@ext',
    };
    const unsigned = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      { body },
    );
    assert.equal(unsigned.status, 401);
    assert.equal(unsigned.body.code, 'E_UNAUTHORIZED');

    const wrongSecret = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt('whsec_other', body),
    );
    assert.equal(wrongSecret.status, 401);
    assert.equal(wrongSecret.body.code, 'E_UNAUTHORIZED');

    const stale = signedReceipt(INITIAL_SECRET, body, Date.now() - 600_000);
    const staleReply = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      stale,
    );
    assert.equal(staleReply.status, 401);
    assert.equal(staleReply.body.code, 'E_UNAUTHORIZED');

    const tampered = signedReceipt(INITIAL_SECRET, body);
    const tamperedReply = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      {
        body: { ...body, status: 'resolved' },
        headers: tampered.headers,
      },
    );
    assert.equal(tamperedReply.status, 401);
    assert.equal(tamperedReply.body.code, 'E_UNAUTHORIZED');

    const unknownReceiver = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, { ...body, receiver: 'missing' }),
    );
    assert.equal(unknownReceiver.status, 401);
    assert.equal(unknownReceiver.body.code, 'E_UNAUTHORIZED');

    const malformed = await request(server.base, 'POST', '/workbench/overview/alerts/receipts', {
      body: { ...body, deliveryId: 'bad' },
      headers: {
        'x-nova-alert-receipt-timestamp': String(Date.now()),
        'x-nova-alert-receipt-signature': 'sha256=abc',
      },
    });
    assert.equal(malformed.status, 422);
    assert.equal(malformed.body.code, 'E_VIEW_BAD_INPUT');

    const accepted = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, body),
    );
    assert.equal(accepted.status, 201);
    const resolved = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, { ...body, status: 'resolved' }),
    );
    assert.equal(resolved.status, 201);
    const conflict = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, { ...body, status: 'acknowledged' }),
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'E_VIEW_CONFLICT');

    const query = await request(
      server.base,
      'POST',
      '/workbench/overview/alerts/receipts?force=1',
      signedReceipt(INITIAL_SECRET, body),
    );
    assert.equal(query.status, 400);

    const listed = await request(server.base, 'GET', '/workbench/overview/alerts/receipts');
    assert.equal((listed.body.results as WorkbenchOverviewAlertReceipt[]).length, 1);
    assert.equal(
      (listed.body.results as WorkbenchOverviewAlertReceipt[])[0]?.status,
      'resolved',
    );
  } finally {
    await server.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('receipts answer 422 without notifications and honour alert read roles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipts-unconfigured-'));
  const plain = await startServer(dir);
  try {
    const rejected = await request(
      plain.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, {
        deliveryId: 'd1',
        receiver: 'oncall',
        status: 'acknowledged',
      }),
    );
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.code, 'E_VIEW_BAD_INPUT');
    const listed = await request(plain.base, 'GET', '/workbench/overview/alerts/receipts');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.results, null);
  } finally {
    await plain.server.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const guardedDir = mkdtempSync(join(tmpdir(), 'novadb-alert-receipts-roles-'));
  const guarded = await startServer(guardedDir, {
    overviewAlertNotify: notifyOptions(),
    overviewAlertReadRoles: ['alert-viewer'],
  });
  try {
    const unread = await request(guarded.base, 'GET', '/workbench/overview/alerts/receipts');
    assert.equal(unread.status, 403);
    assert.equal(unread.body.code, 'E_VIEW_FORBIDDEN');
    const readable = await request(guarded.base, 'GET', '/workbench/overview/alerts/receipts', {
      headers: { 'x-novadb-roles': 'alert-viewer' },
    });
    assert.equal(readable.status, 200);
    assert.deepEqual(readable.body.results, []);
    const signed = await request(
      guarded.base,
      'POST',
      '/workbench/overview/alerts/receipts',
      signedReceipt(INITIAL_SECRET, {
        deliveryId: 'd1',
        receiver: 'oncall',
        status: 'acknowledged',
      }),
    );
    assert.equal(signed.status, 201);
    const readableAfter = await request(guarded.base, 'GET', '/workbench/overview/alerts/receipts', {
      headers: { 'x-novadb-roles': 'alert-viewer' },
    });
    assert.equal((readableAfter.body.results as WorkbenchOverviewAlertReceipt[]).length, 1);
  } finally {
    await guarded.server.close();
    rmSync(guardedDir, { recursive: true, force: true });
  }
});
