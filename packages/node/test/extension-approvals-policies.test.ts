import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
  DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
  DEFAULT_EXTENSION_APPROVAL_TTL_MS,
  EXTENSION_APPROVAL_FILE,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalLedger,
  MAX_EXTENSION_APPROVAL_APPROVERS,
  MAX_EXTENSION_APPROVAL_GROUPS,
  MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
  MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
  MAX_EXTENSION_APPROVAL_TEMPLATES,
  MAX_EXTENSION_APPROVAL_TTL_MS,
  MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
  MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
  MIN_EXTENSION_APPROVAL_TTL_MS,
  parseExtensionApprovalSettings,
  resolveExtensionApprovalPolicy,
  type ExtensionGateDecision,
  type ExtensionLifecycleGate,
} from '../src/http/extension-approvals.ts';
import { ExtensionLifecycleSurface } from '../src/http/extension-lifecycle.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-approval-policies-'));
}

function assertConfigPath(run: () => unknown, path: string): void {
  assert.throws(run, (error: unknown) => error instanceof ConfigError && error.path === path);
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

const sampleGate: ExtensionLifecycleGate = {
  authorize(): ExtensionGateDecision {
    return { decision: 'allow' };
  },
};

function storedBase(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'raw',
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    state: 'pending',
    requestedAt: 1_000,
    requiredApprovals: 1,
    signatures: [],
    ...extra,
  };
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
export function load(context, scope) { return { loaded: scope.version }; }
export function activate(context) { return { slot: 'policy', version: VERSION }; }
export function beforeStop() {}
export function deactivate() {}
export function afterStop() {}
export function beforeUnload() {}
export function unload() {}
export function afterUnload() {}
`;
}

interface Registry {
  readonly url: string;
  readonly requests: readonly string[];
  publish(packageName: string, version: string, files: Readonly<Record<string, string>>): void;
  close(): Promise<void>;
}

async function startRegistry(): Promise<Registry> {
  const packages = new Map<string, Map<string, { readonly tarball: Buffer; readonly integrity: string }>>();
  const tarballs = new Map<string, Buffer>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(url.pathname);
    if (url.pathname.startsWith('/tarballs/')) {
      const bytes = tarballs.get(decodeURIComponent(url.pathname.slice('/tarballs/'.length)));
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

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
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
  return { status: response.status, json: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>), text };
}

function resultsOf(result: HttpResult, status = 200): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  const results = result.json?.['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  return result.json;
}

test('approver groups and per-action policies parse into frozen resolved shapes', () => {
  assert.equal(EXTENSION_APPROVAL_STORE_SCHEMA, 10);
  assert.equal(MAX_EXTENSION_APPROVAL_GROUPS, 32);

  const defaults = parseExtensionApprovalSettings({ gate: sampleGate });
  assert.equal(defaults.approverGroups, undefined);
  assert.deepEqual(defaults.policies, {});
  assert.equal(Object.isFrozen(defaults.policies), true);
  const defaultGlobal = resolveExtensionApprovalPolicy(defaults, null);
  assert.deepEqual(defaultGlobal, {
    requiredApprovals: 1,
    ttlMs: DEFAULT_EXTENSION_APPROVAL_TTL_MS,
    forbidSelfApproval: false,
  });
  assert.equal('approvers' in defaultGlobal, false);
  assert.deepEqual(resolveExtensionApprovalPolicy(defaults, 'install'), defaultGlobal);

  const governed = parseExtensionApprovalSettings({
    gate: sampleGate,
    actions: ['install', 'load', 'restart'],
    approverGroups: { ops: ['alice', 'bob'], security: ['bob', 'carol'] },
    approvers: ['@ops', 'dave'],
    requiredApprovals: 2,
    ttlMs: 5_000,
    forbidSelfApproval: true,
    policies: {
      install: {
        requiredApprovals: 3,
        approvers: ['@ops', '@security'],
        ttlMs: 2_000,
        forbidSelfApproval: true,
      },
      load: { approvers: ['@security'], forbidSelfApproval: false },
    },
  });
  assert.equal(Object.isFrozen(governed), true);
  assert.equal(Object.isFrozen(governed.approverGroups), true);
  assert.deepEqual([...(governed.approverGroups?.['ops'] ?? [])], ['alice', 'bob']);
  assert.equal(Object.isFrozen(governed.approverGroups?.['ops']), true);
  assert.deepEqual([...(governed.approvers ?? [])], ['alice', 'bob', 'dave']);
  assert.equal(Object.isFrozen(governed.approvers), true);
  assert.equal(Object.isFrozen(governed.policies), true);

  const installPolicy = resolveExtensionApprovalPolicy(governed, 'install');
  assert.deepEqual(installPolicy, {
    requiredApprovals: 3,
    ttlMs: 2_000,
    approvers: ['alice', 'bob', 'carol'],
    forbidSelfApproval: true,
  });
  assert.equal(installPolicy, governed.policies['install']);
  assert.equal(Object.isFrozen(installPolicy), true);
  assert.deepEqual(resolveExtensionApprovalPolicy(governed, 'load'), {
    requiredApprovals: 2,
    ttlMs: 5_000,
    approvers: ['bob', 'carol'],
    forbidSelfApproval: false,
  });
  const inherited = resolveExtensionApprovalPolicy(governed, 'restart');
  assert.deepEqual(inherited, {
    requiredApprovals: 2,
    ttlMs: 5_000,
    approvers: ['alice', 'bob', 'dave'],
    forbidSelfApproval: true,
  });
  assert.deepEqual(resolveExtensionApprovalPolicy(governed, null), inherited);

  const overlapping = parseExtensionApprovalSettings({
    gate: sampleGate,
    approverGroups: { first: ['x', 'y'], second: ['y', 'z'] },
    approvers: ['@first', '@second', 'x'],
  });
  assert.deepEqual([...(overlapping.approvers ?? [])], ['x', 'y', 'z']);

  const emptyPolicy = parseExtensionApprovalSettings({
    gate: sampleGate,
    requiredApprovals: 4,
    ttlMs: 3_000,
    approvers: ['only'],
    policies: { install: {} },
  });
  assert.deepEqual(emptyPolicy.policies['install'], {
    requiredApprovals: 4,
    ttlMs: 3_000,
    approvers: ['only'],
    forbidSelfApproval: false,
  });
  const withoutGroups = parseExtensionApprovalSettings({ gate: sampleGate, approverGroups: {} });
  assert.deepEqual(withoutGroups.approverGroups, {});
  const withoutApprovers = parseExtensionApprovalSettings({
    gate: sampleGate,
    policies: { install: { ttlMs: 2_000 } },
  });
  assert.deepEqual(withoutApprovers.policies['install'], {
    requiredApprovals: 1,
    ttlMs: 2_000,
    forbidSelfApproval: false,
  });
  assert.equal('approvers' in (withoutApprovers.policies['install'] ?? {}), false);
});

test('approval policy validation rejects malformed groups, references and overrides', () => {
  for (const raw of [null, 'groups', 5, []]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: sampleGate, approverGroups: raw }),
      'extensionLifecycle.approvals.approverGroups',
    );
  }
  const tooMany: Record<string, readonly string[]> = {};
  for (let index = 0; index <= MAX_EXTENSION_APPROVAL_GROUPS; index += 1) {
    tooMany[`group${index}`] = [`actor${index}`];
  }
  assertConfigPath(
    () => parseExtensionApprovalSettings({ gate: sampleGate, approverGroups: tooMany }),
    'extensionLifecycle.approvals.approverGroups',
  );
  for (const name of ['', '1ops', 'ops team', 'ops@', 'x'.repeat(65)]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: sampleGate, approverGroups: { [name]: ['alice'] } }),
      `extensionLifecycle.approvals.approverGroups.${name}`,
    );
  }
  const oversizedMembers = Array.from(
    { length: MAX_EXTENSION_APPROVAL_APPROVERS + 1 },
    (_, index) => `actor-${index}`,
  );
  for (const members of [
    null,
    'alice',
    5,
    [],
    oversizedMembers,
    [''],
    [5],
    ['x'.repeat(129)],
    ['@nested'],
    ['alice', 'alice'],
  ]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: sampleGate, approverGroups: { ops: members } }),
      'extensionLifecycle.approvals.approverGroups.ops',
    );
  }

  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        approverGroups: { ops: ['alice'] },
        approvers: ['@missing'],
      }),
    'extensionLifecycle.approvals.approvers',
  );
  assertConfigPath(
    () => parseExtensionApprovalSettings({ gate: sampleGate, approvers: ['@ops'] }),
    'extensionLifecycle.approvals.approvers',
  );
  assertConfigPath(
    () => parseExtensionApprovalSettings({ gate: sampleGate, approvers: ['@'] }),
    'extensionLifecycle.approvals.approvers',
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        approverGroups: { ops: ['alice'] },
        approvers: ['@ops', '@ops'],
      }),
    'extensionLifecycle.approvals.approvers',
  );
  const fullGroup = Array.from({ length: MAX_EXTENSION_APPROVAL_APPROVERS }, (_, index) => `actor-${index}`);
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        approverGroups: { big: fullGroup },
        approvers: ['@big', 'extra'],
      }),
    'extensionLifecycle.approvals.approvers',
  );

  for (const policies of [null, 'policies', 5, []]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: sampleGate, policies }),
      'extensionLifecycle.approvals.policies',
    );
  }
  assertConfigPath(
    () => parseExtensionApprovalSettings({ gate: sampleGate, policies: { explode: {} } }),
    'extensionLifecycle.approvals.policies.explode',
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        actions: ['install'],
        policies: { load: {} },
      }),
    'extensionLifecycle.approvals.policies.load',
  );
  for (const policy of [null, 'policy', 5, []]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: sampleGate, policies: { install: policy } }),
      'extensionLifecycle.approvals.policies.install',
    );
  }
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        policies: { install: { extra: true } },
      }),
    'extensionLifecycle.approvals.policies.install.extra',
  );
  for (const requiredApprovals of [0, 6, 1.5, '2', null]) {
    assertConfigPath(
      () =>
        parseExtensionApprovalSettings({
          gate: sampleGate,
          policies: { install: { requiredApprovals } },
        }),
      'extensionLifecycle.approvals.policies.install.requiredApprovals',
    );
  }
  for (const ttlMs of [999, 604_800_001, 1.5, '1000', null]) {
    assertConfigPath(
      () =>
        parseExtensionApprovalSettings({
          gate: sampleGate,
          policies: { install: { ttlMs } },
        }),
      'extensionLifecycle.approvals.policies.install.ttlMs',
    );
  }
  for (const approvers of [[], 'alice', null, ['@missing'], ['alice', 'alice']]) {
    assertConfigPath(
      () =>
        parseExtensionApprovalSettings({
          gate: sampleGate,
          approverGroups: { ops: ['alice'] },
          policies: { install: { approvers } },
        }),
      'extensionLifecycle.approvals.policies.install.approvers',
    );
  }
  for (const forbidSelfApproval of [1, 'true', null]) {
    assertConfigPath(
      () =>
        parseExtensionApprovalSettings({
          gate: sampleGate,
          policies: { install: { forbidSelfApproval } },
        }),
      'extensionLifecycle.approvals.policies.install.forbidSelfApproval',
    );
  }
});

test('approval records honour per-record TTL and persist it in schema 3', () => {
  const root = tempDir();
  try {
    const file = join(root, 'approvals.json');
    let now = 1_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => now });
    for (const ttlMs of [999, 604_800_001, 1.5, '1000']) {
      assert.throws(
        () =>
          ledger.open({
            id: 'bad-ttl',
            slotId: 'ai',
            action: 'install',
            version: '1.0.0',
            nodeId: 'node-a',
            details: { version: '1.0.0' },
            requestedAt: now,
            ttlMs: ttlMs as number,
          }),
        (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
      );
    }
    const short = ledger.open({
      id: 'short',
      slotId: 'ai',
      action: 'install',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 1_000,
      ttlMs: 1_000,
    });
    assert.equal(short.ttlMs, 1_000);
    const defaulted = ledger.open({
      id: 'defaulted',
      slotId: 'ai',
      action: 'load',
      version: '1.0.0',
      nodeId: 'node-a',
      details: { version: '1.0.0' },
      requestedAt: 1_000,
    });
    assert.equal(defaulted.ttlMs, undefined);
    ledger.open({
      id: 'medium',
      slotId: 'ai',
      action: 'restart',
      version: '',
      nodeId: 'node-a',
      details: {},
      requestedAt: 1_000,
      ttlMs: 2_000,
    });

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(persisted.schema, EXTENSION_APPROVAL_STORE_SCHEMA);
    assert.equal(persisted.records[0]?.['ttlMs'], 1_000);
    assert.equal('ttlMs' in (persisted.records[1] ?? {}), false);
    assert.equal(persisted.records[2]?.['ttlMs'], 2_000);

    now = 2_001;
    assert.equal(ledger.get('short')?.state, 'expired');
    assert.equal(ledger.get('short')?.expiredAt, 2_000);
    assert.equal(ledger.get('defaulted')?.state, 'pending');
    assert.equal(ledger.get('medium')?.state, 'pending');

    const reloaded = new ExtensionApprovalLedger({ file, ttlMs: 10_000, now: () => now });
    assert.equal(reloaded.get('short')?.state, 'expired');
    assert.equal(reloaded.get('short')?.ttlMs, 1_000);
    assert.equal(reloaded.get('defaulted')?.state, 'pending');
    assert.equal(reloaded.get('medium')?.state, 'pending');

    now = 3_001;
    assert.equal(reloaded.sweepExpired(), 2);
    assert.equal(reloaded.get('medium')?.state, 'expired');
    assert.equal(reloaded.get('medium')?.expiredAt, 3_000);
    const sweptDoc = JSON.parse(readFileSync(file, 'utf8')) as {
      records: readonly Record<string, unknown>[];
    };
    assert.equal(sweptDoc.records[0]?.['state'], 'expired');
    assert.equal(sweptDoc.records[2]?.['state'], 'expired');

    const legacyFile = join(root, 'legacy-v2.json');
    writeFileSync(legacyFile, JSON.stringify({ schema: 2, records: [storedBase()] }));
    const legacyNow = 2_000;
    const legacy = new ExtensionApprovalLedger({
      file: legacyFile,
      ttlMs: 1_000,
      now: () => legacyNow,
    });
    assert.equal(legacy.get('raw')?.state, 'expired');
    assert.equal(legacy.get('raw')?.ttlMs, undefined);

    for (const ttlMs of [999, 604_800_001, 1.5, '1000']) {
      const corruptFile = join(root, 'corrupt-ttl.json');
      writeFileSync(
        corruptFile,
        JSON.stringify({ schema: 3, records: [storedBase({ ttlMs })] }),
      );
      assert.throws(
        () => new ExtensionApprovalLedger({ file: corruptFile }),
        isCode('E_EXTENSION_APPROVAL_STORE_CORRUPT'),
      );
    }
    const goodFile = join(root, 'good-ttl.json');
    writeFileSync(
      goodFile,
      JSON.stringify({
        schema: 3,
        records: [storedBase({ ttlMs: MIN_EXTENSION_APPROVAL_TTL_MS })],
      }),
    );
    assert.equal(
      new ExtensionApprovalLedger({ file: goodFile }).get('raw')?.ttlMs,
      MIN_EXTENSION_APPROVAL_TTL_MS,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('surface applies per-action quorum, allowlist, self-approval guard and TTL', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const root = tempDir();
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending', reason: 'policy review' }),
  };
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-p',
      rootDirectory: root,
      registries: [{ url: registry.url }],
      approvals: {
        gate,
        approverGroups: { ops: ['alice', 'bob'], reviewers: ['bob', 'carol'] },
        approvers: ['@ops'],
        ttlMs: 5_000,
        policies: {
          install: {
            requiredApprovals: 2,
            approvers: ['@ops', '@reviewers'],
            ttlMs: 1_000,
            forbidSelfApproval: true,
          },
          load: { approvers: ['@reviewers'], forbidSelfApproval: false },
          restart: { forbidSelfApproval: true },
        },
      },
    },
    join(root, 'default'),
  );
  try {
    await assert.rejects(
      () => surface.install('ai', { version: '1.0.0' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
        error.context?.['reason'] === 'requester_unknown',
    );
    assert.equal(surface.approvals().length, 0);

    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending install');
    const installApproval = pending.approval;
    assert.equal(installApproval.requestedBy, 'alice');
    assert.equal(installApproval.requiredApprovals, 2);
    assert.equal(installApproval.ttlMs, 1_000);
    assert.deepEqual(installApproval.signatures, []);
    assert.equal(registry.requests.length, 0);

    await assert.rejects(
      () => surface.approve(installApproval.id, {}, 'mallory'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
        error.context?.['reason'] === 'actor_not_allowed',
    );
    await assert.rejects(
      () => surface.approve(installApproval.id, {}, 'alice'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
        error.context?.['reason'] === 'self_approval',
    );
    const first = await surface.approve(installApproval.id, {}, 'bob');
    assert.equal('snapshot' in first, false);
    assert.equal(first.approval.state, 'pending');
    assert.equal(first.approval.signatures.length, 1);
    assert.equal(registry.requests.length, 0);

    const second = await surface.approve(installApproval.id, {}, 'carol');
    assert.ok('snapshot' in second);
    assert.equal(second.snapshot.state, 'installed');
    assert.equal(second.approval.state, 'approved');
    assert.deepEqual(
      second.approval.signatures.map((signature) => signature.approver),
      ['bob', 'carol'],
    );
    assert.ok(registry.requests.length > 0);

    await assert.rejects(
      () => surface.approve('missing', { decidedBy: 'bob' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );

    const pendingLoad = await surface.load('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pendingLoad.status, 'pending');
    if (pendingLoad.status !== 'pending') assert.fail('expected pending load');
    assert.equal(pendingLoad.approval.requiredApprovals, 1);
    assert.equal(pendingLoad.approval.ttlMs, 5_000);
    await assert.rejects(
      () => surface.approve(pendingLoad.approval.id, {}, 'alice'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
        error.context?.['reason'] === 'actor_not_allowed',
    );
    const loaded = await surface.approve(pendingLoad.approval.id, {}, 'bob');
    assert.ok('snapshot' in loaded);
    assert.equal(loaded.snapshot.state, 'loaded');
    assert.equal(loaded.approval.state, 'approved');
    assert.equal(loaded.approval.decidedBy, 'bob');

    const pendingRestart = await surface.restart('ai', {}, 'alice');
    assert.equal(pendingRestart.status, 'pending');
    if (pendingRestart.status !== 'pending') assert.fail('expected pending restart');
    assert.equal(pendingRestart.approval.requiredApprovals, 1);
    assert.equal(pendingRestart.approval.ttlMs, 5_000);
    assert.equal(pendingRestart.approval.version, '1.0.0');
    await assert.rejects(
      () => surface.approve(pendingRestart.approval.id, {}, 'alice'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
        error.context?.['reason'] === 'self_approval',
    );
    const restarted = await surface.approve(pendingRestart.approval.id, {}, 'bob');
    assert.ok('snapshot' in restarted);
    assert.equal(restarted.approval.state, 'approved');
    assert.equal(restarted.snapshot.state, 'loaded');
  } finally {
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  }

  const ttlRoot = tempDir();
  const ttlSurface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-ttl',
      rootDirectory: ttlRoot,
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate,
        approverGroups: { ops: ['alice', 'bob'] },
        approvers: ['@ops'],
        ttlMs: 5_000,
        policies: { install: { ttlMs: 1_000 } },
      },
    },
    join(ttlRoot, 'default'),
  );
  try {
    const pending = await ttlSurface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending install');
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    const expired = ttlSurface.approval(pending.approval.id);
    assert.equal(expired?.state, 'expired');
    assert.equal(expired?.expiredAt, pending.approval.requestedAt + 1_000);
    await assert.rejects(
      () => ttlSurface.approve(pending.approval.id, { decidedBy: 'bob' }),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );
    const swept = ttlSurface.sweepExpiredApprovals();
    assert.equal(swept.swept, 1);
    assert.equal(swept.approvals[0]?.state, 'expired');
  } finally {
    rmSync(ttlRoot, { recursive: true, force: true });
  }

  const plainRoot = tempDir();
  const plain = new ExtensionLifecycleSurface(
    { nodeId: 'node-plain', rootDirectory: plainRoot, registries: [{ url: 'http://127.0.0.1:9' }] },
    join(plainRoot, 'default'),
  );
  try {
    await assert.rejects(
      () => plain.approve('missing', { decidedBy: 'alice' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    assert.throws(
      () => plain.reject('missing', { decidedBy: 'alice' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
  } finally {
    rmSync(plainRoot, { recursive: true, force: true });
  }
});

test('HTTP approval routes enforce per-action policies and per-record TTL', async () => {
  const dir = tempDir();
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending', reason: 'policy review' }),
  };
  const server = createNovaServer(
    parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionLifecycle: {
        nodeId: 'node-hp',
        downloader: {
          download(): Promise<never> {
            return Promise.reject(new Error('download must not run for a pending quorum'));
          },
        },
        approvals: {
          gate,
          actions: ['install', 'load'],
          approverGroups: { ops: ['alice', 'bob'] },
          approvers: ['@ops'],
          ttlMs: 5_000,
          policies: {
            install: {
              requiredApprovals: 2,
              ttlMs: 1_000,
              forbidSelfApproval: true,
              approvers: ['@ops'],
            },
            load: { requiredApprovals: 1, forbidSelfApproval: false },
          },
        },
      },
    },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  try {
    const pending = resultsOf(
      await call(
        base,
        'POST',
        '/control/extensions/lifecycle/ai/install',
        { version: '1.0.0' },
        { 'x-nova-principal': 'alice' },
      ),
      202,
    )['approval'] as Record<string, unknown>;
    const approvalId = pending['id'] as string;
    assert.equal(pending['requiredApprovals'], 2);
    assert.equal(pending['ttlMs'], 1_000);
    assert.equal(pending['requestedBy'], 'alice');

    const approvalPath = `/control/extensions/lifecycle/approvals/${approvalId}`;
    const noActor = await call(base, 'POST', `${approvalPath}/approve`);
    assert.equal(
      (assertProblem(noActor, 403, 'E_EXTENSION_APPROVAL_FORBIDDEN')['context'] as Record<string, unknown>)['reason'],
      'actor_not_allowed',
    );
    const self = await call(base, 'POST', `${approvalPath}/approve`, undefined, {
      'x-nova-principal': 'alice',
    });
    assert.equal(
      (assertProblem(self, 403, 'E_EXTENSION_APPROVAL_FORBIDDEN')['context'] as Record<string, unknown>)['reason'],
      'self_approval',
    );
    const mallory = await call(base, 'POST', `${approvalPath}/approve`, undefined, {
      'x-nova-principal': 'mallory',
    });
    assert.equal(
      (assertProblem(mallory, 403, 'E_EXTENSION_APPROVAL_FORBIDDEN')['context'] as Record<string, unknown>)['reason'],
      'actor_not_allowed',
    );
    const firstVote = resultsOf(
      await call(base, 'POST', `${approvalPath}/approve`, undefined, {
        'x-nova-principal': 'bob',
      }),
    )['approval'] as Record<string, unknown>;
    assert.equal(firstVote['state'], 'pending');
    assert.equal(firstVote['ttlMs'], 1_000);
    assert.equal((firstVote['signatures'] as readonly unknown[]).length, 1);
    const stored = JSON.parse(readFileSync(join(dir, EXTENSION_APPROVAL_FILE), 'utf8')) as {
      schema: number;
      records: readonly Record<string, unknown>[];
    };
    assert.equal(stored.schema, 10);
    assert.equal(stored.records[0]?.['ttlMs'], 1_000);

    const pendingLoad = resultsOf(
      await call(
        base,
        'POST',
        '/control/extensions/lifecycle/ai/load',
        { version: '1.0.0' },
        { 'x-nova-principal': 'alice' },
      ),
      202,
    )['approval'] as Record<string, unknown>;
    assert.equal(pendingLoad['requiredApprovals'], 1);
    assert.equal(pendingLoad['ttlMs'], 5_000);
    const loadPath = `/control/extensions/lifecycle/approvals/${pendingLoad['id'] as string}`;
    const wrongActor = await call(base, 'POST', `${loadPath}/approve`, undefined, {
      'x-nova-principal': 'carol',
    });
    assert.equal(
      (assertProblem(wrongActor, 403, 'E_EXTENSION_APPROVAL_FORBIDDEN')['context'] as Record<string, unknown>)['reason'],
      'actor_not_allowed',
    );
    const rejected = resultsOf(
      await call(base, 'POST', `${loadPath}/reject`, { reason: 'not now' }, {
        'x-nova-principal': 'alice',
      }),
    )['approval'] as Record<string, unknown>;
    assert.equal(rejected['state'], 'rejected');
    assert.equal(rejected['decidedBy'], 'alice');

    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    const swept = resultsOf(
      await call(base, 'POST', '/control/extensions/lifecycle/approvals/sweep'),
    );
    assert.equal(swept['swept'], 1);
    const approvals = swept['approvals'] as readonly Record<string, unknown>[];
    const installAfter = approvals.find((record) => record['id'] === approvalId);
    assert.equal(installAfter?.['state'], 'expired');
    assert.equal(installAfter?.['expiredAt'], (pending['requestedAt'] as number) + 1_000);
    assert.equal(existsSync(join(dir, EXTENSION_APPROVAL_FILE)), true);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('nested approver groups expand recursively with cycle, unknown and size guards', () => {
  const nested = parseExtensionApprovalSettings({
    gate: sampleGate,
    approverGroups: {
      base: ['alice', 'bob'],
      ops: ['@base', 'carol'],
      leads: ['@ops', 'dave', '@base'],
    },
    approvers: ['@leads', 'erin'],
  });
  assert.deepEqual([...(nested.approverGroups?.['ops'] ?? [])], ['@base', 'carol']);
  assert.deepEqual([...(nested.approverGroups?.['leads'] ?? [])], ['@ops', 'dave', '@base']);
  assert.equal(Object.isFrozen(nested.approverGroups?.['leads']), true);
  assert.deepEqual([...(nested.approvers ?? [])], ['alice', 'bob', 'carol', 'dave', 'erin']);

  const withPolicy = parseExtensionApprovalSettings({
    gate: sampleGate,
    approverGroups: { core: ['a'], edge: ['@core', 'b'], other: ['@core', 'c'] },
    policies: { install: { approvers: ['@edge'] }, load: { approvers: ['@other', 'd'] } },
  });
  assert.deepEqual([...(withPolicy.policies['install']?.approvers ?? [])], ['a', 'b']);
  assert.deepEqual([...(withPolicy.policies['load']?.approvers ?? [])], ['a', 'c', 'd']);

  const shared = parseExtensionApprovalSettings({
    gate: sampleGate,
    approverGroups: {
      core: ['a', 'b'],
      left: ['@core', 'c'],
      right: ['@left', '@core', 'd'],
    },
    approvers: ['@right'],
  });
  assert.deepEqual([...(shared.approvers ?? [])], ['a', 'b', 'c', 'd']);

  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        approverGroups: { ops: ['@missing'] },
      }),
    'extensionLifecycle.approvals.approverGroups.ops',
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        approverGroups: { ops: ['@toString'] },
      }),
    'extensionLifecycle.approvals.approverGroups.ops',
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        approverGroups: { a: ['@b'], b: ['@a'] },
      }),
    'extensionLifecycle.approvals.approverGroups.a',
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        approverGroups: { self: ['@self'] },
      }),
    'extensionLifecycle.approvals.approverGroups.self',
  );
  for (const reference of ['@', '@bad name', '@1ops', 'x'.repeat(129)]) {
    assertConfigPath(
      () =>
        parseExtensionApprovalSettings({
          gate: sampleGate,
          approverGroups: { ops: [reference] },
        }),
      'extensionLifecycle.approvals.approverGroups.ops',
    );
  }
  const full = Array.from(
    { length: MAX_EXTENSION_APPROVAL_APPROVERS },
    (_, index) => `actor-${index}`,
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: sampleGate,
        approverGroups: { base: full, more: ['@base', 'extra'] },
      }),
    'extensionLifecycle.approvals.approverGroups.more',
  );
});

test('slot approval templates parse with inheritance and slot-scoped resolution', () => {
  const remindGate: ExtensionLifecycleGate = {
    authorize(): ExtensionGateDecision {
      return { decision: 'pending' };
    },
    remind(): void {},
  };
  const parsed = parseExtensionApprovalSettings({
    gate: remindGate,
    ttlMs: 10_000,
    requiredApprovals: 1,
    approvers: ['@ops'],
    approverGroups: { ops: ['alice', 'bob'], leads: ['@ops', 'carol'] },
    policies: { install: { requiredApprovals: 2, ttlMs: 2_000 }, start: { ttlMs: 3_000 } },
    templates: {
      strict: {
        requiredApprovals: 3,
        approvers: ['@leads'],
        ttlMs: 4_000,
        forbidSelfApproval: true,
        policies: {
          install: { ttlMs: 1_500 },
          start: { approvers: ['@ops'] },
        },
      },
      light: { forbidSelfApproval: false },
      empty: {},
    },
    slotTemplates: { ai: 'strict', monitor: 'light', gcp: 'empty' },
    reminder: { intervalMs: 500, maxAttempts: 2 },
  });
  assert.equal(parsed.templates['strict']?.defaults.requiredApprovals, 3);
  assert.equal(parsed.templates['strict']?.defaults.ttlMs, 4_000);
  assert.equal(parsed.templates['strict']?.defaults.forbidSelfApproval, true);
  assert.deepEqual([...(parsed.templates['strict']?.defaults.approvers ?? [])], [
    'alice',
    'bob',
    'carol',
  ]);
  const strictInstall = parsed.templates['strict']?.policies['install'];
  assert.equal(strictInstall?.ttlMs, 1_500);
  assert.equal(strictInstall?.requiredApprovals, 3);
  assert.equal(strictInstall?.forbidSelfApproval, true);
  assert.deepEqual([...(parsed.templates['strict']?.policies['start']?.approvers ?? [])], [
    'alice',
    'bob',
  ]);
  assert.equal(parsed.templates['strict']?.policies['start']?.ttlMs, 4_000);
  assert.equal(parsed.templates['light']?.defaults.requiredApprovals, 1);
  assert.equal(parsed.templates['light']?.defaults.ttlMs, 10_000);
  assert.equal(parsed.templates['light']?.defaults.forbidSelfApproval, false);
  assert.deepEqual([...(parsed.templates['light']?.defaults.approvers ?? [])], ['alice', 'bob']);
  assert.deepEqual(parsed.templates['light']?.policies, {});
  assert.deepEqual(parsed.templates['empty']?.policies, {});
  assert.deepEqual(parsed.slotTemplates, { ai: 'strict', monitor: 'light', gcp: 'empty' });
  assert.deepEqual(parsed.reminder, { intervalMs: 500, maxAttempts: 2 });
  assert.equal(Object.isFrozen(parsed.templates), true);
  assert.equal(Object.isFrozen(parsed.slotTemplates), true);

  const slotInstall = resolveExtensionApprovalPolicy(parsed, 'install', 'ai');
  assert.equal(slotInstall.ttlMs, 1_500);
  assert.equal(slotInstall.requiredApprovals, 3);
  const slotLoad = resolveExtensionApprovalPolicy(parsed, 'load', 'ai');
  assert.equal(slotLoad.requiredApprovals, 3);
  assert.equal(slotLoad.ttlMs, 4_000);
  const lightInstall = resolveExtensionApprovalPolicy(parsed, 'install', 'monitor');
  assert.equal(lightInstall.requiredApprovals, 1);
  assert.equal(lightInstall.ttlMs, 10_000);
  assert.equal(lightInstall.forbidSelfApproval, false);
  const unmappedInstall = resolveExtensionApprovalPolicy(parsed, 'install', 'search');
  assert.equal(unmappedInstall.requiredApprovals, 2);
  assert.equal(unmappedInstall.ttlMs, 2_000);
  const unmappedStart = resolveExtensionApprovalPolicy(parsed, 'start', 'search');
  assert.equal(unmappedStart.requiredApprovals, 1);
  assert.equal(unmappedStart.ttlMs, 3_000);
  const globalDefault = resolveExtensionApprovalPolicy(parsed, 'load', null);
  assert.equal(globalDefault.requiredApprovals, 1);
  assert.equal(globalDefault.ttlMs, 10_000);
  const prototypeSlot = resolveExtensionApprovalPolicy(parsed, 'install', 'constructor');
  assert.equal(prototypeSlot.requiredApprovals, 2);
  assert.equal(prototypeSlot.ttlMs, 2_000);

  const defaults = parseExtensionApprovalSettings({ gate: remindGate, reminder: {} });
  assert.deepEqual(defaults.reminder, {
    intervalMs: DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
    maxAttempts: DEFAULT_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
  });
  const emptyTemplates = parseExtensionApprovalSettings({ gate: remindGate });
  assert.deepEqual(emptyTemplates.templates, {});
  assert.deepEqual(emptyTemplates.slotTemplates, {});
  assert.equal(emptyTemplates.reminder, undefined);
});

test('template and reminder validation rejects malformed shapes with config paths', () => {
  const remindGate: ExtensionLifecycleGate = {
    authorize(): ExtensionGateDecision {
      return { decision: 'pending' };
    },
    remind(): void {},
  };
  const templatesPath = 'extensionLifecycle.approvals.templates';
  for (const templates of [null, 'templates', 5, []]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: remindGate, templates }),
      templatesPath,
    );
  }
  const tooMany: Record<string, object> = {};
  for (let index = 0; index <= MAX_EXTENSION_APPROVAL_TEMPLATES; index += 1) {
    tooMany[`template${index}`] = {};
  }
  assertConfigPath(
    () => parseExtensionApprovalSettings({ gate: remindGate, templates: tooMany }),
    templatesPath,
  );
  for (const name of ['', '1bad', 'bad name', 'x'.repeat(65)]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: remindGate, templates: { [name]: {} } }),
      `${templatesPath}.${name}`,
    );
  }
  for (const template of [null, 'template', 5, []]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: remindGate, templates: { ops: template } }),
      `${templatesPath}.ops`,
    );
  }
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { ops: { extra: true } },
      }),
    `${templatesPath}.ops.extra`,
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { ops: { requiredApprovals: 0 } },
      }),
    `${templatesPath}.ops.requiredApprovals`,
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { ops: { ttlMs: 999 } },
      }),
    `${templatesPath}.ops.ttlMs`,
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { ops: { approvers: ['@missing'] } },
      }),
    `${templatesPath}.ops.approvers`,
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { ops: { forbidSelfApproval: 'yes' } },
      }),
    `${templatesPath}.ops.forbidSelfApproval`,
  );
  for (const policies of [null, 'policies', 5, []]) {
    assertConfigPath(
      () =>
        parseExtensionApprovalSettings({
          gate: remindGate,
          templates: { ops: { policies } },
        }),
      `${templatesPath}.ops.policies`,
    );
  }
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { ops: { policies: { explode: {} } } },
      }),
    `${templatesPath}.ops.policies.explode`,
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        actions: ['install'],
        templates: { ops: { policies: { load: {} } } },
      }),
    `${templatesPath}.ops.policies.load`,
  );
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { ops: { policies: { install: { ttlMs: 1 } } } },
      }),
    `${templatesPath}.ops.policies.install.ttlMs`,
  );

  const slotsPath = 'extensionLifecycle.approvals.slotTemplates';
  for (const slotTemplates of [null, 'slots', 5, []]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: remindGate, slotTemplates }),
      slotsPath,
    );
  }
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { ops: {} },
        slotTemplates: { unknown: 'ops' },
      }),
    `${slotsPath}.unknown`,
  );
  for (const bound of ['missing', 5, null, 'toString', '']) {
    assertConfigPath(
      () =>
        parseExtensionApprovalSettings({
          gate: remindGate,
          templates: { ops: {} },
          slotTemplates: { ai: bound },
        }),
      `${slotsPath}.ai`,
    );
  }

  const reminderPath = 'extensionLifecycle.approvals.reminder';
  for (const reminder of [null, 'reminder', 5, []]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: remindGate, reminder }),
      reminderPath,
    );
  }
  assertConfigPath(
    () => parseExtensionApprovalSettings({ gate: remindGate, reminder: { extra: true } }),
    `${reminderPath}.extra`,
  );
  for (const intervalMs of [
    MIN_EXTENSION_APPROVAL_REMIND_INTERVAL_MS - 1,
    MAX_EXTENSION_APPROVAL_REMIND_INTERVAL_MS + 1,
    1.5,
    '500',
    null,
  ]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: remindGate, reminder: { intervalMs } }),
      `${reminderPath}.intervalMs`,
    );
  }
  for (const maxAttempts of [
    MIN_EXTENSION_APPROVAL_REMIND_ATTEMPTS - 1,
    MAX_EXTENSION_APPROVAL_REMIND_ATTEMPTS + 1,
    1.5,
    '2',
    null,
  ]) {
    assertConfigPath(
      () => parseExtensionApprovalSettings({ gate: remindGate, reminder: { maxAttempts } }),
      `${reminderPath}.maxAttempts`,
    );
  }
  assertConfigPath(
    () => parseExtensionApprovalSettings({ gate: sampleGate, reminder: {} }),
    reminderPath,
  );
});

test('slot templates govern pending approval policy through the lifecycle surface', async () => {
  const root = tempDir();
  const requests: { readonly action: string; readonly slotId: string }[] = [];
  const gate: ExtensionLifecycleGate = {
    authorize(request) {
      requests.push({ action: request.action, slotId: request.slotId });
      return { decision: 'pending' };
    },
  };
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-template',
      rootDirectory: root,
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate,
        approverGroups: { ops: ['alice', 'bob'], leads: ['@ops', 'carol'] },
        approvers: ['@ops'],
        policies: { install: { requiredApprovals: 2, ttlMs: 5_000 } },
        templates: {
          strict: {
            requiredApprovals: 2,
            approvers: ['@leads'],
            ttlMs: 6_000,
            forbidSelfApproval: true,
            policies: { install: { ttlMs: 7_000 } },
          },
        },
        slotTemplates: { ai: 'strict' },
      },
    },
    join(root, 'default'),
  );
  try {
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending');
    assert.equal(pending.approval.requiredApprovals, 2);
    assert.equal(pending.approval.ttlMs, 7_000);
    await assert.rejects(
      () => surface.approve(pending.approval.id, {}, 'mallory'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN',
    );
    const first = await surface.approve(pending.approval.id, {}, 'carol');
    assert.equal(first.approval.state, 'pending');
    assert.equal(first.approval.signatures.length, 1);
    await assert.rejects(
      () => surface.approve(pending.approval.id, {}, 'alice'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_FORBIDDEN' &&
        error.context?.['reason'] === 'self_approval',
    );
    const unmapped = await surface.install('monitor', { version: '1.0.0' }, 'alice');
    assert.equal(unmapped.status, 'pending');
    if (unmapped.status !== 'pending') assert.fail('expected pending');
    assert.equal(unmapped.approval.requiredApprovals, 2);
    assert.equal(unmapped.approval.ttlMs, 5_000);
    assert.equal(requests.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approver roles inherit transitively and feed allowlists and templates', () => {
  const settings = parseExtensionApprovalSettings({
    gate: sampleGate,
    approverGroups: { security: ['sec-1', '@triage'], triage: ['tri-1'] },
    roles: {
      engineer: { members: ['dev-1'] },
      senior: { inherits: ['engineer'], members: ['senior-1', '@security'] },
      principal: { inherits: ['senior'], members: ['principal-1'] },
    },
    approvers: ['@principal'],
    templates: {
      secure: {
        approvers: ['@senior'],
        policies: { install: { approvers: ['@engineer', 'ops'] } },
      },
    },
    slotTemplates: { ai: 'secure' },
  });
  assert.ok(settings.roles !== undefined);
  assert.ok(Object.isFrozen(settings.roles));
  assert.ok(Object.isFrozen(settings.roles['senior']));
  assert.deepEqual(settings.roles['principal']?.inherits, ['senior']);
  assert.deepEqual(settings.approvers, ['dev-1', 'senior-1', 'sec-1', 'tri-1', 'principal-1']);
  assert.deepEqual(settings.templates['secure']?.policies.install?.approvers, ['dev-1', 'ops']);

  const mapped = resolveExtensionApprovalPolicy(settings, 'install', 'ai');
  assert.deepEqual(mapped.approvers, ['dev-1', 'ops']);
  const mappedDefaults = resolveExtensionApprovalPolicy(settings, 'load', 'ai');
  assert.deepEqual(mappedDefaults.approvers, ['dev-1', 'senior-1', 'sec-1', 'tri-1']);
  const unmapped = resolveExtensionApprovalPolicy(settings, 'install', 'monitor');
  assert.deepEqual(unmapped.approvers, [
    'dev-1',
    'senior-1',
    'sec-1',
    'tri-1',
    'principal-1',
  ]);

  const standalone = parseExtensionApprovalSettings({
    gate: sampleGate,
    roles: { operators: { members: ['ops-1'] } },
    policies: { install: { approvers: ['@operators', 'lead'] } },
  });
  assert.deepEqual(standalone.roles, { operators: { members: ['ops-1'] } });
  assert.deepEqual(
    resolveExtensionApprovalPolicy(standalone, 'install').approvers,
    ['ops-1', 'lead'],
  );

  const empty = parseExtensionApprovalSettings({ gate: sampleGate });
  assert.equal(empty.roles, undefined);
  assert.deepEqual(empty.routing, []);
  assert.ok(Object.isFrozen(empty.routing));
});

test('conditional routing selects templates by request facts ahead of slot bindings', () => {
  const settings = parseExtensionApprovalSettings({
    gate: sampleGate,
    templates: {
      high: {
        requiredApprovals: 3,
        ttlMs: 30_000,
        policies: { rollingUpdate: { requiredApprovals: 4 } },
      },
      mid: { requiredApprovals: 2, ttlMs: 20_000 },
      low: { ttlMs: 10_000 },
      slot: { requiredApprovals: 5, ttlMs: 40_000 },
    },
    slotTemplates: { ai: 'slot' },
    routing: [
      { when: { action: 'install', version: '2.0.0', requestedBy: 'alice' }, template: 'high' },
      { when: { slotId: 'monitor', action: 'install' }, template: 'mid' },
      { when: { requestedBy: 'bob' }, template: 'low' },
    ],
  });
  assert.equal(settings.routing.length, 3);
  assert.deepEqual(
    parseExtensionApprovalSettings({ gate: sampleGate, routing: [] }).routing,
    [],
  );
  assert.ok(Object.isFrozen(settings.routing));
  assert.ok(Object.isFrozen(settings.routing[0]));
  assert.deepEqual(settings.routing[0]?.when, {
    action: 'install',
    version: '2.0.0',
    requestedBy: 'alice',
  });

  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'install', 'ai', {
      version: '2.0.0',
      requestedBy: 'alice',
    }).requiredApprovals,
    3,
  );
  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'rollingUpdate', 'gcp', {
      template: 'high',
    }).requiredApprovals,
    4,
  );
  // Action mismatch on the first rule falls through to the slot binding.
  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'load', 'ai', {
      version: '2.0.0',
      requestedBy: 'alice',
    }).requiredApprovals,
    5,
  );
  // Version mismatch falls through to the slot binding.
  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'install', 'ai', {
      version: '1.0.0',
      requestedBy: 'alice',
    }).requiredApprovals,
    5,
  );
  // Requester mismatch falls through to the slot binding.
  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'install', 'ai', {
      version: '2.0.0',
      requestedBy: 'carol',
    }).requiredApprovals,
    5,
  );
  // Slot rule matches before the slot binding.
  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'install', 'monitor', {
      version: '1.0.0',
      requestedBy: 'carol',
    }).requiredApprovals,
    2,
  );
  // Slot and action mismatches on the slot rule fall through to the requester rule.
  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'load', 'ai', {
      version: '1.0.0',
      requestedBy: 'bob',
    }).ttlMs,
    10_000,
  );
  // Unmatched slot and requester fall through to global defaults.
  assert.equal(resolveExtensionApprovalPolicy(settings, 'install', 'gcp').requiredApprovals, 1);
  // An explicit template override wins over routing; an unknown override is ignored.
  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'install', 'gcp', { template: 'high' }).requiredApprovals,
    3,
  );
  assert.equal(
    resolveExtensionApprovalPolicy(settings, 'install', 'gcp', { template: 'missing' }).requiredApprovals,
    1,
  );
  // A null action takes the override template's defaults.
  assert.equal(
    resolveExtensionApprovalPolicy(settings, null, 'ai', { template: 'high' }).requiredApprovals,
    3,
  );
  // A null action still evaluates rules whose listed conditions match.
  assert.equal(
    resolveExtensionApprovalPolicy(settings, null, 'gcp', { requestedBy: 'bob' }).ttlMs,
    10_000,
  );
  assert.equal(resolveExtensionApprovalPolicy(settings, null, 'gcp').requiredApprovals, 1);
});

test('role, routing and escalation validation reject malformed shapes with config paths', () => {
  const settingsWith = (extra: Readonly<Record<string, unknown>>) =>
    parseExtensionApprovalSettings({ gate: sampleGate, ...extra });
  const rolesPath = 'extensionLifecycle.approvals.roles';

  for (const roles of [null, 'roles', 5, []]) {
    assertConfigPath(() => settingsWith({ roles }), rolesPath);
  }
  const tooManyRoles = Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`r${index}`, { members: ['a'] }]),
  );
  assertConfigPath(() => settingsWith({ roles: tooManyRoles }), rolesPath);
  assertConfigPath(() => settingsWith({ roles: { '1bad': { members: ['a'] } } }), `${rolesPath}.1bad`);
  assertConfigPath(
    () => settingsWith({ approverGroups: { ops: ['a'] }, roles: { ops: { members: ['b'] } } }),
    `${rolesPath}.ops`,
  );
  for (const role of [null, 'role', 5, []]) {
    assertConfigPath(() => settingsWith({ roles: { ops: role } }), `${rolesPath}.ops`);
  }
  assertConfigPath(
    () => settingsWith({ roles: { ops: { members: ['a'], extra: true } } }),
    `${rolesPath}.ops.extra`,
  );
  assertConfigPath(() => settingsWith({ roles: { ops: {} } }), `${rolesPath}.ops`);

  for (const inherits of ['leads', 5, null, [], new Array(17).fill('a')]) {
    assertConfigPath(
      () => settingsWith({ roles: { ops: { inherits } } }),
      `${rolesPath}.ops.inherits`,
    );
  }
  for (const inherits of [['1bad'], ['@leads'], [5], ['leads', 'leads']]) {
    assertConfigPath(
      () => settingsWith({ roles: { ops: { inherits } } }),
      `${rolesPath}.ops.inherits`,
    );
  }

  for (const members of ['alice', 5, null, [], new Array(65).fill('a')]) {
    assertConfigPath(
      () => settingsWith({ roles: { ops: { members } } }),
      `${rolesPath}.ops.members`,
    );
  }
  for (const members of [[5], [''], ['a'.repeat(129)], ['@1bad'], ['@missing'], ['@toString'], ['a', 'a']]) {
    assertConfigPath(
      () => settingsWith({ roles: { ops: { members } } }),
      `${rolesPath}.ops.members`,
    );
  }

  assertConfigPath(
    () => settingsWith({ roles: { ops: { inherits: ['ghost'] } } }),
    `${rolesPath}.ops`,
  );
  assert.throws(
    () => settingsWith({ roles: { a: { inherits: ['b'] }, b: { inherits: ['a'] } } }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === `${rolesPath}.a` &&
      error.message.includes('cycle'),
  );
  const forty = Array.from({ length: 40 }, (_, index) => `a${index}`);
  const thirty = Array.from({ length: 30 }, (_, index) => `b${index}`);
  assertConfigPath(
    () =>
      settingsWith({
        roles: {
          a: { members: forty },
          b: { inherits: ['a'], members: thirty },
        },
      }),
    `${rolesPath}.b`,
  );
  const sixtyFour = Array.from({ length: 64 }, (_, index) => `g${index}`);
  assertConfigPath(
    () =>
      settingsWith({
        approverGroups: { big: sixtyFour },
        roles: { plus: { members: ['@big', 'extra'] } },
      }),
    `${rolesPath}.plus`,
  );

  const routingPath = 'extensionLifecycle.approvals.routing';
  for (const routing of [null, 'routes', 5, {}, new Array(33).fill({})]) {
    assertConfigPath(() => settingsWith({ templates: { ops: {} }, routing }), routingPath);
  }
  for (const route of [null, 'route', 5, []]) {
    assertConfigPath(
      () => settingsWith({ templates: { ops: {} }, routing: [route] }),
      `${routingPath}[0]`,
    );
  }
  assertConfigPath(
    () =>
      settingsWith({
        templates: { ops: {} },
        routing: [{ when: { action: 'install' }, template: 'ops', extra: true }],
      }),
    `${routingPath}[0].extra`,
  );
  for (const template of ['missing', 'toString', '1bad', 5, null]) {
    assertConfigPath(
      () =>
        settingsWith({
          templates: { ops: {} },
          routing: [{ when: { action: 'install' }, template }],
        }),
      `${routingPath}[0].template`,
    );
  }
  for (const when of [null, 'when', 5, []]) {
    assertConfigPath(
      () =>
        settingsWith({
          templates: { ops: {} },
          routing: [{ when, template: 'ops' }],
        }),
      `${routingPath}[0].when`,
    );
  }
  assertConfigPath(
    () =>
      settingsWith({ templates: { ops: {} }, routing: [{ when: {}, template: 'ops' }] }),
    `${routingPath}[0].when`,
  );
  assertConfigPath(
    () =>
      settingsWith({
        templates: { ops: {} },
        routing: [{ when: { extra: 'x' }, template: 'ops' }],
      }),
    `${routingPath}[0].when.extra`,
  );
  for (const slotId of ['unknown', 5, null]) {
    assertConfigPath(
      () =>
        settingsWith({
          templates: { ops: {} },
          routing: [{ when: { slotId }, template: 'ops' }],
        }),
      `${routingPath}[0].when.slotId`,
    );
  }
  for (const action of ['unknown', 5, null]) {
    assertConfigPath(
      () =>
        settingsWith({
          templates: { ops: {} },
          routing: [{ when: { action }, template: 'ops' }],
        }),
      `${routingPath}[0].when.action`,
    );
  }
  assertConfigPath(
    () =>
      settingsWith({
        actions: ['install'],
        templates: { ops: {} },
        routing: [{ when: { action: 'start' }, template: 'ops' }],
      }),
    `${routingPath}[0].when.action`,
  );
  for (const version of ['@1.0.0', '', 5, null]) {
    assertConfigPath(
      () =>
        settingsWith({
          templates: { ops: {} },
          routing: [{ when: { version }, template: 'ops' }],
        }),
      `${routingPath}[0].when.version`,
    );
  }
  for (const requestedBy of ['', 'a'.repeat(129), 5, null]) {
    assertConfigPath(
      () =>
        settingsWith({
          templates: { ops: {} },
          routing: [{ when: { requestedBy }, template: 'ops' }],
        }),
      `${routingPath}[0].when.requestedBy`,
    );
  }

  const escalatePath = 'extensionLifecycle.approvals.reminder.escalateTo';
  const remindGate: ExtensionLifecycleGate = { authorize: () => ({ decision: 'allow' }), remind: () => {} };
  assertConfigPath(
    () =>
      parseExtensionApprovalSettings({
        gate: remindGate,
        templates: { review: {} },
        reminder: { escalateTo: 'review' },
      }),
    escalatePath,
  );
  const fullGate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'allow' }),
    remind: () => {},
    escalate: () => {},
  };
  for (const escalateTo of ['missing', 'toString', '1bad', 5, null]) {
    assertConfigPath(
      () =>
        parseExtensionApprovalSettings({
          gate: fullGate,
          templates: { review: {} },
          reminder: { escalateTo },
        }),
      escalatePath,
    );
  }
  const configured = parseExtensionApprovalSettings({
    gate: fullGate,
    templates: { review: { requiredApprovals: 2, ttlMs: 9_000 } },
    reminder: { escalateTo: 'review' },
  });
  assert.deepEqual(configured.reminder, {
    intervalMs: DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS,
    maxAttempts: DEFAULT_EXTENSION_APPROVAL_REMIND_ATTEMPTS,
    escalateTo: 'review',
  });
});

test('roles and routing govern pending approvals through the lifecycle surface', async () => {
  const root = tempDir();
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision: 'pending' }),
  };
  const surface = new ExtensionLifecycleSurface(
    {
      nodeId: 'node-routed',
      rootDirectory: root,
      registries: [{ url: 'http://127.0.0.1:9' }],
      approvals: {
        gate,
        approverGroups: { security: ['sec-1'] },
        roles: { principal: { members: ['principal-1', '@security'] } },
        templates: {
          strict: {
            requiredApprovals: 2,
            approvers: ['@principal'],
            ttlMs: 9_000,
            policies: { install: { ttlMs: 12_000 } },
          },
          loose: { requiredApprovals: 1, approvers: ['loose-1'], ttlMs: 3_000 },
        },
        slotTemplates: { ai: 'loose' },
        routing: [{ when: { action: 'install' }, template: 'strict' }],
      },
    },
    join(root, 'default'),
  );
  try {
    const pending = await surface.install('ai', { version: '1.0.0' }, 'alice');
    assert.equal(pending.status, 'pending');
    if (pending.status !== 'pending') assert.fail('expected pending install');
    assert.equal(pending.approval.requiredApprovals, 2);
    assert.equal(pending.approval.ttlMs, 12_000);
    await assert.rejects(
      () => surface.approve(pending.approval.id, {}, 'mallory'),
      isCode('E_EXTENSION_APPROVAL_FORBIDDEN'),
    );
    await assert.rejects(
      () => surface.approve(pending.approval.id, {}, 'loose-1'),
      isCode('E_EXTENSION_APPROVAL_FORBIDDEN'),
    );
    const first = await surface.approve(pending.approval.id, {}, 'sec-1');
    assert.equal(first.approval.state, 'pending');
    assert.equal(first.approval.signatures.length, 1);
    await assert.rejects(
      () => surface.approve(pending.approval.id, {}, 'sec-1'),
      isCode('E_EXTENSION_APPROVAL_DUPLICATE'),
    );

    const load = await surface.load('ai', { version: '1.0.0' }, 'alice');
    assert.equal(load.status, 'pending');
    if (load.status !== 'pending') assert.fail('expected pending load');
    assert.equal(load.approval.requiredApprovals, 1);
    assert.equal(load.approval.ttlMs, 3_000);
    await assert.rejects(
      () => surface.approve(load.approval.id, {}, 'sec-1'),
      isCode('E_EXTENSION_APPROVAL_FORBIDDEN'),
    );
    const rejected = surface.reject(load.approval.id, {}, 'loose-1');
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.decidedBy, 'loose-1');
  } finally {
    surface.close();
    rmSync(root, { recursive: true, force: true });
  }
});
