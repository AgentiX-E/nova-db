import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_TIMEOUT_MS,
  DEFAULT_EXTENSION_APPROVAL_TTL_MS,
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  EXTENSION_LIFECYCLE_ACTIONS,
  ExtensionApprovalLedger,
  ExtensionApprovalStore,
  MAX_EXTENSION_APPROVAL_APPROVERS,
  MAX_EXTENSION_APPROVAL_QUORUM,
  MAX_EXTENSION_APPROVAL_RECORDS,
  MAX_EXTENSION_APPROVAL_TIMEOUT_MS,
  MAX_EXTENSION_APPROVAL_TTL_MS,
  MIN_EXTENSION_APPROVAL_QUORUM,
  MIN_EXTENSION_APPROVAL_TTL_MS,
  createWebhookExtensionGate,
  parseExtensionApprovalDecisionBody,
  parseExtensionApprovalSettings,
  parseExtensionGateDecision,
  type ExtensionApprovalRecord,
  type ExtensionGateDecision,
  type ExtensionLifecycleApprovalRequest,
  type ExtensionLifecycleGate,
  type WebhookExtensionGateOptions,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { parseUserConfig } from '../src/config.ts';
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

interface ApprovalRecord {
  readonly id: string;
  readonly slotId: string;
  readonly action: string;
  readonly version: string;
  readonly nodeId: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly state: string;
  readonly requestedAt: number;
  readonly requestReason?: string;
  readonly decidedAt?: number;
  readonly decidedBy?: string;
  readonly reason?: string;
  readonly executedAt?: number;
  readonly failureCode?: string;
  readonly expiredAt?: number;
  readonly requestedBy?: string;
  readonly requiredApprovals?: number;
  readonly signatures?: readonly {
    readonly approver?: string;
    readonly decidedAt: number;
    readonly reason?: string;
  }[];
}

interface SnapshotRecord {
  readonly slotId: string;
  readonly state: string;
  readonly activeVersion?: string;
  readonly standbyVersion?: string;
  readonly installedVersions: readonly string[];
}

interface RolloutResultRecord {
  readonly slotId: string;
  readonly version: string;
  readonly promoted: boolean;
  readonly verdict: { readonly phase: string };
  readonly snapshot: SnapshotRecord;
}

interface Registry {
  readonly url: string;
  readonly requests: readonly string[];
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
export function beforeLoad(context, scope) {
  scope.resources.register({ name: 'standby-before-' + VERSION, kind: 'handle', release() {} });
}
export function load(context, scope) {
  return { loaded: scope.version };
}
export function beforeStart(context, scope) {
  scope.resources.register({ name: 'serving-before-' + VERSION, kind: 'pool', release() {} });
}
export function activate(context) {
  return { slot: 'approved', version: VERSION };
}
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
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(url.pathname);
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
    publish(packageName: string, version: string, files: Readonly<Record<string, string>>): void {
      const manifest = JSON.stringify({
        name: packageName,
        version,
        module: 'index.js',
        type: 'module',
      });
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

function serverConfig(dir: string): ReturnType<typeof parseUserConfig> {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
}

async function startServer(
  options: { readonly lifecycle?: NovaServerOptions['extensionLifecycle'] } = {},
): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extapproval-'));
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

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers?: Readonly<Record<string, string>>,
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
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

function resultsOf(result: HttpResult, status = 200): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  const results = result.json?.['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function approvalOf(result: HttpResult, status = 202): ApprovalRecord {
  const approval = resultsOf(result, status)['approval'];
  assert.ok(typeof approval === 'object' && approval !== null);
  return approval as ApprovalRecord;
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

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  const body = result.json;
  assert.ok(body !== null);
  assert.equal(body['code'], code);
  assert.equal(body['status'], status);
  return body;
}

function contextOf(problem: Record<string, unknown>): Record<string, unknown> {
  const context = problem['context'];
  assert.ok(typeof context === 'object' && context !== null);
  return context as Record<string, unknown>;
}

function assertConfigError(run: () => unknown, path: string): void {
  assert.throws(run, (error: unknown) => error instanceof ConfigError && error.path === path);
}

function assertValidationError(run: () => unknown, message?: string): void {
  assert.throws(run, (error: unknown) => {
    if (!(error instanceof NovaError) || error.code !== 'E_VALIDATION_FAILED') return false;
    return message === undefined || (error.detail ?? '').includes(message);
  });
}

const sampleGate: ExtensionLifecycleGate = {
  authorize(): ExtensionGateDecision {
    return { decision: 'allow' };
  },
};

function sampleRequest(
  overrides: Partial<ExtensionLifecycleApprovalRequest> = {},
): ExtensionLifecycleApprovalRequest {
  return {
    id: 'approval-1',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    requestedAt: 123,
    details: { version: '1.0.0' },
    ...overrides,
  };
}

test('approval settings parser enforces closed shape and materialises default actions', () => {
  assert.equal(DEFAULT_EXTENSION_APPROVAL_TIMEOUT_MS, 10000);
  assert.equal(MAX_EXTENSION_APPROVAL_TIMEOUT_MS, 60000);
  assert.equal(MAX_EXTENSION_APPROVAL_RECORDS, 500);
  assert.deepEqual([...EXTENSION_LIFECYCLE_ACTIONS], [
    'install',
    'load',
    'start',
    'stop',
    'unload',
    'restart',
    'uninstall',
    'rollingUpdate',
  ]);

  assert.equal(DEFAULT_EXTENSION_APPROVAL_TTL_MS, 86_400_000);
  assert.equal(MIN_EXTENSION_APPROVAL_TTL_MS, 1_000);
  assert.equal(MAX_EXTENSION_APPROVAL_TTL_MS, 604_800_000);
  assert.equal(EXTENSION_APPROVAL_FILE, 'extension-approvals.json');
  assert.equal(EXTENSION_APPROVAL_STORE_SCHEMA, 11);

  const defaults = parseExtensionApprovalSettings({ gate: sampleGate });
  assert.equal(defaults.gate, sampleGate);
  assert.deepEqual([...defaults.actions], [...EXTENSION_LIFECYCLE_ACTIONS]);
  assert.equal(defaults.ttlMs, DEFAULT_EXTENSION_APPROVAL_TTL_MS);
  const subset = parseExtensionApprovalSettings({
    gate: sampleGate,
    actions: ['install', 'rollingUpdate'],
    ttlMs: 5_000,
  });
  assert.deepEqual([...subset.actions], ['install', 'rollingUpdate']);
  assert.equal(subset.ttlMs, 5_000);
  for (const ttlMs of [null, '1000', 1.5, 999, 604_800_001]) {
    assertConfigError(
      () => parseExtensionApprovalSettings({ gate: sampleGate, ttlMs }),
      'extensionLifecycle.approvals.ttlMs',
    );
  }

  for (const value of [null, 'gate', 5, []]) {
    assertConfigError(() => parseExtensionApprovalSettings(value), 'extensionLifecycle.approvals');
  }
  assertConfigError(
    () => parseExtensionApprovalSettings({ gate: sampleGate, extra: true }),
    'extensionLifecycle.approvals.extra',
  );
  for (const gate of [undefined, null, 'gate', 5, {}, { authorize: 'nope' }]) {
    assertConfigError(
      () => parseExtensionApprovalSettings({ gate }),
      'extensionLifecycle.approvals.gate',
    );
  }
  for (const actions of [null, 'install', [], [5], ['install', 'cache'], ['install', 'install']]) {
    assertConfigError(
      () => parseExtensionApprovalSettings({ gate: sampleGate, actions }),
      'extensionLifecycle.approvals.actions',
    );
  }
});

test('approval decision body parser enforces closed fields and length bounds', () => {
  assert.deepEqual(parseExtensionApprovalDecisionBody(undefined), {});
  assert.deepEqual(parseExtensionApprovalDecisionBody({}), {});
  assert.deepEqual(
    parseExtensionApprovalDecisionBody({ decidedBy: 'alice', reason: 'cab approved' }),
    { decidedBy: 'alice', reason: 'cab approved' },
  );
  for (const body of [null, 'body', 5, []]) {
    assertValidationError(() => parseExtensionApprovalDecisionBody(body));
  }
  assertValidationError(
    () => parseExtensionApprovalDecisionBody({ extra: true }),
    'body.extra is not a supported field',
  );
  for (const decidedBy of [5, '', 'x'.repeat(129), null]) {
    assertValidationError(
      () => parseExtensionApprovalDecisionBody({ decidedBy }),
      'body.decidedBy',
    );
  }
  for (const reason of [5, '', 'x'.repeat(1025), null]) {
    assertValidationError(() => parseExtensionApprovalDecisionBody({ reason }), 'body.reason');
  }
});

test('gate decision parser accepts only closed decisions and reasons', () => {
  const allowed = parseExtensionGateDecision({ decision: 'allow' });
  assert.deepEqual(allowed, { decision: 'allow' });
  assert.deepEqual(parseExtensionGateDecision({ decision: 'deny', reason: 'policy' }), {
    decision: 'deny',
    reason: 'policy',
  });
  assert.deepEqual(parseExtensionGateDecision({ decision: 'pending', reason: 'queued' }), {
    decision: 'pending',
    reason: 'queued',
  });
  for (const value of [null, 'allow', 5, []]) {
    assert.throws(() => parseExtensionGateDecision(value), /must be a JSON object/);
  }
  assert.throws(
    () => parseExtensionGateDecision({ decision: 'allow', extra: true }),
    /field extra is not supported/,
  );
  for (const decision of [undefined, null, 5, 'maybe']) {
    assert.throws(
      () => parseExtensionGateDecision({ decision }),
      /must be 'allow', 'deny' or 'pending'/,
    );
  }
  for (const reason of [5, '', 'x'.repeat(1025), null]) {
    assert.throws(
      () => parseExtensionGateDecision({ decision: 'deny', reason }),
      /reason must be a non-empty string/,
    );
  }
});

test('webhook gate validates options and honours an injected fetch', async () => {
  assertConfigError(() => createWebhookExtensionGate(null as unknown as WebhookExtensionGateOptions), 'extensionApprovalGate');
  assertConfigError(
    () => createWebhookExtensionGate({ url: 'https://example.test', extra: true } as unknown as WebhookExtensionGateOptions),
    'extensionApprovalGate.extra',
  );
  for (const url of [undefined, 5, '', `https://example.test/${'x'.repeat(2100)}`, 'not a url', 'ftp://example.test']) {
    assertConfigError(
      () => createWebhookExtensionGate({ url } as unknown as WebhookExtensionGateOptions),
      'extensionApprovalGate.url',
    );
  }
  for (const token of [5, '', 'x'.repeat(4097), null]) {
    assertConfigError(
      () => createWebhookExtensionGate({ url: 'https://example.test', token } as unknown as WebhookExtensionGateOptions),
      'extensionApprovalGate.token',
    );
  }
  for (const timeoutMs of [0, 60001, 1.5, '10', null]) {
    assertConfigError(
      () => createWebhookExtensionGate({ url: 'https://example.test', timeoutMs } as unknown as WebhookExtensionGateOptions),
      'extensionApprovalGate.timeoutMs',
    );
  }
  assertConfigError(
    () => createWebhookExtensionGate({ url: 'https://example.test', fetch: 'nope' } as unknown as WebhookExtensionGateOptions),
    'extensionApprovalGate.fetch',
  );

  let seen: {
    readonly url: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  } | null = null;
  const gate = createWebhookExtensionGate({
    url: 'https://approvals.example.test/check',
    token: 'tok',
    timeoutMs: 50,
    fetch: async (url, init) => {
      seen = { url, method: init.method, headers: init.headers, body: init.body };
      return {
        ok: true,
        status: 200,
        json: async () => ({ decision: 'allow', reason: 'ok' }),
      };
    },
  });
  const request = sampleRequest();
  const decision = await gate.authorize(request);
  assert.deepEqual(decision, { decision: 'allow', reason: 'ok' });
  assert.ok(seen !== null);
  const captured = seen as {
    readonly url: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  };
  assert.equal(captured.url, 'https://approvals.example.test/check');
  assert.equal(captured.method, 'POST');
  assert.equal(captured.headers['content-type'], 'application/json');
  assert.equal(captured.headers['accept'], 'application/json');
  assert.equal(captured.headers['authorization'], 'Bearer tok');
  assert.deepEqual(JSON.parse(captured.body), request);
});

test('webhook gate posts over real HTTP and fails closed on bad answers', async () => {
  let mode = 'allow';
  const requests: {
    readonly method: string;
    readonly path: string;
    readonly authorization: string | undefined;
    readonly contentType: string | undefined;
    readonly body: Record<string, unknown>;
  }[] = [];
  const webhook = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      requests.push({
        method: req.method ?? '',
        path: req.url ?? '',
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        body: parsed,
      });
      if (mode === 'slow') {
        const timer = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"decision":"allow"}');
          }
        }, 300);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      const answers: Record<string, { readonly status: number; readonly body: string }> = {
        allow: { status: 200, body: '{"decision":"allow","reason":"approved by IAM"}' },
        pending: { status: 200, body: '{"decision":"pending","reason":"queued for review"}' },
        deny: { status: 200, body: '{"decision":"deny","reason":"forbidden by policy"}' },
        status500: { status: 500, body: '{"error":"down"}' },
        invalidJson: { status: 200, body: 'not-json' },
        badDecision: { status: 200, body: '{"decision":"maybe"}' },
      };
      const answer = answers[mode] ?? answers['allow']!;
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve) => {
    webhook.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = webhook.address();
  assert.ok(typeof address === 'object' && address !== null);
  const webhookUrl = `http://127.0.0.1:${address.port}/approval`;

  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const gate = createWebhookExtensionGate({ url: webhookUrl, token: 'top-secret', timeoutMs: 100 });
  const ts = await startServer({
    lifecycle: {
      nodeId: 'node-hook',
      registries: [{ url: registry.url }],
      approvals: { gate },
    },
  });
  try {
    mode = 'allow';
    const installed = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', { version: '1.0.0' }),
    );
    assert.equal(installed.state, 'installed');
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, 'POST');
    assert.equal(requests[0]?.path, '/approval');
    assert.equal(requests[0]?.authorization, 'Bearer top-secret');
    assert.equal(requests[0]?.contentType, 'application/json');
    assert.equal(requests[0]?.body['slotId'], 'ai');
    assert.equal(requests[0]?.body['action'], 'install');
    assert.equal(requests[0]?.body['version'], '1.0.0');
    assert.equal(requests[0]?.body['nodeId'], 'node-hook');
    assert.deepEqual(requests[0]?.body['details'], { version: '1.0.0' });
    assert.equal(typeof requests[0]?.body['requestedAt'], 'number');
    assert.equal(typeof requests[0]?.body['id'], 'string');

    mode = 'pending';
    const pending = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/load', {
      version: '1.0.0',
    });
    const approval = approvalOf(pending);
    assert.equal(approval.state, 'pending');
    assert.equal(approval.requestReason, 'queued for review');
    assert.equal(approval.action, 'load');
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.body['action'], 'load');
    const approved = resultsOf(
      await call(ts.base, 'POST', `/control/extensions/lifecycle/approvals/${approval.id}/approve`),
    );
    assert.equal((approved['approval'] as ApprovalRecord).state, 'approved');
    assert.equal((approved['snapshot'] as SnapshotRecord).state, 'loaded');

    mode = 'deny';
    const denied = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/stop', {
      version: '1.0.0',
    });
    const deniedBody = assertProblem(denied, 403, 'E_EXTENSION_APPROVAL_DENIED');
    assert.equal(contextOf(deniedBody)['reason'], 'forbidden by policy');

    for (const failing of ['status500', 'invalidJson', 'badDecision', 'slow']) {
      mode = failing;
      const failed = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/start', {
        version: '1.0.0',
      });
      const body = assertProblem(failed, 502, 'E_EXTENSION_APPROVAL_GATE_FAILED');
      const context = contextOf(body);
      assert.equal(context['slotId'], 'ai');
      assert.equal(context['action'], 'start');
      assert.equal(context['version'], '1.0.0');
      assert.equal(typeof context['gateError'], 'string');
      assert.ok((context['gateError'] as string).length > 0);
    }
  } finally {
    await ts.close();
    await registry.close();
    await new Promise<void>((resolve) => {
      webhook.close(() => {
        resolve();
      });
      webhook.closeAllConnections();
    });
  }
});

test('approval ledger bounds records, evicts decided ones and guards transitions', () => {
  const ledger = new ExtensionApprovalLedger({ maxRecords: 2, now: () => 15 });
  assert.deepEqual(ledger.list(), []);
  assert.equal(ledger.get('missing'), null);
  const first = ledger.open({
    id: 'a',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt: 10,
    requestReason: 'queued',
  });
  assert.equal(first.state, 'pending');
  assert.equal(first.requestReason, 'queued');
  assert.equal(ledger.get('a'), first);
  const second = ledger.open({
    id: 'b',
    slotId: 'ai',
    action: 'start',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt: 11,
  });
  assert.equal(second.requestReason, undefined);
  assert.throws(
    () =>
      ledger.open({
        id: 'c',
        slotId: 'ai',
        action: 'load',
        version: '1.0.0',
        nodeId: 'node-a',
        details: { version: '1.0.0' },
        requestedAt: 12,
      }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_EXTENSION_APPROVAL_LIMIT' &&
      error.status === 429 &&
      error.context?.['maxRecords'] === 2,
  );

  const rejected = ledger.decide('a', {
    state: 'rejected',
    decidedAt: 20,
    decidedBy: 'bob',
    reason: 'not needed',
  });
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.requestReason, 'queued');
  assert.equal(rejected.decidedBy, 'bob');
  assert.equal(rejected.reason, 'not needed');
  assert.throws(
    () => ledger.decide('a', { state: 'approved', decidedAt: 21 }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_EXTENSION_APPROVAL_STATE' &&
      error.status === 409 &&
      error.context?.['state'] === 'rejected',
  );
  assert.throws(
    () => ledger.decide('missing', { state: 'rejected', decidedAt: 21 }),
    (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
  );

  const third = ledger.open({
    id: 'c',
    slotId: 'ai',
    action: 'stop',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt: 30,
  });
  assert.deepEqual(ledger.list().map((record) => record.id), ['b', 'c']);
  assert.equal(third.state, 'pending');
  assert.equal(ledger.get('a'), null);

  const approved = ledger.decide('b', { state: 'approved', decidedAt: 40 });
  assert.equal(approved.state, 'approved');
  assert.equal(approved.decidedBy, undefined);
  assert.equal(approved.reason, undefined);
  assert.throws(
    () => ledger.complete('c', 40),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_EXTENSION_APPROVAL_STATE' &&
      error.context?.['state'] === 'pending',
  );
  assert.throws(
    () => ledger.fail('c', 40, 'E_INTERNAL'),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_EXTENSION_APPROVAL_STATE' &&
      error.context?.['state'] === 'pending',
  );
  const completed = ledger.complete('b', 41);
  assert.equal(completed.state, 'approved');
  assert.equal(completed.executedAt, 41);
  ledger.decide('c', { state: 'approved', decidedAt: 41 });
  const failed = ledger.fail('c', 42, 'E_EXTENSION_DOWNLOAD_FAILED');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.failureCode, 'E_EXTENSION_DOWNLOAD_FAILED');
  assert.equal(failed.executedAt, 42);
  assert.throws(
    () =>
      ledger.open({
        id: 'c',
        slotId: 'ai',
        action: 'unload',
        version: '1.0.0',
        nodeId: 'node-a',
        details: { version: '1.0.0' },
        requestedAt: 43,
      }),
    (error: unknown) =>
      error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
  );
  assert.throws(
    () => ledger.complete('missing', 43),
    (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
  );
  assert.throws(
    () => ledger.fail('missing', 43, 'E_INTERNAL'),
    (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
  );

  const fourth = ledger.open({
    id: 'd',
    slotId: 'ai',
    action: 'unload',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt: 50,
  });
  assert.equal(fourth.state, 'pending');
  assert.deepEqual(ledger.list().map((record) => record.id), ['c', 'd']);
});

test('install waits for approval before any download request is made', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const gateCalls: ExtensionLifecycleApprovalRequest[] = [];
  let nextDecision: ExtensionGateDecision = { decision: 'pending', reason: 'awaiting change approval' };
  const gate: ExtensionLifecycleGate = {
    authorize(request) {
      gateCalls.push(request);
      return nextDecision;
    },
  };
  const ts = await startServer({
    lifecycle: {
      nodeId: 'node-a',
      registries: [{ url: registry.url }],
      approvals: { gate, actions: ['install'] },
    },
  });
  try {
    const pending = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    const approval = approvalOf(pending);
    assert.equal(approval.slotId, 'ai');
    assert.equal(approval.action, 'install');
    assert.equal(approval.version, '1.0.0');
    assert.equal(approval.nodeId, 'node-a');
    assert.equal(approval.state, 'pending');
    assert.equal(approval.requestReason, 'awaiting change approval');
    assert.equal(typeof approval.requestedAt, 'number');
    assert.deepEqual(approval.details, { version: '1.0.0' });
    assert.equal(registry.requests.length, 0);
    assert.equal(gateCalls.length, 1);
    assert.equal(gateCalls[0]?.id, approval.id);
    assert.equal(gateCalls[0]?.slotId, 'ai');
    assert.equal(gateCalls[0]?.action, 'install');
    assert.equal(gateCalls[0]?.version, '1.0.0');
    assert.equal(gateCalls[0]?.nodeId, 'node-a');
    assert.deepEqual(gateCalls[0]?.details, { version: '1.0.0' });
    assert.equal(typeof gateCalls[0]?.requestedAt, 'number');

    const untouched = await call(ts.base, 'GET', '/control/extensions/lifecycle/ai/snapshot');
    assertProblem(untouched, 404, 'E_NOT_FOUND');
    const listed = resultsOf(await call(ts.base, 'GET', '/control/extensions/lifecycle/approvals'));
    assert.equal((listed['approvals'] as readonly ApprovalRecord[]).length, 1);
    const fetched = resultsOf(
      await call(ts.base, 'GET', `/control/extensions/lifecycle/approvals/${approval.id}`),
    );
    assert.deepEqual(fetched['approval'], approval);

    const approved = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approval.id}/approve`,
      { decidedBy: 'alice', reason: 'cab approved' },
    );
    const resolved = resultsOf(approved);
    const decided = resolved['approval'] as ApprovalRecord;
    assert.equal(decided.id, approval.id);
    assert.equal(decided.state, 'approved');
    assert.equal(decided.decidedBy, 'alice');
    assert.equal(decided.reason, 'cab approved');
    assert.equal(decided.requestReason, 'awaiting change approval');
    assert.equal(typeof decided.decidedAt, 'number');
    assert.equal(typeof decided.executedAt, 'number');
    assert.equal((resolved['snapshot'] as SnapshotRecord).state, 'installed');
    assert.equal((resolved['snapshot'] as SnapshotRecord).installedVersions[0], '1.0.0');
    assert.ok(registry.requests.length > 0);

    const again = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approval.id}/approve`,
    );
    const againBody = assertProblem(again, 409, 'E_EXTENSION_APPROVAL_STATE');
    assert.equal(contextOf(againBody)['approvalId'], approval.id);
    assert.equal(contextOf(againBody)['state'], 'approved');
    const rejectAgain = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approval.id}/reject`,
    );
    assertProblem(rejectAgain, 409, 'E_EXTENSION_APPROVAL_STATE');

    const fetchedAgain = resultsOf(
      await call(ts.base, 'GET', `/control/extensions/lifecycle/approvals/${approval.id}`),
    );
    assert.equal((fetchedAgain['approval'] as ApprovalRecord).state, 'approved');

    const missing = await call(ts.base, 'GET', '/control/extensions/lifecycle/approvals/nope');
    const missingBody = assertProblem(missing, 404, 'E_NOT_FOUND');
    assert.equal(contextOf(missingBody)['approvalId'], 'nope');
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/approvals/nope/approve'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/approvals/nope/reject'),
      404,
      'E_NOT_FOUND',
    );

    nextDecision = { decision: 'pending' };
    const detailed = await call(ts.base, 'POST', '/control/extensions/lifecycle/workbench/install', {
      version: '1.2.3',
      packageName: 'custom-ext',
      registry: 'https://registry.example.invalid',
      entry: 'dist/index.js',
    });
    const detailedApproval = approvalOf(detailed);
    assert.deepEqual(detailedApproval.details, {
      version: '1.2.3',
      packageName: 'custom-ext',
      registry: 'https://registry.example.invalid',
      entry: 'dist/index.js',
    });
    assert.equal(detailedApproval.requestReason, undefined);
    const rejected = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${detailedApproval.id}/reject`,
      { decidedBy: 'bob', reason: 'not needed' },
    );
    const rejectedResults = resultsOf(rejected);
    const rejectedRecord = rejectedResults['approval'] as ApprovalRecord;
    assert.equal(rejectedRecord.state, 'rejected');
    assert.equal(rejectedRecord.decidedBy, 'bob');
    assert.equal(rejectedRecord.reason, 'not needed');
    assert.equal(rejectedResults['snapshot'], undefined);
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('gate denial, allow and malformed answers map to catalogue problems', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const responses: unknown[] = [];
  const gate: ExtensionLifecycleGate = {
    authorize() {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      if (next === 'THROW_STRING') throw 'plain failure';
      return next as ExtensionGateDecision;
    },
  };
  const ts = await startServer({
    lifecycle: { nodeId: 'node-a', registries: [{ url: registry.url }], approvals: { gate } },
  });
  try {
    responses.push({ decision: 'deny' });
    const deniedNoReason = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    const noReasonBody = assertProblem(deniedNoReason, 403, 'E_EXTENSION_APPROVAL_DENIED');
    assert.equal(
      noReasonBody['detail'],
      'extension approval gate denied install on slot ai',
    );
    const noReasonContext = contextOf(noReasonBody);
    assert.equal(noReasonContext['slotId'], 'ai');
    assert.equal(noReasonContext['action'], 'install');
    assert.equal(noReasonContext['version'], '1.0.0');
    assert.equal(noReasonContext['reason'], undefined);

    responses.push({ decision: 'deny', reason: 'policy forbids it' });
    const deniedReason = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    const reasonBody = assertProblem(deniedReason, 403, 'E_EXTENSION_APPROVAL_DENIED');
    assert.equal(
      reasonBody['detail'],
      'extension approval gate denied install on slot ai: policy forbids it',
    );
    assert.equal(contextOf(reasonBody)['reason'], 'policy forbids it');
    assert.equal(registry.requests.length, 0);
    const approvals = resultsOf(await call(ts.base, 'GET', '/control/extensions/lifecycle/approvals'));
    assert.deepEqual(approvals['approvals'], []);

    responses.push({ decision: 'allow', reason: 'fast track' });
    const allowed = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', { version: '1.0.0' }),
    );
    assert.equal(allowed.state, 'installed');
    assert.ok(registry.requests.length > 0);
    responses.push({ decision: 'allow' });
    const loaded = snapshotOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/load', { version: '1.0.0' }),
    );
    assert.equal(loaded.state, 'loaded');
    const stillEmpty = resultsOf(await call(ts.base, 'GET', '/control/extensions/lifecycle/approvals'));
    assert.deepEqual(stillEmpty['approvals'], []);

    const failures: unknown[] = [
      { decision: 'maybe' },
      { decision: 'allow', extra: true },
      { decision: 'pending', reason: 5 },
      { decision: 'pending', reason: 'x'.repeat(1025) },
      null,
      undefined,
      new Error('gate exploded'),
      'THROW_STRING',
    ];
    for (const failure of failures) {
      responses.push(failure);
      const result = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/stop', {
        version: '1.0.0',
      });
      const body = assertProblem(result, 502, 'E_EXTENSION_APPROVAL_GATE_FAILED');
      const context = contextOf(body);
      assert.equal(context['slotId'], 'ai');
      assert.equal(context['action'], 'stop');
      assert.equal(context['version'], '1.0.0');
      assert.equal(typeof context['gateError'], 'string');
      assert.ok((context['gateError'] as string).length > 0);
      if (failure === 'THROW_STRING') {
        assert.equal(context['gateError'], 'plain failure');
      }
    }
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('every lifecycle action can be deferred and executed after approval', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('ai', '2.0.0', { 'index.js': extensionSource('2.0.0') });
  registry.publish('monitor', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const gateCalls: ExtensionLifecycleApprovalRequest[] = [];
  const gate: ExtensionLifecycleGate = {
    authorize(request) {
      gateCalls.push(request);
      return { decision: 'pending' };
    },
  };
  const ts = await startServer({
    lifecycle: { nodeId: 'node-a', registries: [{ url: registry.url }], approvals: { gate } },
  });
  try {
    const awaitApproval = async (path: string, body?: unknown): Promise<ApprovalRecord> => {
      const result = await call(ts.base, 'POST', path, body);
      return approvalOf(result);
    };
    const approve = async (approvalId: string): Promise<Record<string, unknown>> => {
      return resultsOf(
        await call(ts.base, 'POST', `/control/extensions/lifecycle/approvals/${approvalId}/approve`),
      );
    };
    const reject = async (approvalId: string): Promise<ApprovalRecord> => {
      return approvalOf(
        await call(ts.base, 'POST', `/control/extensions/lifecycle/approvals/${approvalId}/reject`),
        200,
      );
    };

    const earlyRestart = await awaitApproval('/control/extensions/lifecycle/monitor/restart');
    assert.equal(earlyRestart.action, 'restart');
    assert.equal(earlyRestart.version, '');
    assert.deepEqual(earlyRestart.details, {});
    assert.equal(gateCalls[0]?.version, '');

    const rejectedEarly = await reject(earlyRestart.id);
    assert.equal(rejectedEarly.state, 'rejected');

    const install = await awaitApproval('/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    const installed = await approve(install.id);
    assert.equal((installed['snapshot'] as SnapshotRecord).state, 'installed');

    const load = await awaitApproval('/control/extensions/lifecycle/ai/load', { version: '1.0.0' });
    const loaded = await approve(load.id);
    assert.equal((loaded['snapshot'] as SnapshotRecord).state, 'loaded');

    const start = await awaitApproval('/control/extensions/lifecycle/ai/start', {
      version: '1.0.0',
    });
    const started = await approve(start.id);
    assert.equal((started['snapshot'] as SnapshotRecord).state, 'active');

    const restart = await awaitApproval('/control/extensions/lifecycle/ai/restart');
    assert.equal(restart.version, '1.0.0');
    assert.deepEqual(restart.details, {});
    assert.equal(gateCalls[gateCalls.length - 1]?.action, 'restart');
    const restarted = await approve(restart.id);
    assert.equal((restarted['snapshot'] as SnapshotRecord).state, 'active');

    const explicitRestart = await awaitApproval('/control/extensions/lifecycle/ai/restart', {
      version: '1.0.0',
    });
    assert.deepEqual(explicitRestart.details, { version: '1.0.0' });
    const restartedExplicit = await approve(explicitRestart.id);
    assert.equal((restartedExplicit['snapshot'] as SnapshotRecord).state, 'active');

    const stop = await awaitApproval('/control/extensions/lifecycle/ai/stop', {
      version: '1.0.0',
    });
    assert.equal(((await approve(stop.id))['snapshot'] as SnapshotRecord).state, 'loaded');

    const unload = await awaitApproval('/control/extensions/lifecycle/ai/unload', {
      version: '1.0.0',
    });
    assert.equal(((await approve(unload.id))['snapshot'] as SnapshotRecord).state, 'installed');

    const uninstall = await awaitApproval('/control/extensions/lifecycle/ai/uninstall', {
      version: '1.0.0',
    });
    assert.equal(((await approve(uninstall.id))['snapshot'] as SnapshotRecord).state, 'absent');

    const reinstall = await awaitApproval('/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    await approve(reinstall.id);
    const restartAgain = await awaitApproval('/control/extensions/lifecycle/ai/start', {
      version: '1.0.0',
    });
    await approve(restartAgain.id);
    const rolling = await awaitApproval('/control/extensions/lifecycle/ai/rolling-update', {
      version: '2.0.0',
      nodes: ['node-a'],
      policy: 'all',
      packageName: 'ai',
      registry: registry.url,
      entry: 'index.js',
    });
    assert.equal(rolling.action, 'rollingUpdate');
    assert.equal(rolling.version, '2.0.0');
    assert.deepEqual(rolling.details, {
      version: '2.0.0',
      nodes: ['node-a'],
      policy: 'all',
      packageName: 'ai',
      registry: registry.url,
      entry: 'index.js',
    });
    const rollResult = await approve(rolling.id);
    const rollout = rollResult['rollout'] as RolloutResultRecord;
    assert.equal(rollout.promoted, true);
    assert.equal(rollout.verdict.phase, 'promoted');
    assert.equal(rollout.snapshot.activeVersion, '2.0.0');
    const resolvedApproval = rollResult['approval'] as ApprovalRecord;
    assert.equal(resolvedApproval.state, 'approved');
    assert.equal(typeof resolvedApproval.executedAt, 'number');
    assert.equal(rollResult['snapshot'], undefined);

    const bareRolling = await awaitApproval('/control/extensions/lifecycle/monitor/rolling-update', {
      version: '1.0.0',
      nodes: ['node-a'],
    });
    assert.deepEqual(bareRolling.details, { version: '1.0.0', nodes: ['node-a'] });
    const bareResult = await approve(bareRolling.id);
    const bareRollout = bareResult['rollout'] as RolloutResultRecord;
    assert.equal(bareRollout.promoted, true);
    assert.equal(bareRollout.verdict.phase, 'promoted');

    const finalApprovals = resultsOf(
      await call(ts.base, 'GET', '/control/extensions/lifecycle/approvals'),
    )['approvals'] as readonly ApprovalRecord[];
    assert.ok(finalApprovals.length >= 10);
    assert.equal(finalApprovals.filter((record) => record.state === 'approved').length >= 8, true);
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('gate filtering, missing lifecycle configuration and approval refusals', async () => {
  const noLifecycle = await startServer();
  try {
    for (const [method, path] of [
      ['GET', '/control/extensions/lifecycle/approvals'],
      ['GET', '/control/extensions/lifecycle/approvals/x'],
      ['POST', '/control/extensions/lifecycle/approvals/x/approve'],
      ['POST', '/control/extensions/lifecycle/approvals/x/reject'],
    ] as const) {
      assertProblem(await call(noLifecycle.base, method, path), 503, 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
    }
  } finally {
    await noLifecycle.close();
  }

  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const noGate = await startServer({
    lifecycle: { registries: [{ url: registry.url }] },
  });
  try {
    const empty = resultsOf(await call(noGate.base, 'GET', '/control/extensions/lifecycle/approvals'));
    assert.deepEqual(empty['approvals'], []);
    assertProblem(
      await call(noGate.base, 'GET', '/control/extensions/lifecycle/approvals/x'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(noGate.base, 'POST', '/control/extensions/lifecycle/approvals/x/approve'),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(noGate.base, 'POST', '/control/extensions/lifecycle/approvals/x/reject'),
      404,
      'E_NOT_FOUND',
    );
  } finally {
    await noGate.close();
  }

  const gateCalls: ExtensionLifecycleApprovalRequest[] = [];
  const startOnlyGate: ExtensionLifecycleGate = {
    authorize(request) {
      gateCalls.push(request);
      return { decision: 'pending' };
    },
  };
  const filtered = await startServer({
    lifecycle: {
      nodeId: 'node-a',
      registries: [{ url: registry.url }],
      approvals: { gate: startOnlyGate, actions: ['start'] },
    },
  });
  try {
    const installed = snapshotOf(
      await call(filtered.base, 'POST', '/control/extensions/lifecycle/ai/install', {
        version: '1.0.0',
      }),
    );
    assert.equal(installed.state, 'installed');
    const loaded = snapshotOf(
      await call(filtered.base, 'POST', '/control/extensions/lifecycle/ai/load', {
        version: '1.0.0',
      }),
    );
    assert.equal(loaded.state, 'loaded');
    assert.equal(gateCalls.length, 0);
    const gated = await call(filtered.base, 'POST', '/control/extensions/lifecycle/ai/start', {
      version: '1.0.0',
    });
    const approval = approvalOf(gated);
    assert.equal(approval.action, 'start');
    assert.equal(gateCalls.length, 1);
    assert.equal(gateCalls[0]?.action, 'start');

    const badBody = await call(
      filtered.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approval.id}/approve`,
      { extra: true },
    );
    assertProblem(badBody, 400, 'E_VALIDATION_FAILED');
    const badReject = await call(
      filtered.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approval.id}/reject`,
      { decidedBy: 5 },
    );
    assertProblem(badReject, 400, 'E_VALIDATION_FAILED');
  } finally {
    await filtered.close();
  }

  const failingDownloader = {
    download(): Promise<never> {
      return Promise.reject(new Error('disk full'));
    },
  };
  const failureGate: ExtensionLifecycleGate = {
    authorize() {
      return { decision: 'pending' };
    },
  };
  const failing = await startServer({
    lifecycle: {
      nodeId: 'node-a',
      downloader: failingDownloader,
      approvals: { gate: failureGate },
    },
  });
  try {
    const pendingInstall = approvalOf(
      await call(failing.base, 'POST', '/control/extensions/lifecycle/ai/install', {
        version: '1.0.0',
      }),
    );
    const failed = await call(
      failing.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${pendingInstall.id}/approve`,
    );
    assertProblem(failed, 500, 'E_INTERNAL');
    const record = resultsOf(
      await call(
        failing.base,
        'GET',
        `/control/extensions/lifecycle/approvals/${pendingInstall.id}`,
      ),
    )['approval'] as ApprovalRecord;
    assert.equal(record.state, 'failed');
    assert.equal(record.failureCode, 'E_INTERNAL');
    assert.equal(typeof record.executedAt, 'number');

    const pendingLoad = approvalOf(
      await call(failing.base, 'POST', '/control/extensions/lifecycle/ai/load', {
        version: '9.9.9',
      }),
    );
    const refused = await call(
      failing.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${pendingLoad.id}/approve`,
    );
    const refusedBody = assertProblem(refused, 404, 'E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION');
    assert.equal(contextOf(refusedBody)['version'], '9.9.9');
    const failedLoad = resultsOf(
      await call(failing.base, 'GET', `/control/extensions/lifecycle/approvals/${pendingLoad.id}`),
    )['approval'] as ApprovalRecord;
    assert.equal(failedLoad.state, 'failed');
    assert.equal(failedLoad.failureCode, 'E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION');
  } finally {
    await failing.close();
    await registry.close();
  }
});

test('surface approve and reject accept an explicit root and pending queue cap', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const root = mkdtempSync(join(tmpdir(), 'novadb-extapproval-surface-'));
  const gate: ExtensionLifecycleGate = {
    authorize() {
      return { decision: 'pending' };
    },
  };
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-surface',
      rootDirectory: root,
      registries: [{ url: registry.url }],
      approvals: { gate },
    },
    '/unused/default',
  );
  try {
    const first = await surface.install('ai', { version: '1.0.0' });
    assert.equal(first.status, 'pending');
    if (first.status !== 'pending') assert.fail('expected pending');
    assert.equal(surface.approval(first.approval.id)?.state, 'pending');
    assert.equal(surface.approval('missing'), null);
    const loaded = await surface.load('ai', { version: '1.0.0' });
    assert.equal(loaded.status, 'pending');
    const approved = await surface.approve(first.approval.id, {});
    assert.ok('snapshot' in approved);
    assert.equal(approved.snapshot.state, 'installed');
    assert.equal(surface.approvals().length, 2);
    assert.equal(surface.snapshot('ai')?.state, 'installed');
    const pendingLoad = surface.approvals().find((record) => record.action === 'load');
    assert.ok(pendingLoad !== undefined);
    const rejected = surface.reject(pendingLoad.id, {});
    assert.equal(rejected.state, 'rejected');

    let pendingId: string | null = null;
    for (let index = 0; index < MAX_EXTENSION_APPROVAL_RECORDS; index += 1) {
      const outcome = await surface.load('ai', { version: '1.0.0' });
      assert.equal(outcome.status, 'pending');
      if (outcome.status !== 'pending') assert.fail('expected pending');
      pendingId = outcome.approval.id;
    }
    assert.ok(pendingId !== null);
    await assert.rejects(
      () => surface.load('ai', { version: '1.0.0' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_EXTENSION_APPROVAL_LIMIT',
    );
    surface.reject(pendingId, {});
    const afterEviction = await surface.load('ai', { version: '1.0.0' });
    assert.equal(afterEviction.status, 'pending');
  } finally {
    rmSync(root, { recursive: true, force: true });
    await registry.close();
  }
});

function baseApprovalRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'approval-1',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    state: 'pending',
    requestedAt: 1_000,
    ...overrides,
  };
}

function signatureOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { approver: 'alice', decidedAt: 1_010, ...overrides };
}

function assertStoreError(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => {
    if (!(error instanceof NovaError) || error.code !== code) return false;
    assert.equal(error.status, 500);
    return true;
  });
}

test('approval ledger persists mutations atomically and restores them on restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-store-'));
  try {
    const file = join(root, 'nested', 'approvals.json');
    let now = 1_100;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => now });
    assert.equal(ledger.get('a'), null);
    const first = ledger.open({
      id: 'a',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 1_000,
      requestReason: 'change window',
    });
    assert.equal(first.state, 'pending');
    const second = ledger.open({
      id: 'b',
      slotId: 'monitor',
      action: 'load',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 1_100,
    });
    assert.equal(second.state, 'pending');
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(stored.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.deepEqual(
      stored.records.map((record) => record['id']),
      ['a', 'b'],
    );
    assert.equal(statSync(file).mode & 0o777, 0o600);

    now = 1_200;
    const approved = ledger.decide('a', {
      state: 'approved',
      decidedAt: 1_201,
      decidedBy: 'alice',
      reason: 'cab approved',
    });
    assert.equal(approved.state, 'approved');
    const completed = ledger.complete('a', 1_202);
    assert.equal(completed.executedAt, 1_202);
    const rejected = ledger.decide('b', { state: 'rejected', decidedAt: 1_203, decidedBy: 'bob' });
    assert.equal(rejected.state, 'rejected');

    const restored = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => now });
    assert.deepEqual(restored.list(), ledger.list());
    assert.deepEqual(
      restored.list().map((record) => record.state),
      ['approved', 'rejected'],
    );
    assert.equal(restored.get('a')?.requestReason, 'change window');
    assert.equal(restored.get('a')?.decidedBy, 'alice');
    assert.equal(restored.get('a')?.reason, 'cab approved');
    assert.equal(restored.get('a')?.decidedAt, 1_201);
    assert.equal(restored.get('a')?.executedAt, 1_202);
    assert.equal(restored.get('b')?.decidedBy, 'bob');
    assert.equal(restored.get('b')?.executedAt, undefined);

    restored.open({
      id: 'c',
      slotId: 'ai',
      action: 'start',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 1_210,
    });
    restored.decide('c', { state: 'approved', decidedAt: 1_211 });
    restored.fail('c', 1_212, 'E_EXTENSION_LOAD_FAILED');

    const reloaded = new ExtensionApprovalLedger({ file });
    assert.equal(reloaded.get('c')?.state, 'failed');
    assert.equal(reloaded.get('c')?.failureCode, 'E_EXTENSION_LOAD_FAILED');
    assert.equal(reloaded.get('c')?.decidedAt, 1_211);
    assert.equal(reloaded.get('c')?.executedAt, 1_212);
    assert.deepEqual(
      reloaded.list().map((record) => record.id),
      ['a', 'b', 'c'],
    );

    const bounded = new ExtensionApprovalLedger({ file, maxRecords: 2, now: () => now });
    assert.deepEqual(
      bounded.list().map((record) => record.id),
      ['b', 'c'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pending approvals expire deterministically after the TTL and stop being decidable', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-ttl-'));
  try {
    const file = join(root, 'approvals.json');
    let now = 2_000;
    const ledger = new ExtensionApprovalLedger({
      file,
      ttlMs: 1_000,
      maxRecords: 2,
      now: () => now,
    });
    ledger.open({
      id: 'old',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 2_000,
    });
    now = 2_999;
    assert.equal(ledger.get('old')?.state, 'pending');
    assert.equal(ledger.get('old')?.expiredAt, undefined);
    now = 3_000;
    const expired = ledger.get('old');
    assert.equal(expired?.state, 'expired');
    assert.equal(expired?.expiredAt, 3_000);
    assert.equal(ledger.list()[0]?.state, 'expired');
    assert.throws(
      () => ledger.decide('old', { state: 'approved', decidedAt: 3_001 }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_STATE' &&
        error.context?.['state'] === 'expired',
    );
    for (const stamp of [
      () => ledger.complete('old', 3_001),
      () => ledger.fail('old', 3_001, 'E_INTERNAL'),
    ]) {
      assert.throws(stamp, (error: unknown) => {
        return (
          error instanceof NovaError &&
          error.code === 'E_EXTENSION_APPROVAL_STATE' &&
          error.context?.['state'] === 'expired'
        );
      });
    }

    ledger.open({
      id: 'newer',
      slotId: 'ai',
      action: 'load',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 3_000,
    });
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      records: readonly Record<string, unknown>[];
    };
    assert.equal(persisted.records[0]?.['state'], 'expired');
    assert.equal(persisted.records[0]?.['expiredAt'], 3_000);

    now = 3_001;
    const latest = ledger.open({
      id: 'newest',
      slotId: 'ai',
      action: 'start',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 3_001,
    });
    assert.equal(latest.state, 'pending');
    assert.deepEqual(
      ledger.list().map((record) => record.id),
      ['newer', 'newest'],
    );
    const afterEviction = JSON.parse(readFileSync(file, 'utf8')) as {
      records: readonly Record<string, unknown>[];
    };
    assert.deepEqual(
      afterEviction.records.map((record) => record.id),
      ['newer', 'newest'],
    );
    assert.equal(afterEviction.records[0]?.['state'], 'pending');

    const restarted = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => 4_000 });
    assert.equal(restarted.get('newer')?.state, 'expired');
    assert.equal(restarted.get('newer')?.expiredAt, 4_000);
    assert.equal(restarted.get('newest')?.state, 'pending');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approval store refuses corrupt documents and malformed records with named errors', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-corrupt-'));
  try {
    assertConfigError(
      () => new ExtensionApprovalStore(null as unknown as string),
      'extensionApprovals.file',
    );
    assertConfigError(() => new ExtensionApprovalStore(''), 'extensionApprovals.file');
    const missing = join(root, 'missing', 'approvals.json');
    const store = new ExtensionApprovalStore(missing);
    assert.equal(store.file, missing);
    assert.deepEqual(store.read(), { records: [], alarmActivity: [] });

    const directory = join(root, 'directory');
    mkdirSync(directory);
    assertStoreError(
      () => new ExtensionApprovalLedger({ file: directory }),
      'E_EXTENSION_APPROVAL_STORE_FAILED',
    );

    const file = join(root, 'ledger.json');
    const rejected = baseApprovalRecord({ state: 'rejected', decidedAt: 1_010 });
    const failed = baseApprovalRecord({
      state: 'failed',
      decidedAt: 1_010,
      executedAt: 1_011,
      failureCode: 'E_INTERNAL',
    });
    const approved = baseApprovalRecord({ state: 'approved', decidedAt: 1_010 });
    const expired = baseApprovalRecord({ state: 'expired', expiredAt: 2_000 });
    const documents: unknown[] = [
      '{not json',
      { schema: EXTENSION_APPROVAL_STORE_SCHEMA + 1, records: [] },
      { schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: {} },
      { schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: [5] },
      { schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: [baseApprovalRecord(), baseApprovalRecord()] },
    ];
    const invalidRecords: Record<string, unknown>[] = [
      baseApprovalRecord({ extra: true }),
      baseApprovalRecord({ id: 5 }),
      baseApprovalRecord({ id: '' }),
      baseApprovalRecord({ id: 'x'.repeat(129) }),
      baseApprovalRecord({ slotId: 5 }),
      baseApprovalRecord({ slotId: 'cache' }),
      baseApprovalRecord({ action: 5 }),
      baseApprovalRecord({ action: 'explode' }),
      baseApprovalRecord({ version: 5 }),
      baseApprovalRecord({ version: '1 0' }),
      baseApprovalRecord({ nodeId: 5 }),
      baseApprovalRecord({ nodeId: '' }),
      baseApprovalRecord({ nodeId: 'x'.repeat(215) }),
      baseApprovalRecord({ details: 5 }),
      baseApprovalRecord({ state: 5 }),
      baseApprovalRecord({ state: 'ghost' }),
      baseApprovalRecord({ requestedAt: '1' }),
      baseApprovalRecord({ requestedAt: 1.5 }),
      baseApprovalRecord({ requestedAt: -1 }),
      baseApprovalRecord({ requestReason: 5 }),
      baseApprovalRecord({ requestReason: '' }),
      baseApprovalRecord({ requestReason: 'x'.repeat(1_025) }),
      { ...rejected, decidedBy: 5 },
      { ...rejected, decidedBy: '' },
      { ...rejected, decidedBy: 'x'.repeat(129) },
      { ...rejected, reason: 5 },
      { ...rejected, reason: '' },
      { ...rejected, reason: 'x'.repeat(1_025) },
      { ...rejected, decidedAt: 'x' },
      { ...rejected, decidedAt: 1.5 },
      { ...rejected, decidedAt: -1 },
      { ...approved, executedAt: 'x' },
      { ...approved, executedAt: 1.5 },
      { ...approved, executedAt: -1 },
      { ...expired, expiredAt: 'x' },
      { ...expired, expiredAt: 1.5 },
      { ...expired, expiredAt: -1 },
      { ...failed, failureCode: 5 },
      { ...failed, failureCode: 'E_NOT_A_CODE' },
      baseApprovalRecord({ decidedAt: 1_010 }),
      baseApprovalRecord({ decidedBy: 'alice' }),
      baseApprovalRecord({ reason: 'why' }),
      baseApprovalRecord({ executedAt: 1_011 }),
      baseApprovalRecord({ failureCode: 'E_INTERNAL' }),
      baseApprovalRecord({ expiredAt: 2_000 }),
      baseApprovalRecord({ state: 'approved' }),
      baseApprovalRecord({ state: 'approved', decidedAt: 1_010, failureCode: 'E_INTERNAL' }),
      baseApprovalRecord({ state: 'approved', decidedAt: 1_010, expiredAt: 2_000 }),
      baseApprovalRecord({ state: 'rejected' }),
      baseApprovalRecord({ state: 'rejected', decidedAt: 1_010, executedAt: 1_011 }),
      baseApprovalRecord({ state: 'rejected', decidedAt: 1_010, failureCode: 'E_INTERNAL' }),
      baseApprovalRecord({ state: 'rejected', decidedAt: 1_010, expiredAt: 2_000 }),
      baseApprovalRecord({ state: 'failed', executedAt: 1_011, failureCode: 'E_INTERNAL' }),
      baseApprovalRecord({ state: 'failed', decidedAt: 1_010, failureCode: 'E_INTERNAL' }),
      baseApprovalRecord({ state: 'failed', decidedAt: 1_010, executedAt: 1_011 }),
      baseApprovalRecord({
        state: 'failed',
        decidedAt: 1_010,
        executedAt: 1_011,
        failureCode: 'E_INTERNAL',
        expiredAt: 2_000,
      }),
      baseApprovalRecord({ state: 'expired' }),
      { ...expired, decidedAt: 1_010 },
      { ...expired, decidedBy: 'alice' },
      { ...expired, reason: 'why' },
      { ...expired, executedAt: 1_011 },
      { ...expired, failureCode: 'E_INTERNAL' },
      baseApprovalRecord({ requiredApprovals: 0 }),
      baseApprovalRecord({ requiredApprovals: 6 }),
      baseApprovalRecord({ requiredApprovals: 1.5 }),
      baseApprovalRecord({ requiredApprovals: '2' }),
      baseApprovalRecord({ requiredApprovals: null }),
      baseApprovalRecord({ requestedBy: 5 }),
      baseApprovalRecord({ requestedBy: '' }),
      baseApprovalRecord({ requestedBy: 'x'.repeat(129) }),
      baseApprovalRecord({ signatures: 5 }),
      baseApprovalRecord({ signatures: {} }),
      baseApprovalRecord({ signatures: [5] }),
      baseApprovalRecord({ signatures: [{ approver: 'alice' }] }),
      baseApprovalRecord({ signatures: [{ approver: 'alice', decidedAt: 1_010, extra: true }] }),
      baseApprovalRecord({ signatures: [{ approver: 5, decidedAt: 1_010 }] }),
      baseApprovalRecord({ signatures: [{ approver: '', decidedAt: 1_010 }] }),
      baseApprovalRecord({ signatures: [{ approver: 'x'.repeat(129), decidedAt: 1_010 }] }),
      baseApprovalRecord({ signatures: [{ approver: 'alice', decidedAt: 1_010, reason: '' }] }),
      baseApprovalRecord({ signatures: [{ approver: 'alice', decidedAt: 1_010, reason: 'x'.repeat(1_025) }] }),
      baseApprovalRecord({ signatures: [{ approver: 'alice', decidedAt: -1 }] }),
      baseApprovalRecord({ signatures: [{ approver: 'alice', decidedAt: 1.5 }] }),
      baseApprovalRecord({ signatures: [signatureOf()] }),
      baseApprovalRecord({
        requiredApprovals: 2,
        signatures: [signatureOf(), signatureOf({ approver: 'bob' })],
      }),
      baseApprovalRecord({
        requiredApprovals: 2,
        signatures: [signatureOf(), signatureOf({ decidedAt: 1_011 })],
      }),
      baseApprovalRecord({
        requiredApprovals: 2,
        signatures: [signatureOf()],
        state: 'approved',
        decidedAt: 1_011,
      }),
      baseApprovalRecord({ requiredApprovals: 2, state: 'approved', decidedAt: 1_010 }),
      baseApprovalRecord({
        requiredApprovals: 2,
        signatures: [signatureOf(), { decidedAt: 1_011 }],
        state: 'approved',
        decidedAt: 1_011,
      }),
      baseApprovalRecord({
        signatures: [signatureOf(), signatureOf({ approver: 'bob' })],
        state: 'approved',
        decidedAt: 1_011,
      }),
      baseApprovalRecord({
        signatures: [signatureOf()],
        state: 'rejected',
        decidedAt: 1_011,
      }),
      baseApprovalRecord({
        requiredApprovals: 2,
        signatures: [signatureOf(), signatureOf({ approver: 'bob' })],
        state: 'rejected',
        decidedAt: 1_011,
      }),
      baseApprovalRecord({
        requiredApprovals: 2,
        signatures: [signatureOf()],
        state: 'failed',
        decidedAt: 1_011,
        executedAt: 1_012,
        failureCode: 'E_INTERNAL',
      }),
      baseApprovalRecord({
        requiredApprovals: 2,
        signatures: [signatureOf(), signatureOf({ approver: 'bob' })],
        state: 'expired',
        expiredAt: 2_000,
      }),
    ];
    for (const record of invalidRecords) {
      documents.push({ schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: [record] });
    }
    for (const document of documents) {
      writeFileSync(file, typeof document === 'string' ? document : JSON.stringify(document), 'utf8');
      assertStoreError(
        () => new ExtensionApprovalLedger({ file }),
        'E_EXTENSION_APPROVAL_STORE_CORRUPT',
      );
    }

    const valid = [
      baseApprovalRecord({ id: 'v-pending' }),
      { ...approved, id: 'v-approved' },
      { ...rejected, id: 'v-rejected' },
      { ...failed, id: 'v-failed' },
      { ...expired, id: 'v-expired' },
      baseApprovalRecord({
        id: 'v-quorum-pending',
        requiredApprovals: 2,
        requestedBy: 'carol',
        signatures: [signatureOf()],
      }),
      baseApprovalRecord({
        id: 'v-quorum-approved',
        requiredApprovals: 2,
        state: 'approved',
        decidedAt: 1_020,
        decidedBy: 'bob',
        reason: 'second approval',
        signatures: [
          signatureOf(),
          signatureOf({ approver: 'bob', decidedAt: 1_020, reason: 'second approval' }),
        ],
      }),
    ];
    writeFileSync(
      file,
      JSON.stringify({ schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: valid }),
      'utf8',
    );
    const parsed = new ExtensionApprovalLedger({
      file,
      ttlMs: 1_000,
      now: () => 1_100,
    }).list();
    assert.deepEqual(
      parsed.map((record) => record.state),
      ['pending', 'approved', 'rejected', 'failed', 'expired', 'pending', 'approved'],
    );
    assert.equal(parsed[1]?.requiredApprovals, 1);
    assert.deepEqual(parsed[1]?.signatures, [{ decidedAt: 1_010 }]);
    assert.equal(parsed[5]?.requiredApprovals, 2);
    assert.equal(parsed[5]?.signatures.length, 1);
    assert.equal(parsed[5]?.requestedBy, 'carol');
    assert.deepEqual(
      parsed[6]?.signatures.map((signature) => signature.approver),
      ['alice', 'bob'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approval ledger rolls back when the durable document cannot be written', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-write-'));
  try {
    const blockedFile = join(root, 'blocked', 'approvals.json');
    mkdirSync(dirname(blockedFile), { recursive: true });
    mkdirSync(`${blockedFile}.tmp`);
    const blocked = new ExtensionApprovalLedger({ file: blockedFile });
    assertStoreError(
      () =>
        blocked.open({
          id: 'a',
          slotId: 'ai',
          action: 'install',
          version: '1.0.0',
          nodeId: 'node-a',
          details: { version: '1.0.0' },
          requestedAt: 10,
        }),
      'E_EXTENSION_APPROVAL_STORE_FAILED',
    );
    assert.equal(blocked.get('a'), null);
    assert.deepEqual(blocked.list(), []);
    rmSync(`${blockedFile}.tmp`, { recursive: true, force: true });
    const opened = blocked.open({
      id: 'a',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 10,
    });
    assert.equal(opened.state, 'pending');
    assert.equal(existsSync(blockedFile), true);

    const renameFile = join(root, 'rename', 'approvals.json');
    const renameLedger = new ExtensionApprovalLedger({ file: renameFile });
    mkdirSync(renameFile, { recursive: true });
    assertStoreError(
      () =>
        renameLedger.open({
          id: 'b',
          slotId: 'ai',
          action: 'load',
          version: '1.0.0',
          nodeId: 'node-a',
          details: { version: '1.0.0' },
          requestedAt: 11,
        }),
      'E_EXTENSION_APPROVAL_STORE_FAILED',
    );
    assert.equal(existsSync(`${renameFile}.tmp`), false);
    assertStoreError(() => renameLedger.get('b'), 'E_EXTENSION_APPROVAL_STORE_FAILED');
    rmSync(renameFile, { recursive: true, force: true });
    assert.equal(renameLedger.get('b'), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approval ledger options are validated', () => {
  for (const maxRecords of [0, -1, 1.5]) {
    assert.throws(
      () => new ExtensionApprovalLedger({ maxRecords }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionApprovals.maxRecords',
    );
  }
  for (const ttlMs of [999, 604_800_001, 1.5]) {
    assert.throws(
      () => new ExtensionApprovalLedger({ ttlMs }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionApprovals.ttlMs',
    );
  }
});

test('approval records survive a server restart and approve once after reload', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extapproval-restart-'));
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending', reason: 'restart test' }),
  };
  const lifecycle = {
    nodeId: 'node-r',
    registries: [{ url: registry.url }],
    approvals: { gate },
  };
  let server = createNovaServer(serverConfig(dir), { extensionLifecycle: lifecycle });
  let listening = await server.listen();
  let base = `http://${listening.host}:${listening.port}`;
  try {
    const pending = await call(base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    const approval = approvalOf(pending);
    assert.equal(approval.state, 'pending');
    assert.equal(registry.requests.length, 0);
    assert.equal(existsSync(join(dir, EXTENSION_APPROVAL_FILE)), true);
    await server.close();

    server = createNovaServer(serverConfig(dir), { extensionLifecycle: lifecycle });
    listening = await server.listen();
    base = `http://${listening.host}:${listening.port}`;
    const listed = resultsOf(await call(base, 'GET', '/control/extensions/lifecycle/approvals'));
    assert.equal((listed['approvals'] as readonly ApprovalRecord[]).length, 1);
    const restored = approvalOf(
      await call(base, 'GET', `/control/extensions/lifecycle/approvals/${approval.id}`),
      200,
    );
    assert.deepEqual(restored, approval);
    const approvedResult = await call(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approval.id}/approve`,
      { decidedBy: 'alice' },
    );
    const resolved = resultsOf(approvedResult);
    const decided = resolved['approval'] as ApprovalRecord;
    assert.equal(decided.state, 'approved');
    assert.equal(decided.decidedBy, 'alice');
    assert.equal(typeof decided.executedAt, 'number');
    assert.equal((resolved['snapshot'] as SnapshotRecord).state, 'installed');
    assert.ok(registry.requests.length > 0);
    const downloads = registry.requests.length;
    await server.close();

    server = createNovaServer(serverConfig(dir), { extensionLifecycle: lifecycle });
    listening = await server.listen();
    base = `http://${listening.host}:${listening.port}`;
    const afterReload = approvalOf(
      await call(base, 'GET', `/control/extensions/lifecycle/approvals/${approval.id}`),
      200,
    );
    assert.equal(afterReload.state, 'approved');
    assert.equal(afterReload.executedAt, decided.executedAt);
    assert.equal(registry.requests.length, downloads);
    assertProblem(
      await call(base, 'POST', `/control/extensions/lifecycle/approvals/${approval.id}/approve`),
      409,
      'E_EXTENSION_APPROVAL_STATE',
    );
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
    await registry.close();
  }
});

test('approval TTL expires a pending request over HTTP and blocks approval', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extapproval-http-ttl-'));
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
  };
  const lifecycle = {
    nodeId: 'node-t',
    registries: [{ url: registry.url }],
    approvals: { gate, ttlMs: 1_000 },
  };
  let server = createNovaServer(serverConfig(dir), { extensionLifecycle: lifecycle });
  let listening = await server.listen();
  let base = `http://${listening.host}:${listening.port}`;
  try {
    const pending = await call(base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    const approval = approvalOf(pending);
    const earlySweep = resultsOf(
      await call(base, 'POST', '/control/extensions/lifecycle/approvals/sweep'),
    );
    assert.equal(earlySweep['swept'], 0);
    assert.equal(
      (earlySweep['approvals'] as readonly ApprovalRecord[])[0]?.state,
      'pending',
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    const sweep = resultsOf(
      await call(base, 'POST', '/control/extensions/lifecycle/approvals/sweep'),
    );
    assert.equal(sweep['swept'], 1);
    const swept = sweep['approvals'] as readonly ApprovalRecord[];
    assert.equal(swept.length, 1);
    assert.equal(swept[0]?.state, 'expired');
    assert.equal(typeof swept[0]?.expiredAt, 'number');
    const persisted = JSON.parse(
      readFileSync(join(dir, EXTENSION_APPROVAL_FILE), 'utf8'),
    ) as { records: readonly Record<string, unknown>[] };
    assert.equal(persisted.records[0]?.['state'], 'expired');
    assert.equal(persisted.records[0]?.['expiredAt'], swept[0]?.expiredAt);
    const fetched = approvalOf(
      await call(base, 'GET', `/control/extensions/lifecycle/approvals/${approval.id}`),
      200,
    );
    assert.equal(fetched.state, 'expired');
    assert.equal(fetched.expiredAt, swept[0]?.expiredAt);
    const refused = await call(
      base,
      'POST',
      `/control/extensions/lifecycle/approvals/${approval.id}/approve`,
    );
    const refusedBody = assertProblem(refused, 409, 'E_EXTENSION_APPROVAL_STATE');
    assert.equal(contextOf(refusedBody)['state'], 'expired');
    assertProblem(
      await call(base, 'POST', `/control/extensions/lifecycle/approvals/${approval.id}/reject`),
      409,
      'E_EXTENSION_APPROVAL_STATE',
    );
    assert.equal(registry.requests.length, 0);
    await server.close();

    server = createNovaServer(serverConfig(dir), { extensionLifecycle: lifecycle });
    listening = await server.listen();
    base = `http://${listening.host}:${listening.port}`;
    const reloaded = approvalOf(
      await call(base, 'GET', `/control/extensions/lifecycle/approvals/${approval.id}`),
      200,
    );
    assert.equal(reloaded.state, 'expired');
    assert.equal(reloaded.expiredAt, fetched.expiredAt);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
    await registry.close();
  }
});

test('approval persistence failure answers 500 and leaves no request queued', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extapproval-http-store-'));
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
  };
  const server = createNovaServer(serverConfig(dir), {
    extensionLifecycle: {
      nodeId: 'node-f',
      registries: [{ url: registry.url }],
      approvals: { gate },
    },
  });
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  const blocker = join(dir, `${EXTENSION_APPROVAL_FILE}.tmp`);
  try {
    mkdirSync(blocker);
    const failed = await call(base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    assertProblem(failed, 500, 'E_EXTENSION_APPROVAL_STORE_FAILED');
    const listed = resultsOf(await call(base, 'GET', '/control/extensions/lifecycle/approvals'));
    assert.equal((listed['approvals'] as readonly ApprovalRecord[]).length, 0);
    assert.equal(registry.requests.length, 0);
    rmSync(blocker, { recursive: true, force: true });
    const retried = await call(base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    assert.equal(approvalOf(retried).state, 'pending');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
    await registry.close();
  }
});

test('approval settings accept quorum, approver allowlist and self-approval guard', () => {
  assert.equal(MIN_EXTENSION_APPROVAL_QUORUM, 1);
  assert.equal(MAX_EXTENSION_APPROVAL_QUORUM, 5);
  assert.equal(MAX_EXTENSION_APPROVAL_APPROVERS, 64);
  const defaults = parseExtensionApprovalSettings({ gate: sampleGate });
  assert.equal(defaults.requiredApprovals, 1);
  assert.equal(defaults.approvers, undefined);
  assert.equal(defaults.forbidSelfApproval, false);

  const governed = parseExtensionApprovalSettings({
    gate: sampleGate,
    requiredApprovals: 3,
    approvers: ['alice', 'bob'],
    forbidSelfApproval: true,
  });
  assert.equal(governed.requiredApprovals, 3);
  assert.deepEqual([...(governed.approvers ?? [])], ['alice', 'bob']);
  assert.equal(Object.isFrozen(governed.approvers), true);
  assert.equal(governed.forbidSelfApproval, true);
  assert.equal(Object.isFrozen(governed), true);

  for (const requiredApprovals of [0, 6, 1.5, -1, '2', null]) {
    assertConfigError(
      () => parseExtensionApprovalSettings({ gate: sampleGate, requiredApprovals }),
      'extensionLifecycle.approvals.requiredApprovals',
    );
  }
  for (const approvers of [
    [],
    'alice',
    5,
    null,
    [''],
    ['alice', 'alice'],
    ['x'.repeat(129)],
    [5],
    Array.from({ length: 65 }, (_, index) => `approver-${index}`),
  ]) {
    assertConfigError(
      () => parseExtensionApprovalSettings({ gate: sampleGate, approvers }),
      'extensionLifecycle.approvals.approvers',
    );
  }
  for (const forbidSelfApproval of [1, 'true', null, {}]) {
    assertConfigError(
      () => parseExtensionApprovalSettings({ gate: sampleGate, forbidSelfApproval }),
      'extensionLifecycle.approvals.forbidSelfApproval',
    );
  }
});

test('multi-approval ledger collects distinct signatures before approving and validates inputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-quorum-'));
  try {
    const file = join(root, 'approvals.json');
    const ledger = new ExtensionApprovalLedger({ file, now: () => 5_000 });
    for (const requiredApprovals of [0, 6, 1.5, '2']) {
      assert.throws(
        () =>
          ledger.open({
            id: 'bad',
            slotId: 'ai',
            action: 'install',
            version: '1.0.0',
            nodeId: 'node-a',
            details: { version: '1.0.0' },
            requestedAt: 4_000,
            requiredApprovals: requiredApprovals as number,
          }),
        (error: unknown) =>
          error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
      );
    }
    for (const requestedBy of ['', 5, 'x'.repeat(129)]) {
      assert.throws(
        () =>
          ledger.open({
            id: 'bad',
            slotId: 'ai',
            action: 'install',
            version: '1.0.0',
            nodeId: 'node-a',
            details: { version: '1.0.0' },
            requestedAt: 4_000,
            requestedBy: requestedBy as string,
          }),
        (error: unknown) =>
          error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
      );
    }

    const opened = ledger.open({
      id: 'm',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 4_000,
      requestedBy: 'carol',
      requiredApprovals: 2,
    });
    assert.equal(opened.state, 'pending');
    assert.equal(opened.requiredApprovals, 2);
    assert.equal(opened.requestedBy, 'carol');
    assert.deepEqual(opened.signatures, []);

    assert.throws(
      () => ledger.decide('m', { state: 'approved', decidedAt: 4_001 }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    const first = ledger.decide('m', {
      state: 'approved',
      decidedAt: 4_002,
      decidedBy: 'alice',
      reason: 'cab 1',
    });
    assert.equal(first.state, 'pending');
    assert.equal(first.decidedAt, undefined);
    assert.equal(first.decidedBy, undefined);
    assert.equal(first.reason, undefined);
    assert.deepEqual(first.signatures, [
      { approver: 'alice', decidedAt: 4_002, reason: 'cab 1' },
    ]);
    assert.throws(
      () => ledger.decide('m', { state: 'approved', decidedAt: 4_003, decidedBy: 'alice' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_DUPLICATE' &&
        error.status === 409 &&
        error.context?.['approvalId'] === 'm',
    );

    const reloaded = new ExtensionApprovalLedger({ file, now: () => 5_000 });
    assert.equal(reloaded.get('m')?.state, 'pending');
    assert.equal(reloaded.get('m')?.signatures.length, 1);
    assert.equal(reloaded.get('m')?.requestedBy, 'carol');

    const second = reloaded.decide('m', {
      state: 'approved',
      decidedAt: 4_004,
      decidedBy: 'bob',
      reason: 'cab 2',
    });
    assert.equal(second.state, 'approved');
    assert.equal(second.decidedAt, 4_004);
    assert.equal(second.decidedBy, 'bob');
    assert.equal(second.reason, 'cab 2');
    assert.deepEqual(
      second.signatures.map((signature) => signature.approver),
      ['alice', 'bob'],
    );
    const completed = reloaded.complete('m', 4_005);
    assert.equal(completed.state, 'approved');
    assert.equal(completed.executedAt, 4_005);
    assert.throws(
      () => reloaded.decide('m', { state: 'approved', decidedAt: 4_006, decidedBy: 'dave' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_STATE' &&
        error.context?.['state'] === 'approved',
    );

    reloaded.open({
      id: 'r',
      slotId: 'ai',
      action: 'load',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 4_010,
      requiredApprovals: 2,
    });
    reloaded.decide('r', { state: 'approved', decidedAt: 4_011, decidedBy: 'alice' });
    const rejected = reloaded.decide('r', {
      state: 'rejected',
      decidedAt: 4_012,
      decidedBy: 'bob',
      reason: 'denied',
    });
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.decidedBy, 'bob');
    assert.equal(rejected.signatures.length, 1);
    assert.equal(rejected.signatures[0]?.approver, 'alice');

    let now = 4_020;
    const ttlLedger = new ExtensionApprovalLedger({
      file: join(root, 'ttl.json'),
      ttlMs: 1_000,
      now: () => now,
    });
    ttlLedger.open({
      id: 'q',
      slotId: 'ai',
      action: 'start',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 4_020,
      requiredApprovals: 2,
    });
    ttlLedger.decide('q', { state: 'approved', decidedAt: 4_021, decidedBy: 'alice' });
    now = 5_020;
    const expired = ttlLedger.get('q');
    assert.equal(expired?.state, 'expired');
    assert.equal(expired?.expiredAt, 5_020);
    assert.equal(expired?.signatures.length, 1);
    assert.equal(expired?.decidedBy, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('schema 1 approval ledgers load with derived signatures and rewrite as schema 7', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-schema1-'));
  try {
    const file = join(root, 'legacy.json');
    const legacy = {
      schema: 1,
      records: [
        baseApprovalRecord({ id: 'old-pending' }),
        baseApprovalRecord({
          id: 'old-approved',
          state: 'approved',
          decidedAt: 1_010,
          decidedBy: 'alice',
          reason: 'ok',
        }),
        baseApprovalRecord({
          id: 'old-rejected',
          state: 'rejected',
          decidedAt: 1_011,
          decidedBy: 'bob',
        }),
      ],
    };
    writeFileSync(file, JSON.stringify(legacy), 'utf8');
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => 1_100 });
    assert.equal(ledger.get('old-approved')?.requiredApprovals, 1);
    assert.deepEqual(ledger.get('old-approved')?.signatures, [
      { approver: 'alice', decidedAt: 1_010, reason: 'ok' },
    ]);
    assert.deepEqual(ledger.get('old-rejected')?.signatures, []);
    assert.equal(ledger.get('old-pending')?.requestedBy, undefined);

    ledger.decide('old-pending', { state: 'approved', decidedAt: 1_101, decidedBy: 'carol' });
    const written = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(written.schema, 11);
    assert.equal(written.records[0]?.['requiredApprovals'], 1);
    assert.deepEqual(written.records[0]?.['signatures'], [
      { approver: 'carol', decidedAt: 1_101 },
    ]);
    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => 1_100 });
    assert.equal(reloaded.get('old-approved')?.state, 'approved');
    assert.equal(reloaded.get('old-pending')?.state, 'approved');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('surface enforces approver allowlist, self-approval guard and quorum before execution', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const root = mkdtempSync(join(tmpdir(), 'novadb-extapproval-governance-'));
  const gate: ExtensionLifecycleGate = {
    authorize() {
      return { decision: 'pending', reason: 'two-person rule' };
    },
  };
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-g',
      rootDirectory: root,
      registries: [{ url: registry.url }],
      approvals: {
        gate,
        requiredApprovals: 2,
        approvers: ['alice', 'bob', 'carol'],
        forbidSelfApproval: true,
      },
    },
    '/unused/default',
  );
  try {
    await assert.rejects(
      () => surface.install('ai', { version: '1.0.0' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
        error.status === 403 &&
        error.context?.['reason'] === 'requester_unknown',
    );
    assert.equal(surface.approvals().length, 0);

    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending');
    const approval = pending.approval;
    assert.equal(approval.requestedBy, 'alice');
    assert.equal(approval.requiredApprovals, 2);
    assert.deepEqual(approval.signatures, []);

    const forbidden = (actor: string, reason: string) => (error: unknown): boolean =>
      error instanceof NovaError &&
      error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
      error.status === 403 &&
      error.context?.['actor'] === actor &&
      error.context?.['reason'] === reason;

    await assert.rejects(() => surface.approve(approval.id, {}, 'mallory'), forbidden('mallory', 'actor_not_allowed'));
    await assert.rejects(async () => surface.reject(approval.id, {}, 'mallory'), forbidden('mallory', 'actor_not_allowed'));
    await assert.rejects(() => surface.approve(approval.id, {}, 'alice'), forbidden('alice', 'self_approval'));
    await assert.rejects(async () => surface.reject(approval.id, {}, 'alice'), forbidden('alice', 'self_approval'));
    await assert.rejects(
      () => surface.approve(approval.id, { decidedBy: 'bob' }, 'carol'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VALIDATION_FAILED' &&
        (error.detail ?? '').includes('body.decidedBy conflicts with the authenticated actor'),
    );
    assert.equal(registry.requests.length, 0);

    const first = await surface.approve(approval.id, {}, 'bob');
    assert.equal('snapshot' in first, false);
    assert.equal('rollout' in first, false);
    assert.equal(first.approval.state, 'pending');
    assert.equal(first.approval.signatures.length, 1);
    assert.equal(first.approval.signatures[0]?.approver, 'bob');
    assert.equal(registry.requests.length, 0);
    await assert.rejects(
      () => surface.approve(approval.id, {}, 'bob'),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_APPROVAL_DUPLICATE',
    );

    const second = await surface.approve(approval.id, {}, 'carol');
    assert.ok('snapshot' in second);
    assert.equal(second.snapshot.state, 'installed');
    assert.equal(second.approval.state, 'approved');
    assert.equal(second.approval.decidedBy, 'carol');
    assert.deepEqual(
      second.approval.signatures.map((signature) => signature.approver),
      ['bob', 'carol'],
    );
    assert.ok(registry.requests.length > 0);

    await assert.rejects(
      () => surface.approve('missing', {}, 'bob'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );

    const secondPending = await surface.load('ai', { version: '1.0.0' }, 'alice');
    assert.equal(secondPending.status, 'pending');
    if (secondPending.status !== 'pending') assert.fail('expected pending');
    const pendingLoad = secondPending.approval;
    await assert.rejects(
      () => surface.approve(pendingLoad.id, {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
        error.context?.['reason'] === 'actor_not_allowed' &&
        !('actor' in (error.context ?? {})),
    );
    const bodyVote = await surface.approve(pendingLoad.id, { decidedBy: 'bob' });
    assert.equal(bodyVote.approval.state, 'pending');
    assert.equal(bodyVote.approval.signatures.length, 1);
    assert.equal(bodyVote.approval.signatures[0]?.approver, 'bob');
    const bodyQuorum = await surface.approve(pendingLoad.id, { decidedBy: 'carol' });
    assert.ok('snapshot' in bodyQuorum);
    assert.equal(bodyQuorum.approval.state, 'approved');
  } finally {
    rmSync(root, { recursive: true, force: true });
    await registry.close();
  }
});

test('HTTP approval quorum, allowlist and self-approval guard work over real requests', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extapproval-http-governance-'));
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending', reason: 'two-person rule' }),
  };
  const lifecycle = {
    nodeId: 'node-h',
    registries: [{ url: registry.url }],
    approvals: {
      gate,
      requiredApprovals: 2,
      approvers: ['alice', 'bob', 'carol'],
      forbidSelfApproval: true,
    },
  };
  let server = createNovaServer(serverConfig(dir), { extensionLifecycle: lifecycle });
  let listening = await server.listen();
  let base = `http://${listening.host}:${listening.port}`;
  try {
    const pending = await call(
      base,
      'POST',
      '/control/extensions/lifecycle/ai/install',
      { version: '1.0.0' },
      { 'x-nova-principal': 'alice' },
    );
    const approval = approvalOf(pending);
    assert.equal(approval.requestedBy, 'alice');
    assert.equal(approval.requiredApprovals, 2);
    assert.deepEqual(approval.signatures, []);
    assert.equal(registry.requests.length, 0);

    const asPrincipal = (method: string, path: string, principal: string, body?: unknown): Promise<HttpResult> =>
      call(base, method, path, body, { 'x-nova-principal': principal });
    const approvalPath = `/control/extensions/lifecycle/approvals/${approval.id}`;

    const defaultActor = assertProblem(
      await call(base, 'POST', `${approvalPath}/approve`),
      403,
      'E_EXTENSION_APPROVAL_FORBIDDEN',
    );
    assert.equal(contextOf(defaultActor)['reason'], 'actor_not_allowed');
    const selfApprove = assertProblem(
      await asPrincipal('POST', `${approvalPath}/approve`, 'alice'),
      403,
      'E_EXTENSION_APPROVAL_FORBIDDEN',
    );
    assert.equal(contextOf(selfApprove)['reason'], 'self_approval');
    assertProblem(
      await asPrincipal('POST', `${approvalPath}/approve`, 'bob', { decidedBy: 'carol' }),
      400,
      'E_VALIDATION_FAILED',
    );

    const first = resultsOf(await asPrincipal('POST', `${approvalPath}/approve`, 'bob'));
    assert.equal((first['approval'] as ApprovalRecord).state, 'pending');
    assert.equal((first['approval'] as ApprovalRecord).signatures?.length, 1);
    assert.equal(first['snapshot'], undefined);
    assert.equal(registry.requests.length, 0);
    assertProblem(
      await asPrincipal('POST', `${approvalPath}/approve`, 'bob'),
      409,
      'E_EXTENSION_APPROVAL_DUPLICATE',
    );

    const second = resultsOf(await asPrincipal('POST', `${approvalPath}/approve`, 'carol'));
    assert.equal((second['approval'] as ApprovalRecord).state, 'approved');
    assert.equal((second['approval'] as ApprovalRecord).decidedBy, 'carol');
    assert.deepEqual(
      (second['approval'] as ApprovalRecord).signatures?.map((signature) => signature.approver),
      ['bob', 'carol'],
    );
    assert.equal((second['snapshot'] as SnapshotRecord).state, 'installed');
    assert.ok(registry.requests.length > 0);
    await server.close();

    server = createNovaServer(serverConfig(dir), { extensionLifecycle: lifecycle });
    listening = await server.listen();
    base = `http://${listening.host}:${listening.port}`;
    const restored = resultsOf(await call(base, 'GET', approvalPath))['approval'] as ApprovalRecord;
    assert.equal(restored.state, 'approved');
    assert.equal(restored.requestedBy, 'alice');
    assert.equal(restored.requiredApprovals, 2);
    assert.deepEqual(
      restored.signatures?.map((signature) => signature.approver),
      ['bob', 'carol'],
    );
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
    await registry.close();
  }
});
