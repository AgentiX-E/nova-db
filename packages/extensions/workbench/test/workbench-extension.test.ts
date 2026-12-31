import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  NovaError,
  UI_ASSET_PATHS,
  WORKBENCH_CAPABILITIES,
  WORKBENCH_CAPABILITY,
  createWorkbenchGateway,
  isExtensionErrorCode,
  isWorkbenchCapability,
  planWorkbenchSpawns,
  type WorkbenchGatewayHost,
  type WorkbenchHttpReply,
} from '../src/index.ts';
import { isPlainObject } from '../src/support/primitives.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');

interface PackageManifest {
  readonly name: string;
  readonly bin?: Record<string, string>;
  readonly exports?: Record<string, unknown>;
  readonly dependencies?: Record<string, string>;
  readonly files?: string[];
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 0, maxSamples: 120, persistence: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

test('Workbench extension manifest matches the documented delivery unit', () => {
  const manifest = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as PackageManifest;
  assert.equal(manifest.name, '@agentix-e/novadb-extension-workbench');
  assert.deepEqual(manifest.bin, { 'workbench-gateway': './bin/workbench-gateway.mjs' });
  assert.deepEqual(Object.keys(manifest.exports ?? {}).sort(), ['.', './ui', './ui/*']);
  assert.equal(manifest.exports?.['./ui'], './ui/index.html');
  assert.equal(manifest.exports?.['./ui/*'], './ui/*');
  assert.equal(manifest.dependencies?.['@agentix-e/db-node'], '3.3.0');
  assert.equal(manifest.dependencies?.['@agentix-e/novadb-specs'], 'workspace:*');
  for (const chart of ['core', 'openui', 'spec']) {
    assert.equal(manifest.dependencies?.[`@agentix-e/nl2charts-${chart}`], '1.1.1');
  }
  assert.equal('@agentix-e/novadb-node' in (manifest.dependencies ?? {}), false);
  assert.equal('@agentix-e/novadb-extension-ai' in (manifest.dependencies ?? {}), false);
  for (const asset of ['app.mjs', 'chart-shape.mjs', 'index.html', 'renderers.mjs', 'style.css']) {
    assert.equal(existsSync(join(pkgRoot, 'ui', asset)), true, asset);
  }
  assert.equal(existsSync(join(pkgRoot, 'bin', 'workbench-gateway.mjs')), true);
});

test('Workbench extension sources never import the node package or sibling extensions', () => {
  const imports: string[] = [];
  for (const file of sourceFiles(join(pkgRoot, 'src'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/from\s+'([^']+)'/g)) {
      const specifier = match[1];
      if (specifier !== undefined) imports.push(specifier);
    }
  }
  for (const forbidden of ['@agentix-e/novadb-node', '@agentix-e/novadb-extension-ai']) {
    assert.equal(imports.some((name) => name === forbidden || name.startsWith(`${forbidden}/`)), false, forbidden);
  }
});

test('Workbench capability closed set rejects unknown entries and collapses duplicates', () => {
  assert.equal(WORKBENCH_CAPABILITY, 'workbench');
  assert.deepEqual([...WORKBENCH_CAPABILITIES], ['workbench']);
  assert.equal(isWorkbenchCapability('workbench'), true);
  assert.equal(isWorkbenchCapability('workbench.extra'), false);
  const plan = planWorkbenchSpawns(['workbench', 'workbench']);
  assert.deepEqual(plan, [
    { capability: 'workbench', worker: 'workbench-gateway', entry: 'bin/workbench-gateway.mjs' },
  ]);
  assert.deepEqual(planWorkbenchSpawns([]), []);
  assert.throws(
    () => planWorkbenchSpawns(['other']),
    (error: unknown) => {
      assert.ok(error instanceof NovaError);
      assert.equal(error.code, 'E_VALIDATION_FAILED');
      assert.equal(error.status, 400);
      assert.deepEqual(error.context, { capability: 'other' });
      return true;
    },
  );
});

test('Workbench extension error catalogue keeps status, fallback and structured recognition', () => {
  assert.equal(isExtensionErrorCode('E_BAD_DESCRIPTOR'), true);
  assert.equal(isExtensionErrorCode('E_NOT_IN_CATALOG'), false);
  const fallback = new NovaError('E_NOT_IN_CATALOG', 'custom detail', { source: 'test' });
  assert.equal(fallback.status, 500);
  assert.equal(fallback.title, 'Internal error');
  assert.equal(fallback.retryable, true);
  const problem = fallback.toProblem();
  assert.equal(problem.type, 'urn:novadb:error:E_NOT_IN_CATALOG');
  assert.equal(problem.detail, 'custom detail');
  assert.deepEqual(problem.context, { source: 'test' });

  const bare = new NovaError('E_VIEW_NOT_FOUND');
  assert.equal(bare.message, 'View not found');
  assert.equal(bare.toProblem().detail, undefined);

  const structural = Object.assign(new Error('external'), {
    code: 'E_VIEW_NOT_FOUND',
    status: 404,
    title: 'View not found',
    retryable: false,
    toProblem: () => ({}),
  });
  assert.equal(structural instanceof NovaError, true);
  assert.equal(new Error('plain') instanceof NovaError, false);
  assert.equal(({} as unknown) instanceof NovaError, false);
  assert.equal(Object.assign(new Error('x'), { ...structural, code: 'E_UNKNOWN' }) instanceof NovaError, false);
  assert.equal(
    Object.assign(new Error('x'), {
      code: 'E_VIEW_NOT_FOUND',
      status: 404,
      title: 'View not found',
      retryable: false,
    }) instanceof NovaError,
    false,
  );
});

test('shared primitive recognises only plain JSON objects', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(new Date()), false);
  assert.equal(isPlainObject(42), false);
});

test('Workbench gateway registers routes, static assets and data-plane operations', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-gateway-'));
  try {
    const gateway = createWorkbenchGateway({ workbench: workbenchConfig(), dataDir });
    assert.equal(gateway.capability, 'workbench');
    assert.equal(gateway.service, null);
    const routes: { method: string; pattern: string; handler: (params: Record<string, string>, ctx: never) => WorkbenchHttpReply | Promise<WorkbenchHttpReply> }[] = [];
    const assets = new Map<string, () => { contentType: string; body: string; headers: Readonly<Record<string, string>> } | null>();
    const host: WorkbenchGatewayHost = {
      add(method, pattern, handler) {
        routes.push({ method, pattern, handler: handler as never });
      },
      addStaticAsset(pathname, load) {
        assets.set(pathname, load);
      },
      engine: { query: () => ({ results: { rows: [] } }) },
      lsn: () => 7,
    };
    gateway.register(host);
    assert.ok(gateway.service !== null);
    assert.equal(routes.some((route) => route.pattern === '/workbench/capabilities'), true);
    assert.equal(routes.length >= 20, true);
    assert.equal(assets.size, UI_ASSET_PATHS.length);
    for (const pathname of UI_ASSET_PATHS) {
      const load = assets.get(pathname);
      assert.ok(load !== undefined);
      const asset = load();
      assert.ok(asset !== null);
      assert.equal(asset.body.length > 0, true);
    }
    const capabilities = routes.find((route) => route.pattern === '/workbench/capabilities');
    assert.ok(capabilities !== undefined);
    const reply = capabilities.handler({}, {} as never);
    assert.equal(Promise.resolve(reply) instanceof Promise, true);
    const stream = routes.find((route) => route.pattern === '/workbench/stream');
    assert.ok(stream !== undefined);
    try {
      stream.handler(
        {},
        {
          url: new URL('http://localhost/workbench/stream?viewId=view-a&prefer=render.a11y&mode=strict'),
          headers: {},
          tenant: 'tenant-a',
          method: 'GET',
          pathname: '/workbench/stream',
          principal: 'p',
          body: undefined,
          idempotencyKey: undefined,
        } as never,
      );
    } catch (error) {
      assert.ok(error instanceof NovaError);
    }
    assert.equal(gateway.dataPlaneOperation('POST', '/workbench/charts/compile'), 'novadb.query:execute');
    assert.equal(gateway.dataPlaneOperation('GET', '/workbench'), 'novadb.view:read');
    assert.equal(gateway.dataPlaneOperation('GET', '/workbench/views'), 'novadb.view:read');
    assert.equal(gateway.dataPlaneOperation('GET', '/tables'), null);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

interface WorkerClient {
  readonly child: ChildProcessWithoutNullStreams;
  send(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  sendRaw(line: string): Promise<Record<string, unknown>>;
  close(): Promise<number | null>;
}

function startWorker(): WorkerClient {
  const child = spawn(process.execPath, [join(pkgRoot, 'bin', 'workbench-gateway.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  const queue: Record<string, unknown>[] = [];
  const waiters: ((message: Record<string, unknown>) => void)[] = [];
  let nextId = 1;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    const id = message['id'];
    if (typeof id === 'number' && pending.has(id)) {
      const resolver = pending.get(id)!;
      pending.delete(id);
      resolver(message);
      return;
    }
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter(message);
    else queue.push(message);
  });
  return {
    child,
    send(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> {
      const id = nextId;
      nextId += 1;
      return new Promise((resolvePromise) => {
        pending.set(id, resolvePromise);
        child.stdin.write(`${JSON.stringify({ id, op, ...(args === undefined ? {} : { args }) })}\n`);
      });
    },
    sendRaw(line: string): Promise<Record<string, unknown>> {
      const queued = queue.shift();
      const next = queued !== undefined
        ? Promise.resolve(queued)
        : new Promise<Record<string, unknown>>((resolvePromise) => waiters.push(resolvePromise));
      child.stdin.write(`${line}\n`);
      return next;
    },
    close(): Promise<number | null> {
      child.stdin.end();
      if (child.exitCode !== null) return Promise.resolve(child.exitCode);
      return new Promise((resolvePromise) => {
        child.once('exit', (code) => resolvePromise(code));
      });
    },
  };
}

test('workbench-gateway worker answers every documented op over stdio', async () => {
  const worker = startWorker();
  try {
    const ping = await worker.send('ping');
    assert.equal(ping['ok'], true);
    assert.deepEqual(ping['result'], { worker: 'workbench-gateway', capability: 'workbench' });

    const plan = await worker.send('spawn-plan', { capabilities: ['workbench', 'workbench'] });
    assert.equal(plan['ok'], true);
    assert.deepEqual(plan['result'], {
      spawns: [{ capability: 'workbench', worker: 'workbench-gateway', entry: 'bin/workbench-gateway.mjs' }],
    });

    const rejected = await worker.send('spawn-plan', { capabilities: ['nope'] });
    assert.equal(rejected['ok'], false);
    assert.equal((rejected['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const descriptor = await worker.send('validate-descriptor', {
      descriptor: { kind: 'mapping.table', payload: { rows: [] } },
    });
    assert.equal(descriptor['ok'], true);
    assert.equal((descriptor['result'] as Record<string, unknown>)['view'] !== undefined, true);

    const badDescriptor = await worker.send('validate-descriptor', { descriptor: { kind: 'bad' } });
    assert.equal(badDescriptor['ok'], false);
    assert.equal((badDescriptor['error'] as Record<string, unknown>)['code'], 'E_BAD_KIND');

    const contract = await worker.send('chart-contract');
    assert.equal(contract['ok'], true);
    const digest = (contract['result'] as Record<string, unknown>)['hostContractDigest'];
    assert.equal(typeof digest, 'string');
    const drifted = await worker.send('chart-contract', { pinnedDigest: 'sha256:other' });
    assert.equal(drifted['ok'], false);
    assert.equal((drifted['error'] as Record<string, unknown>)['code'], 'E_VIEW_CONTRACT_DRIFT');

    const chart = await worker.send('compile-chart', {
      input: { question: 'Revenue by region', rows: [{ region: 'East', revenue: 120 }] },
    });
    assert.equal(chart['ok'], true);
    assert.equal((chart['result'] as Record<string, unknown>)['view'] !== undefined, true);

    const catalog = await worker.send('transport-catalog');
    assert.equal(catalog['ok'], true);
    assert.equal(Array.isArray((catalog['result'] as Record<string, unknown>)['transports']), true);

    const negotiated = await worker.send('negotiate-transport', {
      requirements: { accept: ['sse'] },
      deployment: { offered: ['sse'] },
    });
    assert.equal(negotiated['ok'], true);
    assert.equal((negotiated['result'] as Record<string, unknown>)['transport'] !== undefined, true);

    const unknown = await worker.send('unknown-op');
    assert.equal(unknown['ok'], false);
    assert.equal((unknown['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const invalidArgs = await worker.send('compile-chart', { input: [] });
    assert.equal(invalidArgs['ok'], false);
    assert.equal((invalidArgs['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const malformed = await worker.sendRaw('{not json');
    assert.equal(malformed['ok'], false);
    assert.equal(malformed['id'], null);
    assert.equal((malformed['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');

    const nonObject = await worker.sendRaw('null');
    assert.equal(nonObject['ok'], false);
    assert.equal((nonObject['error'] as Record<string, unknown>)['code'], 'E_VALIDATION_FAILED');
  } finally {
    assert.equal(await worker.close(), 0);
  }
});
