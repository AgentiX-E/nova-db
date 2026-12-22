import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
  text: string;
}

async function start(extensions?: Record<string, boolean>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-ext-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(extensions === undefined ? {} : { extensions }),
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

async function call(base: string, method: string, path: string, body?: unknown): Promise<HttpResult> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = null;
    }
  }
  return { status: response.status, headers: response.headers, json, text };
}

function capabilitiesOf(result: HttpResult): readonly string[] {
  const results = result.json?.['results'] as Record<string, unknown>;
  const capabilities = results['capabilities'];
  assert.ok(Array.isArray(capabilities));
  return capabilities as string[];
}

test('extension capability switches expose or remove the Workbench and AI endpoints', async () => {
  const enabled = await start();
  try {
    const caps = capabilitiesOf(await call(enabled.base, 'GET', '/capabilities'));
    assert.equal(caps.includes('workbench'), true);
    assert.equal(caps.includes('ai'), true);
    const workbench = await call(enabled.base, 'GET', '/workbench/capabilities');
    assert.equal(workbench.status, 200);
    const asset = await call(enabled.base, 'GET', '/workbench/ui');
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') ?? '', /text\/html/);
    const models = await call(enabled.base, 'GET', '/v1/models');
    assert.equal(models.status, 200);
  } finally {
    await enabled.close();
  }

  const disabled = await start({ workbench: false, ai: false });
  try {
    const caps = capabilitiesOf(await call(disabled.base, 'GET', '/capabilities'));
    assert.equal(caps.includes('workbench'), false);
    assert.equal(caps.includes('ai'), false);

    const workbench = await call(disabled.base, 'GET', '/workbench/capabilities');
    assert.equal(workbench.status, 404);
    assert.equal(workbench.json?.['code'], 'E_NOT_FOUND');

    const asset = await call(disabled.base, 'GET', '/workbench/ui');
    assert.equal(asset.status, 404);

    const chat = await call(disabled.base, 'POST', '/llm/chat', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(chat.status, 404);

    const embedding = await call(disabled.base, 'POST', '/embedding/embed', { input: 'x' });
    assert.equal(embedding.status, 404);

    const models = await call(disabled.base, 'GET', '/v1/models');
    assert.equal(models.status, 404);
  } finally {
    await disabled.close();
  }
});
