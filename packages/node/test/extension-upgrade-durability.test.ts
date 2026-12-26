import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_AUDIT_KEEP_ARCHIVES,
  DEFAULT_EXTENSION_AUDIT_MAX_BYTES,
  EXTENSION_UPGRADE_AUDIT_FILE,
  ExtensionUpgradeAuditLog,
  MAX_EXTENSION_AUDIT_KEEP_ARCHIVES,
  MAX_EXTENSION_AUDIT_MAX_BYTES,
  type ExtensionUpgradeAuditLogOptions,
  type ExtensionUpgradeAuditRecord,
} from '../src/http/upgrade-audit.ts';
import {
  EXTENSION_UPGRADE_LEASE_FILE,
  ExtensionUpgradeLeaseStore,
} from '../src/http/upgrade-lease.ts';
import {
  ExtensionUpgradeSurface,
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
  close(options?: { keepDir?: boolean }): Promise<void>;
}

interface PortHarness {
  readonly configured: Map<string, string>;
  readonly live: Set<string>;
  readonly fails: Set<string>;
  readonly loads: string[];
  readonly ports: ExtensionUpgradePorts;
}

function createPorts(): PortHarness {
  const configured = new Map<string, string>();
  const live = new Set<string>();
  const fails = new Set<string>();
  const loads: string[] = [];
  const ports: ExtensionUpgradePorts = {
    configuredVersion: (slotId) => configured.get(slotId),
    load: async (slotId, version) => {
      loads.push(`${slotId}@${version}`);
      if (fails.has(`${slotId}@${version}`)) {
        throw new Error(`artifact ${version} is unreadable`);
      }
    },
    inUse: (slotId, version) => live.has(`${slotId}@${version}`),
    sleep: async () => undefined,
  };
  return { configured, live, fails, loads, ports };
}

function serverConfig(dir: string): ReturnType<typeof parseUserConfig> {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
}

async function start(ports: ExtensionUpgradePorts | undefined, dir: string): Promise<TestServer> {
  const server = createNovaServer(
    serverConfig(dir),
    ports === undefined ? {} : { extensionUpgrades: ports },
  );
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    async close(options: { keepDir?: boolean } = {}): Promise<void> {
      await server.close();
      if (options.keepDir !== true) rmSync(dir, { recursive: true, force: true });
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

function leaseBody(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  const results = result.json?.['results'] as Record<string, unknown>;
  assert.ok(results !== undefined);
  return results['lease'] as Record<string, unknown>;
}

function leaseShape(result: HttpResult): Record<string, unknown> {
  const lease = leaseBody(result);
  const shaped: Record<string, unknown> = { ...lease };
  const normalize = (value: unknown): unknown =>
    value === null
      ? null
      : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? 'timestamp'
        : value;
  for (const key of ['activeSince', 'retiringSince']) {
    shaped[key] = normalize(shaped[key]);
  }
  if (Array.isArray(shaped['history'])) {
    shaped['history'] = (shaped['history'] as Array<Record<string, unknown>>).map((entry) => ({
      ...entry,
      since: normalize(entry['since']),
      until: normalize(entry['until']),
    }));
  }
  return shaped;
}

function auditRecord(
  slotId: string,
  outcome: Record<string, unknown>,
  action: ExtensionUpgradeAuditRecord['action'] = 'upgrade',
): ExtensionUpgradeAuditRecord {
  return { action, slotId, timestamp: 1, ok: true, outcome, events: [] };
}

function entryLine(seq: number, slotId: string): string {
  return `${JSON.stringify({
    seq,
    action: 'upgrade',
    slotId,
    timestamp: seq,
    ok: true,
    outcome: { toVersion: '1.0.0' },
    events: [],
  })}\n`;
}

test('audit log rotation options are validated within their bounds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-rotate-opts-'));
  try {
    const file = join(dir, 'audit.jsonl');
    const cases: readonly (readonly [Record<string, unknown>, string, string])[] = [
      [{ maxBytes: 0 }, 'extensionUpgradeAudit.maxBytes', 'must be an integer in [1, 16777216]'],
      [{ maxBytes: 1.5 }, 'extensionUpgradeAudit.maxBytes', 'must be an integer in [1, 16777216]'],
      [
        { maxBytes: MAX_EXTENSION_AUDIT_MAX_BYTES + 1 },
        'extensionUpgradeAudit.maxBytes',
        'must be an integer in [1, 16777216]',
      ],
      [{ maxBytes: '5' }, 'extensionUpgradeAudit.maxBytes', 'must be an integer in [1, 16777216]'],
      [
        { keepArchives: 0 },
        'extensionUpgradeAudit.keepArchives',
        'must be an integer in [1, 16]',
      ],
      [
        { keepArchives: MAX_EXTENSION_AUDIT_KEEP_ARCHIVES + 1 },
        'extensionUpgradeAudit.keepArchives',
        'must be an integer in [1, 16]',
      ],
      [
        { keepArchives: 2.5 },
        'extensionUpgradeAudit.keepArchives',
        'must be an integer in [1, 16]',
      ],
      [{ keepArchives: '2' }, 'extensionUpgradeAudit.keepArchives', 'must be an integer in [1, 16]'],
    ];
    for (const [overrides, path, message] of cases) {
      assert.throws(
        () => new ExtensionUpgradeAuditLog({ file, ...overrides } as ExtensionUpgradeAuditLogOptions),
        (error: unknown) =>
          error instanceof ConfigError && error.path === path && error.message === `${path}: ${message}`,
      );
    }
    const minLog = new ExtensionUpgradeAuditLog({ file, maxBytes: 1, keepArchives: 1 });
    const maxLog = new ExtensionUpgradeAuditLog({
      file: join(dir, 'max.jsonl'),
      maxBytes: MAX_EXTENSION_AUDIT_MAX_BYTES,
      keepArchives: MAX_EXTENSION_AUDIT_KEEP_ARCHIVES,
    });
    assert.equal(minLog.read('monitor').total, 0);
    assert.equal(maxLog.read('monitor').total, 0);
    assert.equal(DEFAULT_EXTENSION_AUDIT_MAX_BYTES, 1_048_576);
    assert.equal(DEFAULT_EXTENSION_AUDIT_KEEP_ARCHIVES, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit log rotates gzip archives, keeps the newest window and reads across them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-rotate-'));
  try {
    const file = join(dir, 'audit.jsonl');
    const log = new ExtensionUpgradeAuditLog({ file, maxBytes: 200, keepArchives: 2 });
    for (let index = 1; index <= 5; index += 1) {
      const entry = log.append(auditRecord('monitor', { toVersion: `${index}.0.0` }));
      assert.equal(entry?.seq, index);
    }
    assert.deepEqual(readdirSync(dir).sort(), [
      'audit.jsonl',
      'audit.jsonl.1.gz',
      'audit.jsonl.2.gz',
    ]);
    const read = log.read('monitor');
    assert.equal(read.total, 3);
    assert.deepEqual(
      read.entries.map((entry) => entry.seq),
      [3, 4, 5],
    );
    assert.deepEqual(
      log.read('monitor', 1).entries.map((entry) => entry.seq),
      [5],
    );
    assert.deepEqual(log.read('ai'), { slotId: 'ai', total: 0, entries: [] });

    const continued = new ExtensionUpgradeAuditLog({ file, maxBytes: 200, keepArchives: 2 });
    const sixth = continued.append(auditRecord('monitor', { toVersion: '6.0.0' }));
    assert.equal(sixth?.seq, 6);
    assert.deepEqual(
      continued.read('monitor').entries.map((entry) => entry.seq),
      [4, 5, 6],
    );

    writeFileSync(join(dir, 'audit.jsonl.1.gz'), 'not gzip data');
    assert.deepEqual(
      continued.read('monitor').entries.map((entry) => entry.seq),
      [4, 6],
    );
    rmSync(file);
    assert.deepEqual(
      new ExtensionUpgradeAuditLog({ file, maxBytes: 200, keepArchives: 2 }).read('monitor').entries.map(
        (entry) => entry.seq,
      ),
      [4],
    );

    const quietDir = mkdtempSync(join(tmpdir(), 'novadb-extlease-quiet-'));
    try {
      const quietFile = join(quietDir, 'audit.jsonl');
      const quiet = new ExtensionUpgradeAuditLog({ file: quietFile, maxBytes: 1000, keepArchives: 1 });
      quiet.append(auditRecord('monitor', { toVersion: '1.0.0' }));
      assert.equal(quiet.append(auditRecord('monitor', { toVersion: '2.0.0' }))?.seq, 2);
      assert.equal(existsSync(`${quietFile}.1.gz`), false);
    } finally {
      rmSync(quietDir, { recursive: true, force: true });
    }

    const allDir = mkdtempSync(join(tmpdir(), 'novadb-extlease-allarchives-'));
    try {
      const allFile = join(allDir, 'audit.jsonl');
      for (let index = 1; index <= MAX_EXTENSION_AUDIT_KEEP_ARCHIVES; index += 1) {
        writeFileSync(
          join(allDir, `audit.jsonl.${index}.gz`),
          gzipSync(Buffer.from(entryLine(MAX_EXTENSION_AUDIT_KEEP_ARCHIVES + 1 - index, 'monitor'))),
        );
      }
      writeFileSync(allFile, `${entryLine(MAX_EXTENSION_AUDIT_KEEP_ARCHIVES + 1, 'monitor')}${entryLine(MAX_EXTENSION_AUDIT_KEEP_ARCHIVES + 1, 'monitor')}`);
      const all = new ExtensionUpgradeAuditLog({ file: allFile });
      const page = all.read('monitor');
      assert.equal(page.total, MAX_EXTENSION_AUDIT_KEEP_ARCHIVES + 1);
      assert.deepEqual(
        page.entries.map((entry) => entry.seq),
        Array.from({ length: MAX_EXTENSION_AUDIT_KEEP_ARCHIVES + 1 }, (_, index) => index + 1),
      );
      assert.equal(all.append(auditRecord('monitor', { toVersion: '9.0.0' }))?.seq, 18);
    } finally {
      rmSync(allDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed rotation and unusable audit paths fall back to best effort appends', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-rotate-fail-'));
  try {
    const file = join(dir, 'audit.jsonl');
    writeFileSync(file, '');
    mkdirSync(`${file}.1.gz`, { recursive: true });
    const log = new ExtensionUpgradeAuditLog({ file, maxBytes: 100, keepArchives: 1 });
    assert.equal(log.append(auditRecord('monitor', { toVersion: '1.0.0' }))?.seq, 1);
    assert.equal(log.append(auditRecord('monitor', { toVersion: '2.0.0' }))?.seq, 2);
    assert.deepEqual(
      log.read('monitor').entries.map((entry) => entry.seq),
      [1, 2],
    );

    writeFileSync(join(dir, 'blocker'), 'not a directory');
    const blockedLog = new ExtensionUpgradeAuditLog({
      file: join(dir, 'blocker', 'audit.jsonl'),
    });
    assert.equal(blockedLog.append(auditRecord('monitor', { toVersion: '1.0.0' })), null);
    assert.deepEqual(blockedLog.read('monitor'), { slotId: 'monitor', total: 0, entries: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lease checkpoint store validates schema and replaces the file atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-store-'));
  try {
    assert.throws(
      () => new ExtensionUpgradeLeaseStore({ file: '' }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionUpgradeLeases.file' &&
        error.message === 'extensionUpgradeLeases.file: must be a non-empty string',
    );
    const file = join(dir, 'nested', 'leases.json');
    const store = new ExtensionUpgradeLeaseStore({ file });
    assert.deepEqual(store.read(), {});
    assert.equal(
      store.write({
        monitor: { active: '2.0.0', retiring: '1.0.0', activeSince: 10, retiringSince: 20 },
        ai: { active: '1.0.0' },
      }),
      true,
    );
    assert.deepEqual(store.read(), {
      monitor: { active: '2.0.0', retiring: '1.0.0', activeSince: 10, retiringSince: 20 },
      ai: { active: '1.0.0' },
    });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      schema: 3,
      slots: {
        monitor: { active: '2.0.0', retiring: '1.0.0', activeSince: 10, retiringSince: 20 },
        ai: { active: '1.0.0' },
      },
    });
    assert.equal(store.write({ monitor: { active: '3.0.0' } }), true);
    assert.deepEqual(store.read(), { monitor: { active: '3.0.0' } });

    const legacy = {
      schema: 1,
      slots: { monitor: { active: '2.0.0', retiring: '1.0.0' } },
    };
    writeFileSync(file, JSON.stringify(legacy));
    assert.deepEqual(store.read(), {
      monitor: { active: '2.0.0', retiring: '1.0.0' },
    });
    writeFileSync(
      file,
      JSON.stringify({
        schema: 2,
        slots: {
          monitor: { active: '2.0.0', retiring: '1.0.0', activeSince: 10, retiringSince: 20 },
          old: { active: '1.0.0' },
          badA: { active: '1.0.0', activeSince: -1 },
          badB: { active: '1.0.0', activeSince: 1.5 },
          badC: { active: '1.0.0', activeSince: '3' },
          badD: { active: '1.0.0', retiring: '0.9.0', retiringSince: '2' },
          badE: { active: '1.0.0', activeSince: 9007199254740992 },
        },
      }),
    );
    assert.deepEqual(store.read(), {
      monitor: { active: '2.0.0', retiring: '1.0.0', activeSince: 10, retiringSince: 20 },
      old: { active: '1.0.0' },
    });

    const malformed: readonly (readonly [string, Record<string, unknown>])[] = [
      ['{truncated', {}],
      ['[]', {}],
      [JSON.stringify({ schema: 4, slots: { monitor: { active: '1.0.0' } } }), {}],
      [JSON.stringify({ schema: 1, slots: [] }), {}],
      [
        JSON.stringify({
          schema: 1,
          slots: {
            '': { active: '1.0.0' },
            ['x'.repeat(65)]: { active: '1.0.0' },
            bad1: 'nope',
            bad2: { active: 5 },
            bad3: { active: 'bad!' },
            bad4: { active: '1.0.0', retiring: 5 },
            bad5: { active: '1.0.0', retiring: 'bad!' },
            bad6: { active: '1.0.0', retiring: '1.0.0' },
            good: { active: '2.0.0', retiring: '1.0.0', extra: true },
          },
        }),
        { good: { active: '2.0.0', retiring: '1.0.0' } },
      ],
    ];
    for (const [text, expected] of malformed) {
      writeFileSync(file, text);
      assert.deepEqual(store.read(), expected);
    }

    const blockedDir = mkdtempSync(join(tmpdir(), 'novadb-extlease-blocked-'));
    try {
      const blockedFile = join(blockedDir, 'leases.json');
      mkdirSync(blockedFile);
      const blocked = new ExtensionUpgradeLeaseStore({ file: blockedFile });
      assert.equal(blocked.write({ monitor: { active: '1.0.0' } }), false);
      assert.equal(existsSync(`${blockedFile}.tmp`), false);
      assert.deepEqual(blocked.read(), {});

      const tempBlocked = join(blockedDir, 'other.json');
      mkdirSync(`${tempBlocked}.tmp`);
      const withTempDir = new ExtensionUpgradeLeaseStore({ file: tempBlocked });
      assert.equal(withTempDir.write({ monitor: { active: '1.0.0' } }), false);
      assert.deepEqual(withTempDir.read(), {});
    } finally {
      rmSync(blockedDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface validates durability options and keeps direct operations consistent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-surface-'));
  try {
    const configured = new Map<string, string>([['monitor', '1.0.0']]);
    const ports: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => configured.get(slotId),
      load: async () => undefined,
    };
    const validationAudit = join(dir, 'validate.jsonl');
    assert.throws(
      () => new ExtensionUpgradeSurface(ports, { auditFile: validationAudit, auditMaxBytes: 0 }),
      (error: unknown) => error instanceof ConfigError && error.path === 'extensionUpgradeAudit.maxBytes',
    );
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(ports, { auditFile: validationAudit, auditKeepArchives: 0 }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionUpgradeAudit.keepArchives',
    );
    assert.throws(
      () => new ExtensionUpgradeSurface(ports, { leaseFile: '' }),
      (error: unknown) => error instanceof ConfigError && error.path === 'extensionUpgradeLeases.file',
    );

    const auditFile = join(dir, 'audit.jsonl');
    const leaseFile = join(dir, 'leases.json');
    const surface = new ExtensionUpgradeSurface(ports, {
      auditFile,
      auditMaxBytes: 250,
      auditKeepArchives: 1,
      leaseFile,
      now: () => 1234,
    });
    assert.deepEqual(await surface.rollback('unknown'), null);
    assert.deepEqual(await surface.upgrade('unknown', { version: '1.0.0' }), null);
    assert.equal(surface.retire('unknown'), null);
    assert.equal(existsSync(leaseFile), false);

    assert.equal((await surface.upgrade('monitor', { version: '1.0.0' }))?.toVersion, '1.0.0');
    assert.equal((await surface.upgrade('monitor', { version: '2.0.0' }))?.toVersion, '2.0.0');
    assert.equal(existsSync(`${auditFile}.1.gz`), true);
    assert.equal(surface.audit('monitor').total, 2);
    assert.deepEqual(surface.lease('monitor'), {
      slotId: 'monitor',
      active: '2.0.0',
      retiring: null,
      revoked: ['1.0.0'],
      activeSince: 1234,
      retiringSince: null,
      history: [{ version: '1.0.0', outcome: 'replaced', since: 1234, until: 1234 }],
    });
    assert.throws(
      () => surface.lease('unknown'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_FOUND' &&
        error.context?.['slotId'] === 'unknown',
    );
    assert.equal((await surface.rollback('monitor'))?.rolledBack, false);
    assert.equal(surface.retire('monitor')?.retired, false);
    assert.deepEqual(JSON.parse(readFileSync(leaseFile, 'utf8')), {
      schema: 3,
      slots: {
        monitor: {
          active: '2.0.0',
          activeSince: 1234,
          history: [{ version: '1.0.0', outcome: 'replaced', since: 1234, until: 1234 }],
        },
      },
    });

    const memory = new ExtensionUpgradeSurface(ports, { auditFile: null, leaseFile: null });
    assert.deepEqual(memory.lease('monitor'), {
      slotId: 'monitor',
      active: null,
      retiring: null,
      revoked: [],
      activeSince: null,
      retiringSince: null,
      history: [],
    });
    assert.deepEqual(memory.audit('monitor'), { slotId: 'monitor', total: 0, entries: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lease checkpoint restores active and retiring leases across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-restart-'));
  const firstHarness = createPorts();
  firstHarness.configured.set('monitor', '1.0.0');
  firstHarness.live.add('monitor@1.0.0');
  const first = await start(firstHarness.ports, dir);
  try {
    assert.equal(
      (await call(first.base, 'POST', '/control/extensions/monitor/upgrade', { version: '1.0.0' }))
        .status,
      200,
    );
    const pending = await call(first.base, 'POST', '/control/extensions/monitor/upgrade', {
      version: '2.0.0',
      retireTimeoutMs: 0,
    });
    assert.equal(outcomeOf(pending)['phase'], 'retiring');
    assert.deepEqual(leaseShape(await call(first.base, 'GET', '/control/extensions/monitor/lease')), {
      slotId: 'monitor',
      active: '2.0.0',
      retiring: '1.0.0',
      revoked: [],
      activeSince: 'timestamp',
      retiringSince: 'timestamp',
      history: [],
    });
  } finally {
    await first.close({ keepDir: true });
  }

  const secondHarness = createPorts();
  secondHarness.configured.set('monitor', '2.0.0');
  secondHarness.live.add('monitor@1.0.0');
  const second = await start(secondHarness.ports, dir);
  try {
    assert.deepEqual(leaseShape(await call(second.base, 'GET', '/control/extensions/monitor/lease')), {
      slotId: 'monitor',
      active: '2.0.0',
      retiring: '1.0.0',
      revoked: [],
      activeSince: 'timestamp',
      retiringSince: 'timestamp',
      history: [],
    });
    assertProblem(
      await call(second.base, 'GET', '/control/extensions/monitor/lease?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    const unknown = assertProblem(
      await call(second.base, 'GET', '/control/extensions/unknown/lease'),
      404,
      'E_NOT_FOUND',
    );
    assert.deepEqual(unknown['context'], { slotId: 'unknown' });

    const replay = outcomeOf(
      await call(second.base, 'POST', '/control/extensions/monitor/upgrade', { version: '2.0.0' }),
    );
    assert.deepEqual(replay, {
      slotId: 'monitor',
      fromVersion: '2.0.0',
      toVersion: '2.0.0',
      loaded: false,
      retired: false,
      phase: 'completed',
      reason: 'already-active',
    });
    assert.deepEqual(secondHarness.loads, []);
    assert.deepEqual(outcomeOf(await call(second.base, 'POST', '/control/extensions/monitor/retire')), {
      slotId: 'monitor',
      retired: false,
      reason: 'E_REFERENCES_LIVE',
    });
    secondHarness.live.delete('monitor@1.0.0');
    assert.deepEqual(outcomeOf(await call(second.base, 'POST', '/control/extensions/monitor/retire')), {
      slotId: 'monitor',
      retired: true,
    });
    assert.deepEqual(leaseShape(await call(second.base, 'GET', '/control/extensions/monitor/lease')), {
      slotId: 'monitor',
      active: '2.0.0',
      retiring: null,
      revoked: ['1.0.0'],
      activeSince: 'timestamp',
      retiringSince: null,
      history: [
        { version: '1.0.0', outcome: 'retired', since: 'timestamp', until: 'timestamp' },
      ],
    });
  } finally {
    await second.close({ keepDir: true });
  }

  const thirdHarness = createPorts();
  thirdHarness.configured.set('monitor', '1.0.0');
  const third = await start(thirdHarness.ports, dir);
  try {
    assert.deepEqual(leaseShape(await call(third.base, 'GET', '/control/extensions/monitor/lease')), {
      slotId: 'monitor',
      active: null,
      retiring: null,
      revoked: [],
      activeSince: null,
      retiringSince: null,
      history: [],
    });
    const upgraded = outcomeOf(
      await call(third.base, 'POST', '/control/extensions/monitor/upgrade', { version: '1.0.0' }),
    );
    assert.deepEqual(upgraded, {
      slotId: 'monitor',
      toVersion: '1.0.0',
      loaded: true,
      retired: false,
      phase: 'completed',
    });
  } finally {
    await third.close();
  }
});

test('rollback survives a restart and uncommitted failed loads are never checkpointed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-rollback-'));
  const firstHarness = createPorts();
  firstHarness.configured.set('monitor', '1.0.0');
  firstHarness.live.add('monitor@1.0.0');
  const first = await start(firstHarness.ports, dir);
  try {
    assert.equal(
      (await call(first.base, 'POST', '/control/extensions/monitor/upgrade', { version: '1.0.0' }))
        .status,
      200,
    );
    assert.equal(
      (
        await call(first.base, 'POST', '/control/extensions/monitor/upgrade', {
          version: '2.0.0',
          retireTimeoutMs: 0,
        })
      ).status,
      200,
    );
  } finally {
    await first.close({ keepDir: true });
  }

  const secondHarness = createPorts();
  secondHarness.configured.set('monitor', '2.0.0');
  secondHarness.live.add('monitor@1.0.0');
  const second = await start(secondHarness.ports, dir);
  try {
    assert.deepEqual(outcomeOf(await call(second.base, 'POST', '/control/extensions/monitor/rollback')), {
      slotId: 'monitor',
      rolledBack: true,
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
    });
    assert.deepEqual(leaseShape(await call(second.base, 'GET', '/control/extensions/monitor/lease')), {
      slotId: 'monitor',
      active: '1.0.0',
      retiring: '2.0.0',
      revoked: [],
      activeSince: 'timestamp',
      retiringSince: 'timestamp',
      history: [],
    });
  } finally {
    await second.close({ keepDir: true });
  }

  const thirdHarness = createPorts();
  thirdHarness.configured.set('monitor', '1.0.0');
  const third = await start(thirdHarness.ports, dir);
  try {
    assert.deepEqual(leaseShape(await call(third.base, 'GET', '/control/extensions/monitor/lease')), {
      slotId: 'monitor',
      active: '1.0.0',
      retiring: '2.0.0',
      revoked: [],
      activeSince: 'timestamp',
      retiringSince: 'timestamp',
      history: [],
    });
    assert.deepEqual(outcomeOf(await call(third.base, 'POST', '/control/extensions/monitor/retire')), {
      slotId: 'monitor',
      retired: true,
    });
    assert.deepEqual(leaseShape(await call(third.base, 'GET', '/control/extensions/monitor/lease')), {
      slotId: 'monitor',
      active: '1.0.0',
      retiring: null,
      revoked: ['2.0.0'],
      activeSince: 'timestamp',
      retiringSince: null,
      history: [
        { version: '2.0.0', outcome: 'retired', since: 'timestamp', until: 'timestamp' },
      ],
    });
  } finally {
    await third.close();
  }

  const failedDir = mkdtempSync(join(tmpdir(), 'novadb-extlease-failed-'));
  const failingHarness = createPorts();
  failingHarness.configured.set('ai', '2.0.0');
  failingHarness.fails.add('ai@2.0.0');
  const failing = await start(failingHarness.ports, failedDir);
  try {
    assertProblem(
      await call(failing.base, 'POST', '/control/extensions/ai/upgrade', { version: '2.0.0' }),
      500,
      'E_EXTENSION_LOAD_FAILED',
    );
    assert.equal(existsSync(join(failedDir, EXTENSION_UPGRADE_LEASE_FILE)), false);
  } finally {
    await failing.close({ keepDir: true });
  }
  const restartedHarness = createPorts();
  restartedHarness.configured.set('ai', '2.0.0');
  const restarted = await start(restartedHarness.ports, failedDir);
  try {
    assert.deepEqual(leaseShape(await call(restarted.base, 'GET', '/control/extensions/ai/lease')), {
      slotId: 'ai',
      active: null,
      retiring: null,
      revoked: [],
      activeSince: null,
      retiringSince: null,
      history: [],
    });
  } finally {
    await restarted.close();
  }
});

test('lease restore skips slots whose configured version probe throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-probe-'));
  try {
    const file = join(dir, EXTENSION_UPGRADE_LEASE_FILE);
    writeFileSync(
      file,
      JSON.stringify({
        schema: 1,
        slots: { monitor: { active: '1.0.0' }, ai: { active: '1.0.0' } },
      }),
    );
    const loads: string[] = [];
    const ports: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => {
        if (slotId === 'monitor') throw new Error('config unavailable');
        return slotId === 'ai' ? '1.0.0' : undefined;
      },
      load: async (slotId, version) => {
        loads.push(`${slotId}@${version}`);
      },
    };
    const surface = new ExtensionUpgradeSurface(ports, { leaseFile: file });
    assert.deepEqual(surface.lease('monitor'), {
      slotId: 'monitor',
      active: null,
      retiring: null,
      revoked: [],
      activeSince: null,
      retiringSince: null,
      history: [],
    });
    assert.deepEqual(surface.lease('ai'), {
      slotId: 'ai',
      active: '1.0.0',
      retiring: null,
      revoked: [],
      activeSince: null,
      retiringSince: null,
      history: [],
    });
    await assert.rejects(
      surface.upgrade('monitor', { version: '1.0.0' }),
      (error: unknown) => error instanceof Error && error.message === 'config unavailable',
    );
    const replay = await surface.upgrade('ai', { version: '1.0.0' });
    assert.equal(replay?.reason, 'already-active');
    assert.deepEqual(loads, []);
    assert.equal(existsSync(file), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lease transitions timestamp activation and retirement and restore them across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-times-'));
  try {
    const configured = new Map<string, string>([['monitor', '1.0.0']]);
    const live = new Set<string>();
    const ports: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => configured.get(slotId),
      load: async () => undefined,
      inUse: (_slotId, version) => live.has(version),
      sleep: async () => undefined,
    };
    const file = join(dir, 'leases.json');
    let clock = 1000;
    const surface = new ExtensionUpgradeSurface(ports, {
      auditFile: null,
      leaseFile: file,
      now: () => clock,
    });
    assert.deepEqual(surface.lease('monitor'), {
      slotId: 'monitor',
      active: null,
      retiring: null,
      revoked: [],
      activeSince: null,
      retiringSince: null,
      history: [],
    });
    assert.equal((await surface.upgrade('monitor', { version: '1.0.0' }))?.toVersion, '1.0.0');
    assert.deepEqual(surface.lease('monitor'), {
      slotId: 'monitor',
      active: '1.0.0',
      retiring: null,
      revoked: [],
      activeSince: 1000,
      retiringSince: null,
      history: [],
    });
    live.add('1.0.0');
    clock = 2000;
    const pending = await surface.upgrade('monitor', { version: '2.0.0', retireTimeoutMs: 0 });
    assert.equal(pending?.phase, 'retiring');
    assert.deepEqual(surface.lease('monitor'), {
      slotId: 'monitor',
      active: '2.0.0',
      retiring: '1.0.0',
      revoked: [],
      activeSince: 2000,
      retiringSince: 2000,
      history: [],
    });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      schema: 3,
      slots: {
        monitor: { active: '2.0.0', retiring: '1.0.0', activeSince: 2000, retiringSince: 2000 },
      },
    });
    clock = 2500;
    assert.equal(surface.retire('monitor')?.retired, false);
    assert.deepEqual(surface.lease('monitor'), {
      slotId: 'monitor',
      active: '2.0.0',
      retiring: '1.0.0',
      revoked: [],
      activeSince: 2000,
      retiringSince: 2000,
      history: [],
    });
    clock = 3000;
    assert.deepEqual(await surface.rollback('monitor'), {
      slotId: 'monitor',
      rolledBack: true,
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
    });
    assert.deepEqual(surface.lease('monitor'), {
      slotId: 'monitor',
      active: '1.0.0',
      retiring: '2.0.0',
      revoked: [],
      activeSince: 3000,
      retiringSince: 3000,
      history: [],
    });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      schema: 3,
      slots: {
        monitor: { active: '1.0.0', retiring: '2.0.0', activeSince: 3000, retiringSince: 3000 },
      },
    });

    clock = 9000;
    const restored = new ExtensionUpgradeSurface(ports, {
      auditFile: null,
      leaseFile: file,
      now: () => clock,
    });
    assert.deepEqual(restored.lease('monitor'), {
      slotId: 'monitor',
      active: '1.0.0',
      retiring: '2.0.0',
      revoked: [],
      activeSince: 3000,
      retiringSince: 3000,
      history: [],
    });
    live.delete('1.0.0');
    live.delete('2.0.0');
    clock = 9500;
    assert.deepEqual(restored.retire('monitor'), { slotId: 'monitor', retired: true });
    assert.deepEqual(restored.lease('monitor'), {
      slotId: 'monitor',
      active: '1.0.0',
      retiring: null,
      revoked: ['2.0.0'],
      activeSince: 3000,
      retiringSince: null,
      history: [{ version: '2.0.0', outcome: 'retired', since: 3000, until: 9500 }],
    });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      schema: 3,
      slots: {
        monitor: {
          active: '1.0.0',
          activeSince: 3000,
          history: [{ version: '2.0.0', outcome: 'retired', since: 3000, until: 9500 }],
        },
      },
    });

    writeFileSync(
      file,
      JSON.stringify({ schema: 1, slots: { monitor: { active: '2.0.0', retiring: '1.0.0' } } }),
    );
    configured.set('monitor', '2.0.0');
    live.clear();
    live.add('1.0.0');
    clock = 12000;
    const legacy = new ExtensionUpgradeSurface(ports, {
      auditFile: null,
      leaseFile: file,
      now: () => clock,
    });
    assert.deepEqual(legacy.lease('monitor'), {
      slotId: 'monitor',
      active: '2.0.0',
      retiring: '1.0.0',
      revoked: [],
      activeSince: null,
      retiringSince: null,
      history: [],
    });
    clock = 13000;
    assert.deepEqual(await legacy.rollback('monitor'), {
      slotId: 'monitor',
      rolledBack: true,
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
    });
    assert.deepEqual(legacy.lease('monitor'), {
      slotId: 'monitor',
      active: '1.0.0',
      retiring: '2.0.0',
      revoked: [],
      activeSince: 13000,
      retiringSince: 13000,
      history: [],
    });

    configured.set('ai', '1.0.0');
    live.clear();
    live.add('1.0.0');
    const fresh = new ExtensionUpgradeSurface(ports, {
      auditFile: null,
      leaseFile: join(dir, 'fresh.json'),
      now: () => 500,
    });
    assert.equal(
      (await fresh.upgrade('ai', { version: '2.0.0', retireTimeoutMs: 0 }))?.phase,
      'retiring',
    );
    assert.deepEqual(fresh.lease('ai'), {
      slotId: 'ai',
      active: '2.0.0',
      retiring: '1.0.0',
      revoked: [],
      activeSince: 500,
      retiringSince: 500,
      history: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lease route requires ports and validates query parameters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-noports-'));
  const server = await start(undefined, dir);
  try {
    assertProblem(
      await call(server.base, 'GET', '/control/extensions/monitor/lease'),
      503,
      'E_UPGRADE_UNAVAILABLE',
    );
    assertProblem(
      await call(server.base, 'GET', '/control/extensions/monitor/lease?x=1'),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await server.close();
  }
});
