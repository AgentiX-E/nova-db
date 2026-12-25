import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionUpgradeError } from '@agentix-e/db-node/extension';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError, isNovaErrorCode } from '../src/errors.ts';
import {
  EXTENSION_SLOT_IDS,
  ExtensionUpgradeSurface,
  parseExtensionUpgradeBody,
  parseExtensionUpgradePorts,
  translateExtensionUpgradeError,
  type ExtensionUpgradePorts,
} from '../src/http/extension-upgrades.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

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

interface Gate {
  readonly promise: Promise<void>;
  release(): void;
}

interface PortHarness {
  readonly configured: Map<string, string>;
  readonly live: Set<string>;
  readonly loads: string[];
  readonly sleeps: number[];
  readonly fails: Set<string>;
  readonly control: { gate: Gate | null };
  readonly ports: ExtensionUpgradePorts;
}

function createGate(): Gate {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function createPorts(
  overrides: {
    readonly timeoutMs?: number;
    readonly pollMs?: number;
    readonly guard?: boolean;
    readonly sleep?: boolean;
  } = {},
): PortHarness {
  const configured = new Map<string, string>();
  const live = new Set<string>();
  const loads: string[] = [];
  const sleeps: number[] = [];
  const fails = new Set<string>();
  const control: { gate: Gate | null } = { gate: null };
  const ports: ExtensionUpgradePorts = {
    configuredVersion: (slotId) => configured.get(slotId),
    load: async (slotId, version) => {
      loads.push(`${slotId}@${version}`);
      const gate = control.gate;
      if (gate !== null) await gate.promise;
      if (fails.has(`${slotId}@${version}`)) {
        throw new Error(`artifact ${version} is unreadable`);
      }
    },
    ...(overrides.guard === false
      ? {}
      : {
          inUse: (slotId: string, version: string): boolean => live.has(`${slotId}@${version}`),
        }),
    ...(overrides.sleep === false
      ? {}
      : {
          sleep: async (ms: number): Promise<void> => {
            sleeps.push(ms);
          },
        }),
    ...(overrides.timeoutMs === undefined ? {} : { retireTimeoutMs: overrides.timeoutMs }),
    ...(overrides.pollMs === undefined ? {} : { retirePollMs: overrides.pollMs }),
  };
  return { configured, live, loads, sleeps, fails, control, ports };
}

function serverConfig(dir: string): ReturnType<typeof parseUserConfig> {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
}

async function start(extensionUpgrades?: unknown): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extupgrade-'));
  const server = createNovaServer(
    serverConfig(dir),
    extensionUpgrades === undefined
      ? {}
      : { extensionUpgrades: extensionUpgrades as ExtensionUpgradePorts },
  );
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
): Promise<HttpResult> {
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

function outcomeOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  const results = result.json?.['results'] as Record<string, unknown>;
  assert.ok(results !== undefined);
  return results['extension'] as Record<string, unknown>;
}

function capabilitiesOf(result: HttpResult): readonly string[] {
  const results = result.json?.['results'] as Record<string, unknown>;
  const capabilities = results['capabilities'];
  assert.ok(Array.isArray(capabilities));
  return capabilities as string[];
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });
  }
  throw new Error('condition was not reached');
}

function assertValidation(action: () => unknown, detail: RegExp): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_VALIDATION_FAILED');
    assert.equal(error.status, 400);
    assert.match(error.detail ?? '', detail);
    return true;
  });
}

test('extension upgrade control requires ports and advertises no capability without them', async () => {
  const ts = await start();
  try {
    const caps = capabilitiesOf(await call(ts.base, 'GET', '/capabilities'));
    assert.equal(caps.includes('extension-upgrade'), false);
    assert.deepEqual(EXTENSION_SLOT_IDS, [
      'workbench',
      'ai',
      'monitor',
      'aws',
      'gcp',
      'mqs',
      'virtualization',
    ]);
    for (const [path, body] of [
      ['/control/extensions/monitor/upgrade', { version: '2.0.0' }],
      ['/control/extensions/monitor/rollback', undefined],
      ['/control/extensions/monitor/retire', undefined],
    ] as const) {
      const result = await call(ts.base, 'POST', path, body);
      const problem = assertProblem(result, 503, 'E_UPGRADE_UNAVAILABLE');
      assert.equal(problem['retryable'], false);
      assert.equal(problem['engineWriteDelta'], 0);
    }
  } finally {
    await ts.close();
  }
});

test('parseExtensionUpgradePorts enforces the closed port contract and freezes results', () => {
  const configuredVersion = (): undefined => undefined;
  const load = async (): Promise<void> => undefined;
  const minimal = { configuredVersion, load };
  const cases: readonly (readonly [unknown, string, string])[] = [
    [undefined, 'extensionUpgrades', 'must be an object'],
    [[], 'extensionUpgrades', 'must be an object'],
    [{ ...minimal, extra: true }, 'extensionUpgrades.extra', 'is not a supported field'],
    [{ load }, 'extensionUpgrades.configuredVersion', 'must be a function'],
    [{ configuredVersion: 'x', load }, 'extensionUpgrades.configuredVersion', 'must be a function'],
    [{ configuredVersion }, 'extensionUpgrades.load', 'must be a function'],
    [{ configuredVersion, load: 1 }, 'extensionUpgrades.load', 'must be a function'],
    [{ ...minimal, inUse: true }, 'extensionUpgrades.inUse', 'must be a function'],
    [{ ...minimal, sleep: 'x' }, 'extensionUpgrades.sleep', 'must be a function'],
    [
      { ...minimal, retireTimeoutMs: -1 },
      'extensionUpgrades.retireTimeoutMs',
      'must be an integer in [0, 600000]',
    ],
    [
      { ...minimal, retireTimeoutMs: 1.5 },
      'extensionUpgrades.retireTimeoutMs',
      'must be an integer in [0, 600000]',
    ],
    [
      { ...minimal, retireTimeoutMs: 600001 },
      'extensionUpgrades.retireTimeoutMs',
      'must be an integer in [0, 600000]',
    ],
    [
      { ...minimal, retireTimeoutMs: '5' },
      'extensionUpgrades.retireTimeoutMs',
      'must be an integer in [0, 600000]',
    ],
    [
      { ...minimal, retirePollMs: 0 },
      'extensionUpgrades.retirePollMs',
      'must be an integer in [1, 60000]',
    ],
    [
      { ...minimal, retirePollMs: 60001 },
      'extensionUpgrades.retirePollMs',
      'must be an integer in [1, 60000]',
    ],
    [
      { ...minimal, retirePollMs: 2.5 },
      'extensionUpgrades.retirePollMs',
      'must be an integer in [1, 60000]',
    ],
  ];
  for (const [value, path, message] of cases) {
    assert.throws(
      () => parseExtensionUpgradePorts(value),
      (error: unknown) =>
        error instanceof ConfigError && error.path === path && error.message === `${path}: ${message}`,
    );
  }

  const frozen = parseExtensionUpgradePorts(minimal);
  assert.equal(Object.isFrozen(frozen), true);
  for (const optional of ['inUse', 'sleep', 'retireTimeoutMs', 'retirePollMs']) {
    assert.equal(Object.hasOwn(frozen, optional), false, optional);
  }
  const full = parseExtensionUpgradePorts({
    ...minimal,
    inUse: () => false,
    sleep: async () => undefined,
    retireTimeoutMs: 0,
    retirePollMs: 60000,
  });
  assert.equal(full.retireTimeoutMs, 0);
  assert.equal(full.retirePollMs, 60000);
  assert.equal(typeof full.inUse, 'function');
  assert.equal(typeof full.sleep, 'function');
  assert.equal(parseExtensionUpgradePorts({ ...minimal, retireTimeoutMs: 600000 }).retireTimeoutMs, 600000);
  assert.equal(parseExtensionUpgradePorts({ ...minimal, retirePollMs: 1 }).retirePollMs, 1);
  assert.throws(
    () => new ExtensionUpgradeSurface({ configuredVersion } as unknown as ExtensionUpgradePorts),
    (error: unknown) => error instanceof ConfigError && error.path === 'extensionUpgrades.load',
  );

  const dir = mkdtempSync(join(tmpdir(), 'novadb-extupgrade-invalid-'));
  try {
    assert.throws(
      () =>
        createNovaServer(serverConfig(dir), {
          extensionUpgrades: { configuredVersion } as unknown as ExtensionUpgradePorts,
        }),
      (error: unknown) => error instanceof ConfigError && error.path === 'extensionUpgrades.load',
    );
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseExtensionUpgradeBody enforces the closed request shape', () => {
  assertValidation(
    () => parseExtensionUpgradeBody(undefined),
    /request body must be a JSON object/,
  );
  assertValidation(() => parseExtensionUpgradeBody('x'), /request body must be a JSON object/);
  assertValidation(() => parseExtensionUpgradeBody([]), /request body must be a JSON object/);
  assertValidation(
    () => parseExtensionUpgradeBody({ version: '1.0.0', extra: 1 }),
    /body\.extra is not a supported field/,
  );
  assertValidation(() => parseExtensionUpgradeBody({}), /body\.version must match/);
  assertValidation(() => parseExtensionUpgradeBody({ version: 1 }), /body\.version must match/);
  assertValidation(() => parseExtensionUpgradeBody({ version: '' }), /body\.version must match/);
  assertValidation(() => parseExtensionUpgradeBody({ version: ' 1.0.0' }), /body\.version must match/);
  assertValidation(() => parseExtensionUpgradeBody({ version: '1.0.0/x' }), /body\.version must match/);
  assertValidation(
    () => parseExtensionUpgradeBody({ version: '1'.repeat(65) }),
    /body\.version must match/,
  );
  for (const retireTimeoutMs of [-1, 1.5, 600001, '5']) {
    assertValidation(
      () => parseExtensionUpgradeBody({ version: '1.0.0', retireTimeoutMs }),
      /body\.retireTimeoutMs must be an integer in \[0, 600000\]/,
    );
  }
  const plain = parseExtensionUpgradeBody({ version: '1.2.3-rc.1+build_7' });
  assert.deepEqual(plain, { version: '1.2.3-rc.1+build_7' });
  assert.equal(Object.hasOwn(plain, 'retireTimeoutMs'), false);
  assert.deepEqual(parseExtensionUpgradeBody({ version: '1.0.0', retireTimeoutMs: 0 }), {
    version: '1.0.0',
    retireTimeoutMs: 0,
  });
  assert.deepEqual(parseExtensionUpgradeBody({ version: '1.0.0', retireTimeoutMs: 600000 }), {
    version: '1.0.0',
    retireTimeoutMs: 600000,
  });
});

test('upgrade activates, replays idempotently, retires immediately without a guard and names unknown slots', async () => {
  const harness = createPorts({ guard: false, sleep: false });
  harness.configured.set('monitor', '1.0.0');
  const ts = await start(harness.ports);
  try {
    const caps = capabilitiesOf(await call(ts.base, 'GET', '/capabilities'));
    assert.equal(caps.includes('extension-upgrade'), true);

    const first = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '1.0.0' }),
    );
    assert.deepEqual(first, {
      slotId: 'monitor',
      toVersion: '1.0.0',
      loaded: true,
      retired: false,
      phase: 'completed',
    });
    assert.equal(Object.hasOwn(first, 'fromVersion'), false);
    assert.deepEqual(harness.loads, ['monitor@1.0.0']);

    const replay = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '1.0.0' }),
    );
    assert.deepEqual(replay, {
      slotId: 'monitor',
      fromVersion: '1.0.0',
      toVersion: '1.0.0',
      loaded: false,
      retired: false,
      phase: 'completed',
      reason: 'already-active',
    });
    assert.deepEqual(harness.loads, ['monitor@1.0.0']);

    const second = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '2.0.0' }),
    );
    assert.deepEqual(second, {
      slotId: 'monitor',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      loaded: true,
      retired: true,
      phase: 'completed',
    });
    assert.deepEqual(harness.loads, ['monitor@1.0.0', 'monitor@2.0.0']);

    const rollback = outcomeOf(await call(ts.base, 'POST', '/control/extensions/monitor/rollback'));
    assert.deepEqual(rollback, {
      slotId: 'monitor',
      rolledBack: false,
      reason: 'no-retiring-version',
    });
    const retire = outcomeOf(await call(ts.base, 'POST', '/control/extensions/monitor/retire'));
    assert.deepEqual(retire, {
      slotId: 'monitor',
      retired: false,
      reason: 'no-retiring-version',
    });

    for (const [path, body] of [
      ['/control/extensions/gadget/upgrade', { version: '1.0.0' }],
      ['/control/extensions/gadget/rollback', undefined],
      ['/control/extensions/gadget/retire', undefined],
      ['/control/extensions/aws/upgrade', { version: '1.0.0' }],
      ['/control/extensions/aws/rollback', undefined],
      ['/control/extensions/aws/retire', undefined],
    ] as const) {
      const result = await call(ts.base, 'POST', path, body);
      const problem = assertProblem(result, 404, 'E_NOT_FOUND');
      assert.ok(typeof problem['context'] === 'object');
    }

    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/gadget/upgrade', { extra: true }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade?force=1', { version: '1.0.0' }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/monitor/rollback?force=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/monitor/retire?force=1'),
      400,
      'E_VALIDATION_FAILED',
    );

    harness.configured.set('aws', 5 as unknown as string);
    const numeric = assertProblem(
      await call(ts.base, 'POST', '/control/extensions/aws/upgrade', { version: '1.0.0' }),
      500,
      'E_INTERNAL',
    );
    assert.match(String(numeric['detail']), /extensionUpgrades\.configuredVersion/);
    harness.configured.set('gcp', '');
    const empty = assertProblem(
      await call(ts.base, 'POST', '/control/extensions/gcp/upgrade', { version: '1.0.0' }),
      500,
      'E_INTERNAL',
    );
    assert.match(String(empty['detail']), /extensionUpgrades\.configuredVersion/);
    harness.configured.delete('aws');
    harness.configured.delete('gcp');

    harness.configured.delete('monitor');
    const leasedRetire = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/retire'),
    );
    assert.deepEqual(leasedRetire, {
      slotId: 'monitor',
      retired: false,
      reason: 'no-retiring-version',
    });
    harness.configured.set('gcp', '1.0.0');
    const configuredRetire = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/gcp/retire'),
    );
    assert.deepEqual(configuredRetire, {
      slotId: 'gcp',
      retired: false,
      reason: 'no-retiring-version',
    });
  } finally {
    await ts.close();
  }
});

test('retire timeout leaves the old version draining until retire or rollback', async () => {
  const harness = createPorts({ timeoutMs: 4, pollMs: 2 });
  harness.configured.set('monitor', '1.0.0');
  harness.live.add('monitor@1.0.0');
  const ts = await start(harness.ports);
  try {
    const pending = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '2.0.0' }),
    );
    assert.deepEqual(pending, {
      slotId: 'monitor',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      loaded: true,
      retired: false,
      phase: 'retiring',
      pendingVersion: '1.0.0',
      reason: 'E_EXTENSION_RETIRE_TIMEOUT',
    });
    assert.deepEqual(harness.sleeps, [2]);

    const blocked = outcomeOf(await call(ts.base, 'POST', '/control/extensions/monitor/retire'));
    assert.deepEqual(blocked, {
      slotId: 'monitor',
      retired: false,
      reason: 'E_REFERENCES_LIVE',
    });
    harness.live.delete('monitor@1.0.0');
    const drained = outcomeOf(await call(ts.base, 'POST', '/control/extensions/monitor/retire'));
    assert.deepEqual(drained, { slotId: 'monitor', retired: true });
    assert.equal(Object.hasOwn(drained, 'reason'), false);

    harness.live.add('monitor@2.0.0');
    const third = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '3.0.0' }),
    );
    assert.equal(third['phase'], 'retiring');
    assert.equal(third['pendingVersion'], '2.0.0');
    assert.deepEqual(harness.sleeps, [2, 2]);
    harness.live.delete('monitor@2.0.0');
    const rolledBack = outcomeOf(await call(ts.base, 'POST', '/control/extensions/monitor/rollback'));
    assert.deepEqual(rolledBack, {
      slotId: 'monitor',
      rolledBack: true,
      fromVersion: '3.0.0',
      toVersion: '2.0.0',
    });
    const cleaned = outcomeOf(await call(ts.base, 'POST', '/control/extensions/monitor/retire'));
    assert.deepEqual(cleaned, { slotId: 'monitor', retired: true });

    harness.live.add('monitor@2.0.0');
    const override = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', {
        version: '4.0.0',
        retireTimeoutMs: 0,
      }),
    );
    assert.equal(override['phase'], 'retiring');
    assert.equal(override['pendingVersion'], '2.0.0');
    assert.deepEqual(harness.sleeps, [2, 2]);
  } finally {
    await ts.close();
  }
});

test('load failure restores the previous lease and concurrent mutations are refused', async () => {
  const harness = createPorts({ timeoutMs: 2, pollMs: 1 });
  harness.configured.set('monitor', '1.0.0');
  const ts = await start(harness.ports);
  try {
    const activation = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '1.0.0' }),
    );
    assert.equal(activation['loaded'], true);

    harness.control.gate = createGate();
    const pending = call(ts.base, 'POST', '/control/extensions/monitor/upgrade', {
      version: '2.0.0',
    });
    await waitFor(() => harness.loads.includes('monitor@2.0.0'));
    const busy = assertProblem(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '3.0.0' }),
      409,
      'E_UPGRADE_IN_PROGRESS',
    );
    assert.equal(busy['retryable'], true);
    assert.deepEqual(busy['context'], { slotId: 'monitor' });
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/monitor/rollback'),
      409,
      'E_UPGRADE_IN_PROGRESS',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/monitor/retire'),
      409,
      'E_UPGRADE_IN_PROGRESS',
    );
    harness.control.gate.release();
    const completed = outcomeOf(await pending);
    assert.deepEqual(completed, {
      slotId: 'monitor',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      loaded: true,
      retired: true,
      phase: 'completed',
    });
    harness.control.gate = null;

    harness.fails.add('monitor@9.9.9');
    const failed = assertProblem(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '9.9.9' }),
      500,
      'E_EXTENSION_LOAD_FAILED',
    );
    assert.equal(failed['retryable'], true);
    assert.deepEqual(failed['context'], { slotId: 'monitor', version: '9.9.9' });
    assert.match(String(failed['detail']), /slot "monitor" version "9\.9\.9"/);
    assert.match(String(failed['detail']), /artifact 9\.9\.9 is unreadable/);

    const restored = outcomeOf(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: '2.0.0' }),
    );
    assert.deepEqual(restored, {
      slotId: 'monitor',
      fromVersion: '2.0.0',
      toVersion: '2.0.0',
      loaded: false,
      retired: false,
      phase: 'completed',
      reason: 'already-active',
    });
    const retired = outcomeOf(await call(ts.base, 'POST', '/control/extensions/monitor/retire'));
    assert.deepEqual(retired, { slotId: 'monitor', retired: true });
  } finally {
    await ts.close();
  }
});

test('synchronous load throws surface as extension load failures and error translation passes other errors through', async () => {
  const translated = translateExtensionUpgradeError(
    new ExtensionUpgradeError('E_EXTENSION_LOAD_FAILED', 'ai', '2.0.0', 'boom'),
  );
  assert.ok(translated instanceof NovaError);
  assert.equal(translated.code, 'E_EXTENSION_LOAD_FAILED');
  assert.equal(translated.status, 500);
  assert.deepEqual(translated.context, { slotId: 'ai', version: '2.0.0' });
  const plain = new Error('plain');
  assert.equal(translateExtensionUpgradeError(plain), plain);
  assert.equal(isNovaErrorCode('E_EXTENSION_LOAD_FAILED'), true);

  const syncPorts: ExtensionUpgradePorts = {
    configuredVersion: (slotId) => (slotId === 'ai' ? '1.0.0' : undefined),
    load: () => {
      throw 'sync load failure';
    },
  };
  const ts = await start(syncPorts);
  try {
    const failed = assertProblem(
      await call(ts.base, 'POST', '/control/extensions/ai/upgrade', { version: '2.0.0' }),
      500,
      'E_EXTENSION_LOAD_FAILED',
    );
    assert.match(String(failed['detail']), /sync load failure/);
    assert.deepEqual(failed['context'], { slotId: 'ai', version: '2.0.0' });
  } finally {
    await ts.close();
  }
});
