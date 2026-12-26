import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  ExtensionDownloadError,
  ExtensionLifecycleError,
  ExtensionLoadError,
  ExtensionRolloutCoordinator,
  type ExtensionDownloader,
} from '@agentix-e/db-node/extension';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_LIFECYCLE_EVENT_LIMIT,
  EXTENSION_HOST_IDENTITY,
  EXTENSION_LIFECYCLE_QUERY_KEYS,
  EXTENSION_LIFECYCLE_ROOT_DIRECTORY,
  ExtensionLifecycleSurface,
  MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT,
  parseExtensionLifecycleEventLimit,
  parseExtensionLifecycleInstallBody,
  parseExtensionLifecycleRestartBody,
  parseExtensionLifecycleRollingUpdateBody,
  parseExtensionLifecycleSettings,
  parseExtensionLifecycleVersionBody,
  translateExtensionLifecycleError,
  type ExtensionLifecycleSettings,
} from '../src/http/extension-lifecycle.ts';
import { EXTENSION_ROLLOUT_FILE } from '../src/http/extension-rollout-ledger.ts';
import {
  createNovaServer,
  type NovaServer,
  type NovaServerOptions,
} from '../src/http/server.ts';

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface SnapshotRecord {
  readonly slotId: string;
  readonly state: string;
  readonly version?: string;
  readonly activeVersion?: string;
  readonly standbyVersion?: string;
  readonly installedVersions: readonly string[];
  readonly resources: readonly {
    readonly name: string;
    readonly kind: string;
    readonly phase: string;
    readonly registeredAt: number;
  }[];
  readonly busy: boolean;
}

interface RolloutRecord {
  readonly slotId: string;
  readonly version: string;
  readonly policy: string;
  readonly phase: string;
  readonly nodes: readonly string[];
  readonly confirmed: readonly string[];
  readonly missing: readonly string[];
  readonly failed: readonly { readonly nodeId: string; readonly reason?: string }[];
  readonly ready: boolean;
  readonly reason?: string;
}

interface RolloutResultRecord {
  readonly slotId: string;
  readonly version: string;
  readonly verdict: RolloutRecord;
  readonly promoted: boolean;
  readonly snapshot: SnapshotRecord;
}

interface LifecycleStatusRecord {
  readonly nodeId: string;
  readonly slots: readonly SnapshotRecord[];
  readonly rollouts: readonly RolloutRecord[];
}

interface EventRecord {
  readonly type: string;
  readonly timestamp: number;
  readonly slotId: string;
  readonly nodeId: string;
  readonly version: string;
  readonly details: Readonly<Record<string, unknown>>;
}

interface Registry {
  readonly url: string;
  readonly requests: readonly string[];
  requireAuth(header: string): void;
  publish(
    packageName: string,
    version: string,
    files: Readonly<Record<string, string>>,
    options?: { readonly integrity?: string },
  ): void;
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

function extensionSource(version: string, failingHook?: string): string {
  const fail = (hook: string): string =>
    failingHook === hook ? "  throw new Error('hook exploded');\n" : '';
  return `const VERSION = ${JSON.stringify(version)};
export function beforeLoad(context, scope) {
${fail('beforeLoad')}  scope.resources.register({ name: 'standby-before-' + VERSION, kind: 'handle', release() {} });
}
export function load(context, scope) {
${fail('load')}  return { loaded: scope.version };
}
export function afterLoad(context, scope, loaded) {
${fail('afterLoad')}  if (loaded === undefined) throw new Error('missing loaded');
}
export function beforeStart(context, scope) {
${fail('beforeStart')}  scope.resources.register({ name: 'serving-before-' + VERSION, kind: 'pool', release() {} });
}
export function afterStart(context, scope, activation) {
${fail('afterStart')}  if (activation === undefined) throw new Error('missing activation');
}
export function activate(context) {
${fail('activate')}  return { slot: 'test', version: VERSION };
}
export function beforeStop(context, scope, activation) {
${fail('beforeStop')}
}
export function deactivate(context, activation) {
${fail('deactivate')}
}
export function afterStop(context, scope) {
${fail('afterStop')}
}
export function beforeUnload(context, scope) {
${fail('beforeUnload')}
}
export function unload(context, scope) {
${fail('unload')}
}
export function afterUnload(context, scope) {
${fail('afterUnload')}
}
`;
}

function slowLoadSource(version: string, delayMs: number): string {
  return `export function load(context, scope) {
  return new Promise((resolve) => setTimeout(() => resolve({ loaded: scope.version }), ${delayMs}));
}
export function activate(context) {
  return { slot: 'slow', version: ${JSON.stringify(version)} };
}
`;
}

function moduleWithoutActivate(): string {
  return 'export function load(context, scope) { return { loaded: scope.version }; }\n';
}

async function startRegistry(): Promise<Registry> {
  const packages = new Map<string, Map<string, { readonly tarball: Buffer; readonly integrity: string }>>();
  const tarballs = new Map<string, Buffer>();
  const requests: string[] = [];
  let expectedAuth: string | null = null;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(`${req.headers.authorization ?? '-'} ${url.pathname}`);
    if (expectedAuth !== null && req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unauthorized"}');
      return;
    }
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
    requests,
    requireAuth(header: string): void {
      expectedAuth = header;
    },
    publish(packageName, version, files, options = {}): void {
      const manifest = JSON.stringify({
        name: packageName,
        version,
        module: 'index.js',
        type: 'module',
      });
      const tarball = makeTarball({ 'package.json': manifest, ...files });
      const integrity =
        options.integrity ?? `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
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

function serverConfig(dir: string): ReturnType<typeof parseUserConfig> {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
}

async function start(options: { readonly lifecycle?: ExtensionLifecycleSettings } = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlife-'));
  const serverOptions: NovaServerOptions =
    options.lifecycle === undefined ? {} : { extensionLifecycle: options.lifecycle };
  const server = createNovaServer(serverConfig(dir), serverOptions);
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
  if (text.length > 0) json = JSON.parse(text) as Record<string, unknown>;
  return { status: response.status, json, text };
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  const body = result.json;
  assert.ok(body !== null);
  assert.equal(body['code'], code);
  assert.equal(body['status'], status);
  return body;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  const results = result.json?.['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function snapshotOf(result: HttpResult): SnapshotRecord {
  const snapshot = resultsOf(result)['snapshot'];
  assert.ok(typeof snapshot === 'object' && snapshot !== null);
  return snapshot as SnapshotRecord;
}

function rolloutOf(result: HttpResult): RolloutResultRecord {
  const rollout = resultsOf(result)['rollout'];
  assert.ok(typeof rollout === 'object' && rollout !== null);
  return rollout as RolloutResultRecord;
}

function statusOf(result: HttpResult): LifecycleStatusRecord {
  const lifecycle = resultsOf(result)['lifecycle'];
  assert.ok(typeof lifecycle === 'object' && lifecycle !== null);
  return lifecycle as LifecycleStatusRecord;
}

function eventsOf(result: HttpResult): readonly EventRecord[] {
  const events = resultsOf(result)['events'];
  assert.ok(Array.isArray(events));
  return events as readonly EventRecord[];
}

function contextOf(problem: Record<string, unknown>): Record<string, unknown> {
  const context = problem['context'];
  assert.ok(typeof context === 'object' && context !== null);
  return context as Record<string, unknown>;
}

function resourceNames(snapshot: SnapshotRecord): readonly string[] {
  return snapshot.resources.map((resource) => resource.name);
}

function assertConfigError(run: () => unknown, path: string): void {
  assert.throws(
    run,
    (error: unknown) => error instanceof ConfigError && error.path === path,
  );
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition was not met before timeout');
}

test('lifecycle settings parser validates the closed shape and materialises defaults', () => {
  assert.equal(EXTENSION_HOST_IDENTITY.name, 'novadb');
  assert.equal(typeof EXTENSION_HOST_IDENTITY.version, 'string');
  assert.equal(Object.isFrozen(EXTENSION_HOST_IDENTITY), true);
  assert.equal(EXTENSION_LIFECYCLE_ROOT_DIRECTORY, 'extensions');
  assert.equal(EXTENSION_LIFECYCLE_QUERY_KEYS.has('limit'), true);

  const minimal = parseExtensionLifecycleSettings(
    { registries: [{ url: 'https://registry.npmjs.org' }] },
    '/data/extensions',
  );
  assert.deepEqual(minimal, {
    nodeId: 'node',
    rootDirectory: '/data/extensions',
    registries: [{ url: 'https://registry.npmjs.org' }],
  });
  assert.equal(Object.isFrozen(minimal), true);
  assert.equal(Object.isFrozen(minimal.registries), true);

  const fetchImpl = async (): Promise<never> => {
    throw new Error('unused');
  };
  const coordinator = new ExtensionRolloutCoordinator();
  const downloader: ExtensionDownloader = {
    download: async () => {
      throw new Error('unused');
    },
  };
  const full = parseExtensionLifecycleSettings(
    {
      nodeId: 'node-a',
      rootDirectory: '/srv/ext',
      registries: [
        {
          name: 'private',
          scope: '@agentix-e',
          url: 'https://npm.internal',
          auth: { type: 'bearer', token: 'secret' },
        },
        {
          url: 'https://npm.basic',
          auth: { type: 'basic', username: 'reader', password: 'pw' },
        },
      ],
      defaultRegistry: 'private',
      maxTarballBytes: 1024,
      fetch: fetchImpl,
    },
    '/data/extensions',
  );
  assert.equal(full.nodeId, 'node-a');
  assert.equal(full.rootDirectory, '/srv/ext');
  assert.equal(full.defaultRegistry, 'private');
  assert.equal(full.maxTarballBytes, 1024);
  assert.equal(full.fetch, fetchImpl);
  assert.deepEqual(full.registries?.[0], {
    url: 'https://npm.internal',
    name: 'private',
    scope: '@agentix-e',
    auth: { type: 'bearer', token: 'secret' },
  });
  assert.deepEqual(full.registries?.[1]?.auth, { type: 'basic', username: 'reader', password: 'pw' });

  const byUrl = parseExtensionLifecycleSettings(
    {
      registries: [{ name: 'private', url: 'https://npm.internal' }],
      defaultRegistry: 'https://npm.internal',
    },
    '/data/extensions',
  );
  assert.equal(byUrl.defaultRegistry, 'https://npm.internal');

  const custom = parseExtensionLifecycleSettings(
    { downloader, coordinator },
    '/data/extensions',
  );
  assert.equal(custom.downloader, downloader);
  assert.equal(custom.coordinator, coordinator);
  assert.equal(custom.registries, undefined);
  const customRemove = parseExtensionLifecycleSettings(
    {
      downloader: {
        download: downloader.download,
        remove: async () => undefined,
      },
    },
    '/data/extensions',
  );
  assert.equal(typeof customRemove.downloader?.remove, 'function');

  const badSettings: readonly unknown[] = [
    null,
    [],
    'lifecycle',
    { unknown: 1 },
    { nodeId: '' },
    { nodeId: 5 },
    { nodeId: 'n'.repeat(215) },
    { rootDirectory: '' },
    { rootDirectory: 5 },
    { rootDirectory: '/srv/\0bad' },
    { fetch: 5 },
    { registries: 'nope' },
    { registries: [] },
    { registries: [null] },
    { registries: [{}] },
    { registries: [{ url: '' }] },
    { registries: [{ url: 5 }] },
    { registries: [{ url: 'https://npm', extra: 1 }] },
    { registries: [{ url: 'https://npm', name: '' }] },
    { registries: [{ url: 'https://npm', name: 'n'.repeat(215) }] },
    { registries: [{ url: 'https://npm', scope: '' }] },
    { registries: [{ url: 'https://npm', scope: 5 }] },
    { registries: [{ url: 'https://npm', auth: null }] },
    { registries: [{ url: 'https://npm', auth: { type: 'digest' } }] },
    { registries: [{ url: 'https://npm', auth: { type: 'bearer' } }] },
    { registries: [{ url: 'https://npm', auth: { type: 'bearer', token: '' } }] },
    {
      registries: [
        { url: 'https://npm', auth: { type: 'bearer', token: 'a', extra: 1 } },
      ],
    },
    { registries: [{ url: 'https://npm', auth: { type: 'basic', password: 'p' } }] },
    { registries: [{ url: 'https://npm', auth: { type: 'basic', username: 'u', password: '' } }] },
    {
      registries: [
        { url: 'https://npm', auth: { type: 'basic', username: 'u', password: 'p', extra: 1 } },
      ],
    },
    { registries: [{ url: 'https://npm' }], defaultRegistry: '' },
    { registries: [{ url: 'https://npm' }], defaultRegistry: 5 },
    { registries: [{ url: 'https://npm' }], defaultRegistry: 'absent' },
    { registries: [{ url: 'https://npm' }], maxTarballBytes: 0 },
    { registries: [{ url: 'https://npm' }], maxTarballBytes: 1.5 },
    { registries: [{ url: 'https://npm' }], maxTarballBytes: '10' },
    { registries: [{ url: 'https://npm' }], maxTarballBytes: 1024 * 1024 * 1024 + 1 },
    { downloader: null },
    { downloader: {} },
    { downloader: { download: 5 } },
    { downloader: { download: downloader.download, remove: 5 } },
    { downloader, defaultRegistry: 'private' },
    { downloader, maxTarballBytes: 10 },
    { downloader, coordinator: null },
    { downloader, coordinator: {} },
    {
      downloader,
      coordinator: {
        open: () => undefined,
        report: () => undefined,
        verdict: () => null,
        promote: () => undefined,
        fail: () => undefined,
        close: () => undefined,
      },
    },
  ];
  for (const bad of badSettings) {
    assert.throws(
      () => parseExtensionLifecycleSettings(bad, '/data/extensions'),
      (error: unknown) => error instanceof ConfigError,
    );
  }
  assertConfigError(
    () => parseExtensionLifecycleSettings({ registries: [] }, '/data/extensions'),
    'extensionLifecycle.registries',
  );
  assertConfigError(
    () => parseExtensionLifecycleSettings({ unknown: 1 }, '/data/extensions'),
    'extensionLifecycle.unknown',
  );
  assertConfigError(
    () => parseExtensionLifecycleSettings({ downloader, defaultRegistry: 'x' }, '/r'),
    'extensionLifecycle.defaultRegistry',
  );
  assertConfigError(
    () => parseExtensionLifecycleSettings({ downloader, maxTarballBytes: 5 }, '/r'),
    'extensionLifecycle.maxTarballBytes',
  );
  assertConfigError(
    () =>
      parseExtensionLifecycleSettings({ downloader, coordinator: {} }, '/r'),
    'extensionLifecycle.coordinator.open',
  );
  assertConfigError(
    () => parseExtensionLifecycleSettings({ downloader: { download: 5 } }, '/r'),
    'extensionLifecycle.downloader.download',
  );
});

test('lifecycle body parsers enforce closed request shapes', () => {
  assert.deepEqual(parseExtensionLifecycleInstallBody({ version: '1.0.0' }), { version: '1.0.0' });
  assert.deepEqual(
    parseExtensionLifecycleInstallBody({
      version: '1.2.3-beta.1',
      packageName: '@agentix-e/nova-ai',
      registry: 'private',
      entry: 'dist/index.js',
    }),
    {
      version: '1.2.3-beta.1',
      packageName: '@agentix-e/nova-ai',
      registry: 'private',
      entry: 'dist/index.js',
    },
  );
  assert.deepEqual(parseExtensionLifecycleVersionBody({ version: '1.0.0' }), { version: '1.0.0' });
  assert.deepEqual(parseExtensionLifecycleRestartBody(undefined), {});
  assert.deepEqual(parseExtensionLifecycleRestartBody({}), {});
  assert.deepEqual(parseExtensionLifecycleRestartBody({ version: '2.0.0' }), { version: '2.0.0' });
  assert.deepEqual(
    parseExtensionLifecycleRollingUpdateBody({ version: '1.0.0', nodes: ['node-a'] }),
    { version: '1.0.0', nodes: ['node-a'] },
  );
  assert.deepEqual(
    parseExtensionLifecycleRollingUpdateBody({
      version: '1.0.0',
      nodes: ['node-a', 'node-b'],
      policy: 'quorum',
      packageName: 'nova-ai',
      registry: 'https://npm.internal',
      entry: 'index.js',
    }),
    {
      version: '1.0.0',
      nodes: ['node-a', 'node-b'],
      policy: 'quorum',
      packageName: 'nova-ai',
      registry: 'https://npm.internal',
      entry: 'index.js',
    },
  );

  const badInstall: readonly unknown[] = [
    undefined,
    null,
    [],
    { version: '1.0.0', extra: 1 },
    {},
    { version: '' },
    { version: ' bad' },
    { version: 'a'.repeat(65) },
    { version: 5 },
    { version: '1.0.0', packageName: '' },
    { version: '1.0.0', packageName: 'BadName' },
    { version: '1.0.0', packageName: '@scope/' },
    { version: '1.0.0', packageName: 5 },
    { version: '1.0.0', registry: '' },
    { version: '1.0.0', registry: 5 },
    { version: '1.0.0', entry: '' },
    { version: '1.0.0', entry: 5 },
    { version: '1.0.0', entry: '/abs/index.js' },
    { version: '1.0.0', entry: '\\win\\index.js' },
    { version: '1.0.0', entry: 'in\0dex.js' },
  ];
  const validationError = (error: unknown): boolean =>
    error instanceof NovaError && error.code === 'E_VALIDATION_FAILED';
  for (const bad of badInstall) {
    assert.throws(() => parseExtensionLifecycleInstallBody(bad), validationError);
  }
  for (const bad of [undefined, null, {}, { version: '1.0.0', extra: 1 }, { version: 5 }]) {
    assert.throws(() => parseExtensionLifecycleVersionBody(bad));
  }
  for (const bad of [null, { version: 5 }, { version: 'bad!' }, { version: '1.0.0', extra: 1 }]) {
    assert.throws(() => parseExtensionLifecycleRestartBody(bad));
  }
  const tooMany = Array.from({ length: 257 }, (_, index) => `node-${index}`);
  const badRolling: readonly unknown[] = [
    undefined,
    null,
    {},
    { version: '1.0.0' },
    { version: '1.0.0', nodes: [] },
    { version: '1.0.0', nodes: 'node-a' },
    { version: '1.0.0', nodes: [5] },
    { version: '1.0.0', nodes: [''] },
    { version: '1.0.0', nodes: ['a', 'a'] },
    { version: '1.0.0', nodes: tooMany },
    { version: '1.0.0', nodes: ['a'], policy: 'some' },
    { version: '1.0.0', nodes: ['a'], policy: 1 },
    { version: '1.0.0', nodes: ['a'], packageName: 'Bad' },
    { version: '1.0.0', nodes: ['a'], registry: '' },
    { version: '1.0.0', nodes: ['a'], entry: '/abs' },
    { version: '1.0.0', nodes: ['a'], extra: 1 },
  ];
  for (const bad of badRolling) {
    assert.throws(() => parseExtensionLifecycleRollingUpdateBody(bad), validationError);
  }

  assert.equal(parseExtensionLifecycleEventLimit(new URL('http://x/events')), DEFAULT_EXTENSION_LIFECYCLE_EVENT_LIMIT);
  assert.equal(parseExtensionLifecycleEventLimit(new URL('http://x/events?limit=5')), 5);
  assert.equal(
    parseExtensionLifecycleEventLimit(
      new URL(`http://x/events?limit=${MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT}`),
    ),
    MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT,
  );
  for (const raw of ['0', '501', 'abc', '1.5', '-1', '']) {
    assert.throws(
      () => parseExtensionLifecycleEventLimit(new URL(`http://x/events?limit=${raw}`)),
      /limit must be an integer/,
    );
  }
});

test('lifecycle error translation maps manager, loader and downloader refusals', () => {
  const cases: readonly {
    readonly error: ExtensionLifecycleError;
    readonly code: string;
    readonly status: number;
    readonly fields: readonly string[];
  }[] = [
    {
      error: new ExtensionLifecycleError('E_LIFECYCLE_UNKNOWN_SLOT', 'ai', 'no record'),
      code: 'E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT',
      status: 404,
      fields: [],
    },
    {
      error: new ExtensionLifecycleError('E_LIFECYCLE_UNKNOWN_VERSION', 'ai', 'no version', {
        version: '1.0.0',
      }),
      code: 'E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION',
      status: 404,
      fields: ['version'],
    },
    {
      error: new ExtensionLifecycleError('E_LIFECYCLE_STATE', 'ai', 'bad state', {
        version: '1.0.0',
      }),
      code: 'E_EXTENSION_LIFECYCLE_STATE',
      status: 409,
      fields: ['version'],
    },
    {
      error: new ExtensionLifecycleError('E_LIFECYCLE_IN_PROGRESS', 'ai', 'busy'),
      code: 'E_EXTENSION_LIFECYCLE_IN_PROGRESS',
      status: 409,
      fields: [],
    },
    {
      error: new ExtensionLifecycleError('E_LIFECYCLE_HOOK_FAILED', 'ai', 'hook', {
        version: '1.0.0',
        phase: 'start',
        hook: 'activate',
      }),
      code: 'E_EXTENSION_LIFECYCLE_HOOK_FAILED',
      status: 500,
      fields: ['version', 'phase', 'hook'],
    },
    {
      error: new ExtensionLifecycleError('E_LIFECYCLE_ROLLOUT_FAILED', 'ai', 'rollout', {
        version: '2.0.0',
      }),
      code: 'E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED',
      status: 409,
      fields: ['version'],
    },
  ];
  for (const item of cases) {
    const translated = translateExtensionLifecycleError(item.error);
    assert.ok(translated instanceof Error);
    const problem = (translated as unknown as { toProblem(): Record<string, unknown> }).toProblem();
    assert.equal(problem['code'], item.code);
    assert.equal(problem['status'], item.status);
    const context = problem['context'] as Record<string, unknown>;
    assert.equal(context['slotId'], 'ai');
    assert.equal(context['lifecycleError'], item.error.code);
    for (const field of item.fields) assert.ok(field in context, field);
    if (item.error.phase === undefined) assert.equal('phase' in context, false);
    if (item.error.hook === undefined) assert.equal('hook' in context, false);
    if (item.error.version === undefined) assert.equal('version' in context, false);
  }

  const loadError = new ExtensionLoadError('E_EXTENSION_NO_ACTIVATE', 'nova-ai', 'no activate');
  const translatedLoad = translateExtensionLifecycleError(loadError) as {
    code: string;
    status: number;
    context: Record<string, unknown>;
  };
  assert.equal(translatedLoad.code, 'E_EXTENSION_LOAD_FAILED');
  assert.equal(translatedLoad.status, 500);
  assert.deepEqual(translatedLoad.context, {
    extension: 'nova-ai',
    loadError: 'E_EXTENSION_NO_ACTIVATE',
  });

  const downloadError = new ExtensionDownloadError('E_EXTENSION_INTEGRITY_MISMATCH', 'bad digest');
  const translatedDownload = translateExtensionLifecycleError(downloadError) as {
    code: string;
    status: number;
    context: Record<string, unknown>;
  };
  assert.equal(translatedDownload.code, 'E_EXTENSION_DOWNLOAD_FAILED');
  assert.equal(translatedDownload.status, 502);
  assert.deepEqual(translatedDownload.context, {
    downloadError: 'E_EXTENSION_INTEGRITY_MISMATCH',
  });

  const plain = new Error('unexpected');
  assert.equal(translateExtensionLifecycleError(plain), plain);
  assert.equal(translateExtensionLifecycleError('text'), 'text');
});

test('server omits the lifecycle capability and answers 503 before configuration', async () => {
  const ts = await start();
  try {
    const capabilities = resultsOf(await call(ts.base, 'GET', '/capabilities'))['capabilities'];
    assert.ok(Array.isArray(capabilities));
    assert.equal(capabilities.includes('extension-lifecycle'), false);

    const routes: readonly { readonly method: string; readonly path: string; readonly body?: unknown }[] = [
      { method: 'GET', path: '/control/extensions/lifecycle' },
      { method: 'GET', path: '/control/extensions/lifecycle/events' },
      { method: 'GET', path: '/control/extensions/lifecycle/workbench/snapshot' },
      { method: 'POST', path: '/control/extensions/lifecycle/workbench/install', body: { version: '1.0.0' } },
      { method: 'POST', path: '/control/extensions/lifecycle/workbench/load', body: { version: '1.0.0' } },
      { method: 'POST', path: '/control/extensions/lifecycle/workbench/start', body: { version: '1.0.0' } },
      { method: 'POST', path: '/control/extensions/lifecycle/workbench/stop', body: { version: '1.0.0' } },
      { method: 'POST', path: '/control/extensions/lifecycle/workbench/unload', body: { version: '1.0.0' } },
      { method: 'POST', path: '/control/extensions/lifecycle/workbench/restart' },
      { method: 'POST', path: '/control/extensions/lifecycle/workbench/uninstall', body: { version: '1.0.0' } },
      {
        method: 'POST',
        path: '/control/extensions/lifecycle/workbench/rolling-update',
        body: { version: '1.0.0', nodes: ['node'] },
      },
    ];
    for (const route of routes) {
      const result = await call(ts.base, route.method, route.path, route.body);
      assertProblem(result, 503, 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
    }
  } finally {
    await ts.close();
  }

  const invalidSettings: readonly unknown[] = [
    null,
    {},
    { registries: [] },
    { registries: [{ url: '' }] },
    { registries: [{ url: 'https://npm' }], defaultRegistry: 'absent' },
  ];
  for (const extensionLifecycle of invalidSettings) {
    const dir = mkdtempSync(join(tmpdir(), 'novadb-extlife-opt-'));
    try {
      assert.throws(
        () =>
          createNovaServer(serverConfig(dir), {
            extensionLifecycle: extensionLifecycle as ExtensionLifecycleSettings,
          }),
        (error: unknown) => error instanceof ConfigError,
      );
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('install, load, start, stop, unload, restart and uninstall run over real HTTP', async () => {
  const registry = await startRegistry();
  registry.publish('workbench', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const ts = await start({
    lifecycle: { nodeId: 'node-a', registries: [{ url: registry.url }] },
  });
  try {
    const capabilities = resultsOf(await call(ts.base, 'GET', '/capabilities'))['capabilities'];
    assert.ok(Array.isArray(capabilities));
    assert.equal(capabilities.includes('extension-lifecycle'), true);

    const initial = statusOf(await call(ts.base, 'GET', '/control/extensions/lifecycle'));
    assert.deepEqual(initial, { nodeId: 'node-a', slots: [], rollouts: [] });

    const untouched = await call(ts.base, 'GET', '/control/extensions/lifecycle/workbench/snapshot');
    assertProblem(untouched, 404, 'E_NOT_FOUND');
    assert.equal(untouched.json?.['detail'], 'extension slot workbench has no lifecycle record');

    const unknownSlot = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/cache/install',
      { version: '1.0.0' },
    );
    assertProblem(unknownSlot, 404, 'E_NOT_FOUND');
    assert.equal(contextOf(unknownSlot.json as Record<string, unknown>)['slotId'], 'cache');

    const installed = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/install', {
        version: '1.0.0',
      }),
    );
    assert.equal(installed.state, 'installed');
    assert.equal(installed.version, '1.0.0');
    assert.deepEqual(installed.installedVersions, ['1.0.0']);
    assert.equal(installed.busy, false);
    assert.deepEqual(installed.resources, []);
    assert.equal(
      existsSync(join(ts.dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY, 'workbench', '1.0.0', 'index.js')),
      true,
    );

    const listed = statusOf(await call(ts.base, 'GET', '/control/extensions/lifecycle'));
    assert.equal(listed.slots.length, 1);
    assert.equal(listed.slots[0]?.slotId, 'workbench');
    assert.equal(listed.slots[0]?.state, 'installed');

    const loaded = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/load', {
        version: '1.0.0',
      }),
    );
    assert.equal(loaded.state, 'loaded');
    assert.equal(loaded.standbyVersion, '1.0.0');
    assert.equal(loaded.activeVersion, undefined);
    assert.deepEqual(resourceNames(loaded), ['standby-before-1.0.0']);
    assert.equal(loaded.resources[0]?.kind, 'handle');
    assert.equal(loaded.resources[0]?.phase, 'load');
    assert.equal(typeof loaded.resources[0]?.registeredAt, 'number');

    const started = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/start', {
        version: '1.0.0',
      }),
    );
    assert.equal(started.state, 'active');
    assert.equal(started.activeVersion, '1.0.0');
    assert.equal(started.standbyVersion, '1.0.0');
    assert.deepEqual([...resourceNames(started)].sort(), ['serving-before-1.0.0', 'standby-before-1.0.0']);
    const serving = started.resources.find((resource) => resource.name === 'serving-before-1.0.0');
    assert.equal(serving?.kind, 'pool');
    assert.equal(serving?.phase, 'start');

    const restarted = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/restart'),
    );
    assert.equal(restarted.state, 'active');
    assert.equal(restarted.activeVersion, '1.0.0');
    assert.deepEqual([...resourceNames(restarted)].sort(), ['serving-before-1.0.0', 'standby-before-1.0.0']);
    const restartedServing = restarted.resources.find(
      (resource) => resource.name === 'serving-before-1.0.0',
    );
    assert.ok(restartedServing !== undefined && serving !== undefined);
    assert.ok(restartedServing.registeredAt >= serving.registeredAt);

    const explicitRestart = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/restart', {
        version: '1.0.0',
      }),
    );
    assert.equal(explicitRestart.state, 'active');

    const stopped = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/stop', {
        version: '1.0.0',
      }),
    );
    assert.equal(stopped.state, 'loaded');
    assert.equal(stopped.activeVersion, undefined);
    assert.equal(stopped.standbyVersion, '1.0.0');
    assert.deepEqual(resourceNames(stopped), ['standby-before-1.0.0']);

    const unloaded = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/unload', {
        version: '1.0.0',
      }),
    );
    assert.equal(unloaded.state, 'installed');
    assert.equal(unloaded.standbyVersion, undefined);
    assert.deepEqual(unloaded.resources, []);

    const uninstalled = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/uninstall', {
        version: '1.0.0',
      }),
    );
    assert.equal(uninstalled.state, 'absent');
    assert.equal(uninstalled.version, undefined);
    assert.deepEqual(uninstalled.installedVersions, []);
    assert.equal(
      existsSync(join(ts.dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY, 'workbench', '1.0.0')),
      false,
    );

    const allEvents = eventsOf(await call(ts.base, 'GET', '/control/extensions/lifecycle/events'));
    const types = allEvents.map((event) => event.type);
    assert.deepEqual(types, [
      'install_started',
      'installed',
      'load_started',
      'loaded',
      'start_started',
      'started',
      'stop_started',
      'stopped',
      'start_started',
      'started',
      'stop_started',
      'stopped',
      'start_started',
      'started',
      'stop_started',
      'stopped',
      'unload_started',
      'unloaded',
      'uninstall_started',
      'uninstalled',
    ]);
    assert.equal(allEvents[0]?.slotId, 'workbench');
    assert.equal(allEvents[0]?.nodeId, 'node-a');
    assert.equal(allEvents[0]?.version, '1.0.0');
    assert.equal(typeof allEvents[0]?.timestamp, 'number');
    assert.equal(typeof allEvents[0]?.details, 'object');

    const lastOne = eventsOf(
      await call(ts.base, 'GET', '/control/extensions/lifecycle/events?limit=1'),
    );
    assert.equal(lastOne.length, 1);
    assert.equal(lastOne[0]?.type, 'uninstalled');
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('lifecycle refusals surface as catalogue problems', async () => {
  const registry = await startRegistry();
  registry.publish('aws', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('aws', '2.0.0', { 'index.js': extensionSource('2.0.0') });
  registry.publish('gcp', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('monitor', '1.0.0', { 'index.js': extensionSource('1.0.0', 'beforeStart') });
  registry.publish('mqs', '1.0.0', { 'index.js': moduleWithoutActivate() });
  registry.publish('virtualization', '1.0.0', { 'index.js': extensionSource('1.0.0') }, {
    integrity: 'sha512-AAAA',
  });
  const ts = await start({ lifecycle: { nodeId: 'node-a', registries: [{ url: registry.url }] } });
  try {
    const unknownVersion = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '2.0.0',
    });
    const unknownVersionBody = assertProblem(unknownVersion, 502, 'E_EXTENSION_DOWNLOAD_FAILED');
    assert.equal(
      contextOf(unknownVersionBody)['downloadError'],
      'E_EXTENSION_PACKAGE_NOT_FOUND',
    );

    registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
    const absentVersion = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '9.0.0',
    });
    const absentVersionBody = assertProblem(absentVersion, 502, 'E_EXTENSION_DOWNLOAD_FAILED');
    assert.equal(contextOf(absentVersionBody)['downloadError'], 'E_EXTENSION_VERSION_NOT_FOUND');

    const badIntegrity = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/virtualization/install',
      { version: '1.0.0' },
    );
    const badIntegrityBody = assertProblem(badIntegrity, 502, 'E_EXTENSION_DOWNLOAD_FAILED');
    assert.equal(contextOf(badIntegrityBody)['downloadError'], 'E_EXTENSION_INTEGRITY_MISMATCH');

    const neverTouched = await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/load', {
      version: '1.0.0',
    });
    const neverTouchedBody = assertProblem(neverTouched, 404, 'E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT');
    assert.equal(contextOf(neverTouchedBody)['lifecycleError'], 'E_LIFECYCLE_UNKNOWN_SLOT');

    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/gcp/install', { version: '1.0.0' }),
    );
    const missingInstalled = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/gcp/load',
      { version: '9.0.0' },
    );
    const missingInstalledBody = assertProblem(
      missingInstalled,
      404,
      'E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION',
    );
    assert.equal(contextOf(missingInstalledBody)['version'], '9.0.0');

    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/aws/install', { version: '1.0.0' }),
    );
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/aws/install', { version: '2.0.0' }),
    );
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/aws/start', { version: '1.0.0' }),
    );
    const stateErrors: readonly { readonly path: string; readonly body: unknown }[] = [
      { path: '/control/extensions/lifecycle/aws/start', body: { version: '2.0.0' } },
      { path: '/control/extensions/lifecycle/aws/unload', body: { version: '1.0.0' } },
      { path: '/control/extensions/lifecycle/aws/stop', body: { version: '2.0.0' } },
      { path: '/control/extensions/lifecycle/aws/uninstall', body: { version: '1.0.0' } },
      { path: '/control/extensions/lifecycle/aws/restart', body: { version: '2.0.0' } },
    ];
    for (const item of stateErrors) {
      const problem = assertProblem(
        await call(ts.base, 'POST', item.path, item.body),
        409,
        'E_EXTENSION_LIFECYCLE_STATE',
      );
      assert.equal(contextOf(problem)['lifecycleError'], 'E_LIFECYCLE_STATE');
    }

    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/monitor/install', {
        version: '1.0.0',
      }),
    );
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/monitor/load', {
        version: '1.0.0',
      }),
    );
    const hookFailure = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/monitor/start',
      { version: '1.0.0' },
    );
    const hookFailureBody = assertProblem(hookFailure, 500, 'E_EXTENSION_LIFECYCLE_HOOK_FAILED');
    assert.deepEqual(contextOf(hookFailureBody), {
      slotId: 'monitor',
      lifecycleError: 'E_LIFECYCLE_HOOK_FAILED',
      version: '1.0.0',
      phase: 'start',
      hook: 'beforeStart',
    });

    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/mqs/install', {
        version: '1.0.0',
      }),
    );
    const loadFailure = await call(ts.base, 'POST', '/control/extensions/lifecycle/mqs/load', {
      version: '1.0.0',
    });
    const loadFailureBody = assertProblem(loadFailure, 500, 'E_EXTENSION_LOAD_FAILED');
    const loadContext = contextOf(loadFailureBody);
    assert.equal(loadContext['loadError'], 'E_EXTENSION_NO_ACTIVATE');
    assert.equal(typeof loadContext['extension'], 'string');

    const badBody = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: 'bad!',
    });
    assertProblem(badBody, 400, 'E_VALIDATION_FAILED');
    const badField = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
      extra: true,
    });
    assertProblem(badField, 400, 'E_VALIDATION_FAILED');

    assertProblem(
      await call(ts.base, 'GET', '/control/extensions/lifecycle?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/control/extensions/lifecycle/events?limit=0'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/control/extensions/lifecycle/events?bad=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/control/extensions/lifecycle/aws/snapshot?bad=1'),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('registry auth, fetch, custom roots and downloader options are honoured', async () => {
  const registry = await startRegistry();
  registry.requireAuth('Bearer top-secret');
  registry.publish('workbench', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const fetched: string[] = [];
  const rootDirectory = mkdtempSync(join(tmpdir(), 'novadb-extlife-root-'));
  const ts = await start({
    lifecycle: {
      nodeId: 'node-z',
      rootDirectory,
      registries: [
        {
          name: 'private',
          url: registry.url,
          auth: { type: 'bearer', token: 'top-secret' },
        },
      ],
      defaultRegistry: 'private',
      fetch: async (url, init) => {
        fetched.push(url);
        return fetch(url, init);
      },
    },
  });
  try {
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/lifecycle'));
    assert.equal(status.nodeId, 'node-z');
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/install', {
        version: '1.0.0',
      }),
    );
    assert.equal(existsSync(join(rootDirectory, 'workbench', '1.0.0', 'index.js')), true);
    assert.equal(existsSync(join(ts.dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY)), false);
    assert.equal(fetched.length, 2);
    assert.ok(fetched[0]?.startsWith(`${registry.url}/`));
    assert.ok(fetched[1]?.startsWith(`${registry.url}/tarballs/`));
    assert.ok(registry.requests.every((line) => line.startsWith('Bearer top-secret ')));
  } finally {
    await ts.close();
    rmSync(rootDirectory, { recursive: true, force: true });
    await registry.close();
  }

  const removed: string[] = [];
  const downloads: { readonly slotId: string; readonly version: string; readonly packageName: string }[] = [];
  const customDownloader: ExtensionDownloader = {
    async download(ref, options) {
      const packageName = ref.packageName ?? ref.slotId;
      const directory = join(options.rootDirectory, ref.slotId, ref.version);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, 'package.json'),
        JSON.stringify({ name: packageName, version: ref.version, module: 'index.js' }),
      );
      await writeFile(join(directory, 'index.js'), extensionSource(ref.version));
      downloads.push({ slotId: ref.slotId, version: ref.version, packageName });
      return {
        slotId: ref.slotId,
        version: ref.version,
        packageName,
        directory,
        entry: join(directory, 'index.js'),
      };
    },
    async remove(directory) {
      removed.push(directory);
      await rm(directory, { recursive: true, force: true });
    },
  };
  const coordinator = new ExtensionRolloutCoordinator();
  const custom = await start({ lifecycle: { downloader: customDownloader, coordinator } });
  try {
    const status = statusOf(await call(custom.base, 'GET', '/control/extensions/lifecycle'));
    assert.equal(status.nodeId, 'node');

    const installed = snapshotOf(
      await call(custom.base, 'POST', '/control/extensions/lifecycle/ai/install', {
        version: '1.0.0',
        packageName: 'nova-ai-custom',
      }),
    );
    assert.equal(installed.state, 'installed');
    assert.deepEqual(downloads, [
      { slotId: 'ai', version: '1.0.0', packageName: 'nova-ai-custom' },
    ]);

    const rollout = rolloutOf(
      await call(custom.base, 'POST', '/control/extensions/lifecycle/ai/rolling-update', {
        version: '1.0.0',
        nodes: ['node'],
      }),
    );
    assert.equal(rollout.promoted, true);
    assert.equal(rollout.verdict.phase, 'promoted');
    assert.equal(rollout.snapshot.activeVersion, '1.0.0');

    const withRollouts = statusOf(await call(custom.base, 'GET', '/control/extensions/lifecycle'));
    assert.equal(withRollouts.rollouts.length, 1);
    assert.equal(withRollouts.rollouts[0]?.slotId, 'ai');
    assert.equal(withRollouts.rollouts[0]?.version, '1.0.0');

    const uninstalled = snapshotOf(
      await call(custom.base, 'POST', '/control/extensions/lifecycle/ai/stop', {
        version: '1.0.0',
      }),
    );
    assert.equal(uninstalled.state, 'loaded');
    snapshotOf(
      await call(custom.base, 'POST', '/control/extensions/lifecycle/ai/unload', {
        version: '1.0.0',
      }),
    );
    const gone = snapshotOf(
      await call(custom.base, 'POST', '/control/extensions/lifecycle/ai/uninstall', {
        version: '1.0.0',
      }),
    );
    assert.equal(gone.state, 'absent');
    assert.equal(removed.length, 1);
  } finally {
    await custom.close();
  }

  const tinyRegistry = await startRegistry();
  tinyRegistry.publish('aws', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const tiny = await start({
    lifecycle: {
      registries: [{ url: tinyRegistry.url }],
      maxTarballBytes: 10,
    },
  });
  try {
    const tooLarge = await call(tiny.base, 'POST', '/control/extensions/lifecycle/aws/install', {
      version: '1.0.0',
    });
    const tooLargeBody = assertProblem(tooLarge, 502, 'E_EXTENSION_DOWNLOAD_FAILED');
    assert.equal(contextOf(tooLargeBody)['downloadError'], 'E_EXTENSION_TARBALL_TOO_LARGE');
  } finally {
    await tiny.close();
    await tinyRegistry.close();
  }
});

test('rolling update promotes once the policy is satisfied and refuses on a failed load', async () => {
  const registry = await startRegistry();
  registry.publish('gcp', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('gcp', '2.0.0', { 'index.js': extensionSource('2.0.0') });
  registry.publish('virtualization', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('virtualization', '2.0.0', { 'index.js': extensionSource('2.0.0') });
  registry.publish('mqs', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('mqs', '2.0.0', { 'index.js': extensionSource('2.0.0', 'load') });
  const ts = await start({ lifecycle: { nodeId: 'node-a', registries: [{ url: registry.url }] } });
  try {
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/gcp/install', { version: '1.0.0' }),
    );
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/gcp/start', { version: '1.0.0' }),
    );
    const waiting = rolloutOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/gcp/rolling-update', {
        version: '2.0.0',
        nodes: ['node-a', 'peer-b'],
        policy: 'all',
      }),
    );
    assert.equal(waiting.promoted, false);
    assert.equal(waiting.verdict.phase, 'collecting');
    assert.deepEqual(waiting.verdict.nodes, ['node-a', 'peer-b']);
    assert.deepEqual(waiting.verdict.confirmed, ['node-a']);
    assert.deepEqual(waiting.verdict.missing, ['peer-b']);
    assert.equal(waiting.verdict.ready, false);
    assert.equal(waiting.snapshot.activeVersion, '1.0.0');
    assert.equal(waiting.snapshot.standbyVersion, '2.0.0');

    const again = rolloutOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/gcp/rolling-update', {
        version: '2.0.0',
        nodes: ['node-a', 'peer-b'],
        policy: 'all',
      }),
    );
    assert.equal(again.promoted, false);
    assert.equal(again.verdict.phase, 'collecting');
    assert.equal(again.verdict.policy, 'all');

    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/virtualization/install', {
        version: '1.0.0',
      }),
    );
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/virtualization/start', {
        version: '1.0.0',
      }),
    );
    const promoted = rolloutOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/virtualization/rolling-update', {
        version: '2.0.0',
        nodes: ['node-a'],
      }),
    );
    assert.equal(promoted.promoted, true);
    assert.equal(promoted.verdict.phase, 'promoted');
    assert.equal(promoted.verdict.policy, 'all');
    assert.deepEqual(promoted.verdict.confirmed, ['node-a']);
    assert.equal(promoted.snapshot.activeVersion, '2.0.0');
    const lifecycleEvents = eventsOf(await call(ts.base, 'GET', '/control/extensions/lifecycle/events'));
    const rolloutEvents = lifecycleEvents
      .filter((event) => event.slotId === 'virtualization' && event.type.startsWith('rollout_'))
      .map((event) => event.type);
    assert.deepEqual(rolloutEvents, ['rollout_opened', 'rollout_reported', 'rollout_promoted']);

    const repeat = rolloutOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/virtualization/rolling-update', {
        version: '2.0.0',
        nodes: ['node-a'],
      }),
    );
    assert.equal(repeat.promoted, true);
    assert.equal(repeat.verdict.phase, 'promoted');

    registry.publish('nova-workbench-ext', '1.0.0', { 'index.js': extensionSource('1.0.0') });
    const packaged = rolloutOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/rolling-update', {
        version: '1.0.0',
        nodes: ['node-a'],
        packageName: 'nova-workbench-ext',
        registry: registry.url,
        entry: 'index.js',
      }),
    );
    assert.equal(packaged.promoted, true);
    assert.equal(packaged.verdict.phase, 'promoted');
    assert.equal(packaged.snapshot.activeVersion, '1.0.0');

    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/mqs/install', { version: '1.0.0' }),
    );
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/mqs/start', { version: '1.0.0' }),
    );
    const failed = await call(ts.base, 'POST', '/control/extensions/lifecycle/mqs/rolling-update', {
      version: '2.0.0',
      nodes: ['node-a'],
    });
    const failedBody = assertProblem(failed, 409, 'E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED');
    assert.equal(contextOf(failedBody)['version'], '2.0.0');
    assert.equal(contextOf(failedBody)['lifecycleError'], 'E_LIFECYCLE_ROLLOUT_FAILED');

    const afterFailure = statusOf(await call(ts.base, 'GET', '/control/extensions/lifecycle'));
    const failedRollout = afterFailure.rollouts.find(
      (rollout) => rollout.slotId === 'mqs' && rollout.version === '2.0.0',
    );
    assert.ok(failedRollout !== undefined);
    assert.equal(failedRollout.phase, 'failed');
    const mqsSnapshot = snapshotOf(
      await call(ts.base, 'GET', '/control/extensions/lifecycle/mqs/snapshot'),
    );
    assert.equal(mqsSnapshot.activeVersion, '1.0.0');

    const repeatFailed = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/mqs/rolling-update',
      { version: '2.0.0', nodes: ['node-a'] },
    );
    const repeatFailedBody = assertProblem(
      repeatFailed,
      409,
      'E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED',
    );
    assert.equal(
      (repeatFailedBody['detail'] as string).includes('already failed'),
      true,
    );
  } finally {
    await ts.close();
    await registry.close();
  }
});

function rolloutDownloader(): ExtensionDownloader {
  return {
    async download(ref, options) {
      const packageName = ref.packageName ?? ref.slotId;
      const directory = join(options.rootDirectory, ref.slotId, ref.version);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, 'package.json'),
        JSON.stringify({
          name: packageName,
          version: ref.version,
          module: 'index.js',
          type: 'module',
        }),
      );
      await writeFile(join(directory, 'index.js'), extensionSource(ref.version));
      return {
        slotId: ref.slotId,
        version: ref.version,
        packageName,
        directory,
        entry: join(directory, 'index.js'),
      };
    },
  };
}

test('rollout confirmations persist in the surface ledger across nodes and restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrollout-surface-'));
  const root = join(dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY);
  const rolloutFile = join(dir, EXTENSION_ROLLOUT_FILE);
  const downloader = rolloutDownloader();
  const settings = (nodeId: string): ExtensionLifecycleSettings => ({ nodeId, downloader });
  try {
    const nodeA = new ExtensionLifecycleSurface(settings('node-a'), root, { rolloutFile });
    const peer = new ExtensionLifecycleSurface(settings('peer-b'), root, { rolloutFile });
    const waiting = await nodeA.rollingUpdate('ai', {
      version: '2.0.0',
      nodes: ['node-a', 'peer-b'],
      policy: 'all',
    });
    assert.equal(waiting.status, 'completed');
    if (waiting.status !== 'completed') return;
    assert.equal(waiting.value.promoted, false);
    assert.equal(waiting.value.verdict.phase, 'collecting');
    assert.deepEqual(waiting.value.verdict.confirmed, ['node-a']);
    assert.deepEqual(waiting.value.verdict.missing, ['peer-b']);
    assert.equal(existsSync(rolloutFile), true);

    const restarted = new ExtensionLifecycleSurface(settings('node-a'), root, { rolloutFile });
    const restored = restarted.status().rollouts;
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.phase, 'collecting');
    assert.deepEqual(restored[0]?.confirmed, ['node-a']);

    const promoted = await peer.rollingUpdate('ai', {
      version: '2.0.0',
      nodes: ['node-a', 'peer-b'],
      policy: 'all',
    });
    assert.equal(promoted.status, 'completed');
    if (promoted.status !== 'completed') return;
    assert.equal(promoted.value.promoted, true);
    assert.equal(promoted.value.verdict.phase, 'promoted');
    assert.equal(restarted.status().rollouts[0]?.phase, 'promoted');

    const otherFile = join(dir, 'custom-coordinator-rollouts.json');
    const customCoordinator = new ExtensionRolloutCoordinator();
    const custom = new ExtensionLifecycleSurface(
      { nodeId: 'solo', downloader, coordinator: customCoordinator },
      root,
      { rolloutFile: otherFile },
    );
    const solo = await custom.rollingUpdate('gcp', { version: '1.0.0', nodes: ['solo'] });
    assert.equal(solo.status, 'completed');
    if (solo.status !== 'completed') return;
    assert.equal(solo.value.verdict.phase, 'promoted');
    assert.equal(existsSync(otherFile), false);
    assert.equal(customCoordinator.list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the default server rollout ledger survives a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrollout-server-'));
  const downloader = rolloutDownloader();
  try {
    const first = createNovaServer(serverConfig(dir), {
      extensionLifecycle: { nodeId: 'node-a', downloader },
    });
    const firstAddress = await first.listen();
    const started = await call(
      `http://${firstAddress.host}:${firstAddress.port}`,
      'POST',
      '/control/extensions/lifecycle/ai/rolling-update',
      { version: '1.0.0', nodes: ['node-a', 'peer-b'], policy: 'all' },
    );
    assert.equal(started.status, 200, started.text);
    assert.equal(existsSync(join(dir, EXTENSION_ROLLOUT_FILE)), true);
    await first.close();

    const second = createNovaServer(serverConfig(dir), {
      extensionLifecycle: { nodeId: 'node-a', downloader },
    });
    const secondAddress = await second.listen();
    try {
      const status = statusOf(
        await call(
          `http://${secondAddress.host}:${secondAddress.port}`,
          'GET',
          '/control/extensions/lifecycle',
        ),
      );
      assert.equal(status.rollouts.length, 1);
      const rollout = status.rollouts[0];
      assert.ok(rollout !== undefined);
      assert.equal(rollout.slotId, 'ai');
      assert.equal(rollout.phase, 'collecting');
      assert.deepEqual(rollout.confirmed, ['node-a']);
      assert.deepEqual(rollout.missing, ['peer-b']);
    } finally {
      await second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a concurrent lifecycle action on the same slot is refused while it runs', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': slowLoadSource('1.0.0', 200) });
  const ts = await start({ lifecycle: { nodeId: 'node-a', registries: [{ url: registry.url }] } });
  try {
    snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', { version: '1.0.0' }),
    );
    const first = call(ts.base, 'POST', '/control/extensions/lifecycle/ai/load', {
      version: '1.0.0',
    });
    await waitFor(async () => {
      const events = eventsOf(await call(ts.base, 'GET', '/control/extensions/lifecycle/events'));
      return events.some((event) => event.type === 'load_started' && event.slotId === 'ai');
    });
    const busySnapshot = snapshotOf(
      await call(ts.base, 'GET', '/control/extensions/lifecycle/ai/snapshot'),
    );
    assert.equal(busySnapshot.busy, true);

    const second = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/load', {
      version: '1.0.0',
    });
    const secondBody = assertProblem(second, 409, 'E_EXTENSION_LIFECYCLE_IN_PROGRESS');
    assert.equal(contextOf(secondBody)['slotId'], 'ai');
    assert.equal(contextOf(secondBody)['lifecycleError'], 'E_LIFECYCLE_IN_PROGRESS');

    const completed = snapshotOf(await first);
    assert.equal(completed.state, 'loaded');
    assert.equal(completed.busy, false);
    assert.equal(completed.standbyVersion, '1.0.0');
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('surface honours an explicit root directory and closes over its own slot set', async () => {
  const registry = await startRegistry();
  registry.publish('monitor', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const root = mkdtempSync(join(tmpdir(), 'novadb-extlife-surface-'));
  const surface = new ExtensionLifecycleSurface(
    { nodeId: 'node-surface', rootDirectory: root, registries: [{ url: registry.url }] },
    '/unused/default',
  );
  try {
    assert.equal(surface.status().nodeId, 'node-surface');
    assert.equal(surface.snapshot('monitor'), null);
    assert.throws(
      () => surface.snapshot('cache'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    const installed = await surface.install('monitor', { version: '1.0.0' });
    assert.equal(installed.status, 'completed');
    assert.ok(installed.status === 'completed');
    assert.equal(installed.value.state, 'installed');
    assert.equal(existsSync(join(root, 'monitor', '1.0.0', 'index.js')), true);
    const latest = surface.events(1);
    assert.equal(latest.length, 1);
    assert.equal(latest[0]?.type, 'installed');
    await assert.rejects(
      () => surface.load('monitor', { version: '9.9.9' }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION',
    );
    await assert.rejects(
      () => surface.install('cache', { version: '1.0.0' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    await registry.close();
  }
});
