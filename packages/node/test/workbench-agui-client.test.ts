import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HttpAgent,
  parseSSEStream,
  runHttpRequest,
  transformHttpEventStream,
  verifyEvents,
  type BaseEvent,
} from '@ag-ui/client';
import { EventSchema } from '@ag-ui/core/schemas';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { parseSseFrames } from '@agentix-e/novadb-extension-workbench';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

async function start(): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-agui-client-'));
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

async function post(base: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parsed = (await response.json()) as { results?: Record<string, unknown> };
  assert.ok(response.status === 200 || response.status === 201, `unexpected status ${response.status} for ${path}`);
  return parsed.results ?? {};
}

async function storeTableView(base: string): Promise<string> {
  assert.equal(
    (
      await fetch(`${base}/tables`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tableName: 'sales', key: { partitionKey: 'region' } }),
      })
    ).status,
    202,
  );
  for (const [region, revenue] of [
    ['East', 120],
    ['West', 80],
  ] as const) {
    assert.equal(
      (
        await fetch(`${base}/tables/sales/items/${region}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ region, revenue }),
        })
      ).status,
      200,
    );
  }
  const compiled = await post(base, '/workbench/charts/compile', {
    question: 'Revenue by region',
    query: { lang: 'sql', tables: ['sales'], text: 'SELECT region, revenue FROM sales' },
  });
  const view = compiled.view as { viewId: string; payload: { queryRef: string } };
  await post(base, '/workbench/views', {
    viewId: 'sales-table',
    kind: 'workbench.table',
    title: 'Sales table',
    payload: { queryRef: view.payload.queryRef, columns: ['region', 'revenue'], alt: 'Sales rows' },
  });
  return 'sales-table';
}

function collect<T>(observable: {
  subscribe(observer: {
    next?: (value: T) => void;
    error?: (error: unknown) => void;
    complete?: () => void;
  }): { unsubscribe(): void };
}): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const values: T[] = [];
    observable.subscribe({
      next: (value) => values.push(value),
      error: reject,
      complete: () => resolve(values),
    });
  });
}

class WorkbenchGetAgent extends HttpAgent {
  protected override requestInit(): RequestInit {
    return { method: 'GET', headers: this.headers };
  }
}

test('official AG-UI client consumes Workbench SSE events end-to-end', async () => {
  const ts = await start();
  try {
    const viewId = await storeTableView(ts.base);
    const url = `${ts.base}/workbench/stream?viewId=${encodeURIComponent(viewId)}`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const text = await response.text();
    const parsed = parseSseFrames(text);
    assert.deepEqual(
      parsed.map((event) => event.type),
      [
        'RUN_STARTED',
        'STEP_STARTED',
        'STATE_SNAPSHOT',
        'TEXT_MESSAGE_START',
        'TEXT_MESSAGE_CONTENT',
        'TEXT_MESSAGE_END',
        'STEP_FINISHED',
        'RUN_FINISHED',
      ],
    );
    for (const event of parsed) {
      const checked = EventSchema.safeParse(event);
      assert.ok(checked.success, `official schema rejected ${event.type}: ${JSON.stringify(checked.error?.issues)}`);
    }
    assert.equal(parsed[4]?.delta, 'Rendered workbench.table with table-board');
    assert.deepEqual(parsed[7]?.usage, []);
    assert.ok(
      parsed.every((event, index) => event.seq === index + 1),
      'sequence numbers are dense from 1',
    );

    const transformed = await collect<BaseEvent>(
      verifyEvents()(
        transformHttpEventStream(
          runHttpRequest(() =>
            Promise.resolve(
              new Response(text, {
                status: 200,
                headers: { 'content-type': 'text/event-stream; charset=utf-8' },
              }),
            ),
          ),
        ),
      ),
    );
    assert.deepEqual(
      transformed.map((event) => event.type),
      parsed.map((event) => event.type),
    );

    const agent = new WorkbenchGetAgent({ url, headers: {} });
    const seen: BaseEvent[] = [];
    const result = await agent.runAgent(
      {},
      {
        onEvent: ({ event }) => {
          seen.push(event);
        },
      },
    );
    assert.deepEqual(
      seen.map((event) => event.type),
      parsed.map((event) => event.type),
    );
    assert.deepEqual(agent.state, parsed[2]?.snapshot);
    assert.equal(agent.messages.length, 1);
    assert.equal(agent.messages[0]?.role, 'assistant');
    assert.equal(agent.messages[0]?.content, 'Rendered workbench.table with table-board');
    assert.equal(result.newMessages.length, 1);
  } finally {
    await ts.close();
  }
});

test('official AG-UI client honors Last-Event-ID resume and rejects legacy content deltas', async () => {
  const ts = await start();
  try {
    const viewId = await storeTableView(ts.base);
    const url = `${ts.base}/workbench/stream?viewId=${encodeURIComponent(viewId)}`;
    const resumed = await collect<BaseEvent>(
      parseSSEStream(
        runHttpRequest(() => fetch(url, { headers: { 'last-event-id': '4' } })),
      ),
    );
    assert.deepEqual(
      resumed.map((event) => (event as { seq?: number; type?: string }).seq),
      [5, 6, 7, 8],
    );
    assert.deepEqual(
      resumed.map((event) => event.type),
      [
        'TEXT_MESSAGE_CONTENT',
        'TEXT_MESSAGE_END',
        'STEP_FINISHED',
        'RUN_FINISHED',
      ],
    );

    const legacyFrame =
      'id: 1\nevent: TEXT_MESSAGE_CONTENT\ndata: {"type":"TEXT_MESSAGE_CONTENT","seq":1,"threadId":"t","runId":"r","messageId":"m","content":"legacy"}\n\n';
    await assert.rejects(
      collect(
        verifyEvents()(
          transformHttpEventStream(
            runHttpRequest(() =>
              Promise.resolve(
                new Response(legacyFrame, {
                  status: 200,
                  headers: { 'content-type': 'text/event-stream; charset=utf-8' },
                }),
              ),
            ),
          ),
        ),
      ),
    );
  } finally {
    await ts.close();
  }
});
