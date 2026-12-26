import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_AUDIT_LIMIT,
  EXTENSION_UPGRADE_AUDIT_FILE,
  ExtensionUpgradeAuditLog,
  MAX_EXTENSION_AUDIT_LIMIT,
  type ExtensionUpgradeAuditEntry,
  type ExtensionUpgradeAuditRecord,
} from '../src/http/upgrade-audit.ts';
import {
  EXTENSION_SLOT_IDS,
  ExtensionUpgradeSurface,
  parseExtensionAuditCursor,
  parseExtensionAuditLimit,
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
  close(options?: { keepDir?: boolean }): Promise<void>;
}

interface PortHarness {
  readonly configured: Map<string, string>;
  readonly live: Set<string>;
  readonly fails: Set<string>;
  readonly sleeps: number[];
  readonly control: { gate: Promise<void> | null; release: (() => void) | null };
  readonly ports: ExtensionUpgradePorts;
}

function createPorts(): PortHarness {
  const configured = new Map<string, string>();
  const live = new Set<string>();
  const fails = new Set<string>();
  const sleeps: number[] = [];
  const control: { gate: Promise<void> | null; release: (() => void) | null } = {
    gate: null,
    release: null,
  };
  const ports: ExtensionUpgradePorts = {
    configuredVersion: (slotId) => configured.get(slotId),
    load: async (slotId, version) => {
      const gate = control.gate;
      if (gate !== null) {
        await gate;
        control.gate = null;
        control.release = null;
      }
      if (fails.has(`${slotId}@${version}`)) {
        throw new Error(`artifact ${version} is unreadable`);
      }
    },
    inUse: (slotId, version) => live.has(`${slotId}@${version}`),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  return { configured, live, fails, sleeps, control, ports };
}

function serverConfig(dir: string): ReturnType<typeof parseUserConfig> {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
}

async function start(ports?: ExtensionUpgradePorts, dir?: string): Promise<TestServer> {
  const owned = dir === undefined;
  const baseDir = dir ?? mkdtempSync(join(tmpdir(), 'novadb-extaudit-'));
  const server = createNovaServer(
    serverConfig(baseDir),
    ports === undefined ? {} : { extensionUpgrades: ports },
  );
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir: baseDir,
    async close(options: { keepDir?: boolean } = {}): Promise<void> {
      await server.close();
      if (owned && options.keepDir !== true) rmSync(baseDir, { recursive: true, force: true });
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

function auditOf(result: HttpResult): {
  slotId: string;
  total: number;
  entries: readonly ExtensionUpgradeAuditEntry[];
} {
  assert.equal(result.status, 200, result.text);
  const results = result.json?.['results'] as Record<string, unknown>;
  assert.ok(results !== undefined);
  const audit = results['audit'] as Record<string, unknown>;
  assert.equal(typeof audit['slotId'], 'string');
  assert.equal(typeof audit['total'], 'number');
  assert.ok(Array.isArray(audit['entries']));
  return audit as unknown as {
    slotId: string;
    total: number;
    entries: readonly ExtensionUpgradeAuditEntry[];
  };
}

function assertAuditEntry(
  entry: ExtensionUpgradeAuditEntry,
  expected: {
    seq: number;
    action: string;
    slotId: string;
    ok: boolean;
    eventTypes?: readonly string[];
  },
): void {
  assert.equal(entry.seq, expected.seq);
  assert.equal(entry.action, expected.action);
  assert.equal(entry.slotId, expected.slotId);
  assert.equal(entry.ok, expected.ok);
  assert.equal(typeof entry.timestamp, 'number');
  assert.equal(Number.isInteger(entry.timestamp), true);
  assert.equal(typeof entry.outcome, 'object');
  assert.ok(entry.outcome !== null);
  assert.ok(Array.isArray(entry.events));
  for (const event of entry.events) {
    assert.equal(typeof event.type, 'string');
    assert.equal(event.slotId, expected.slotId);
    assert.equal(typeof event.timestamp, 'number');
    assert.equal(typeof event.details, 'object');
  }
  if (expected.eventTypes !== undefined) {
    assert.deepEqual(
      entry.events.map((event) => event.type),
      expected.eventTypes,
    );
  }
}

function validation(action: () => unknown, pattern: RegExp): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_VALIDATION_FAILED');
    assert.equal(error.status, 400);
    assert.match(error.detail ?? '', pattern);
    return true;
  });
}

test('audit route requires ports, validates slot and limit, and reports empty history for known slots', async () => {
  const without = await start();
  try {
    const caps = await call(without.base, 'GET', '/capabilities');
    const capabilities = (caps.json?.['results'] as Record<string, unknown>)['capabilities'];
    assert.ok(Array.isArray(capabilities));
    assert.equal((capabilities as string[]).includes('extension-upgrade'), false);
    const problem = assertProblem(
      await call(without.base, 'GET', '/control/extensions/monitor/audit'),
      503,
      'E_UPGRADE_UNAVAILABLE',
    );
    assert.equal(problem['retryable'], false);
    assertProblem(
      await call(without.base, 'GET', '/control/extensions/monitor/audit?bogus=1'),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await without.close();
  }

  const harness = createPorts();
  const withPorts = await start(harness.ports);
  try {
    assert.deepEqual(EXTENSION_SLOT_IDS, [
      'workbench',
      'ai',
      'monitor',
      'aws',
      'gcp',
      'mqs',
      'virtualization',
    ]);
    const unknownProblem = assertProblem(
      await call(withPorts.base, 'GET', '/control/extensions/unknown/audit'),
      404,
      'E_NOT_FOUND',
    );
    assert.deepEqual(unknownProblem['context'], { slotId: 'unknown' });
    const empty = auditOf(await call(withPorts.base, 'GET', '/control/extensions/monitor/audit'));
    assert.deepEqual(empty, { slotId: 'monitor', total: 0, entries: [] });
    for (const path of [
      '/control/extensions/monitor/audit?other=1',
      '/control/extensions/monitor/audit?limit=0',
      '/control/extensions/monitor/audit?limit=1001',
      '/control/extensions/monitor/audit?limit=abc',
      '/control/extensions/monitor/audit?limit=1.5',
      '/control/extensions/monitor/audit?limit=-1',
      '/control/extensions/monitor/audit?limit=1e2',
      '/control/extensions/monitor/audit?limit=999999999999999999999',
      '/control/extensions/monitor/audit?before=0',
      '/control/extensions/monitor/audit?before=-1',
      '/control/extensions/monitor/audit?before=1.5',
      '/control/extensions/monitor/audit?before=abc',
      '/control/extensions/monitor/audit?before=1e2',
      '/control/extensions/monitor/audit?before=9007199254740992',
      '/control/extensions/monitor/audit?after=-1',
      '/control/extensions/monitor/audit?after=1.5',
      '/control/extensions/monitor/audit?after=abc',
      '/control/extensions/monitor/audit?after=1e2',
      '/control/extensions/monitor/audit?after=9007199254740992',
      '/control/extensions/monitor/audit?after=5&before=5',
      '/control/extensions/monitor/audit?after=6&before=5',
    ]) {
      assertProblem(await call(withPorts.base, 'GET', path), 400, 'E_VALIDATION_FAILED');
    }
    assert.equal(parseExtensionAuditLimit(new URL('http://x/audit')), DEFAULT_EXTENSION_AUDIT_LIMIT);
    assert.equal(parseExtensionAuditLimit(new URL('http://x/audit?limit=1')), 1);
    assert.equal(
      parseExtensionAuditLimit(new URL(`http://x/audit?limit=${MAX_EXTENSION_AUDIT_LIMIT}`)),
      MAX_EXTENSION_AUDIT_LIMIT,
    );
    validation(() => parseExtensionAuditLimit(new URL('http://x/audit?limit=0')), /\[1, 1000\]/);
    validation(() => parseExtensionAuditLimit(new URL('http://x/audit?limit=x')), /\[1, 1000\]/);
    assert.equal(parseExtensionAuditCursor(new URL('http://x/audit'), 'before'), undefined);
    assert.equal(parseExtensionAuditCursor(new URL('http://x/audit?before=1'), 'before'), 1);
    assert.equal(
      parseExtensionAuditCursor(new URL('http://x/audit?after=0'), 'after'),
      0,
    );
    assert.equal(
      parseExtensionAuditCursor(new URL('http://x/audit?before=9007199254740991'), 'before'),
      9007199254740991,
    );
    validation(
      () => parseExtensionAuditCursor(new URL('http://x/audit?before=0'), 'before'),
      /before must be a positive integer/,
    );
    validation(
      () => parseExtensionAuditCursor(new URL('http://x/audit?after=-1'), 'after'),
      /after must be a non-negative integer/,
    );
  } finally {
    await withPorts.close();
  }
});

test('successful upgrade, rollback and retire operations append ordered audit entries', async () => {
  const harness = createPorts();
  harness.configured.set('monitor', '1.0.0');
  harness.configured.set('ai', '1.0.0');
  harness.live.add('monitor@1.0.0');
  const ts = await start(harness.ports);
  try {
    const first = await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', {
      version: '1.0.0',
    });
    assert.equal(first.status, 200, first.text);
    const timedOut = await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', {
      version: '2.0.0',
      retireTimeoutMs: 2,
    });
    assert.equal(timedOut.status, 200, timedOut.text);
    const extension = (timedOut.json?.['results'] as Record<string, unknown>)[
      'extension'
    ] as Record<string, unknown>;
    assert.equal(extension['phase'], 'retiring');
    assert.equal(extension['pendingVersion'], '1.0.0');
    const blocked = await call(ts.base, 'POST', '/control/extensions/monitor/retire');
    assert.equal(blocked.status, 200, blocked.text);
    assert.deepEqual(
      (blocked.json?.['results'] as Record<string, unknown>)['extension'],
      { slotId: 'monitor', retired: false, reason: 'E_REFERENCES_LIVE' },
    );
    const rolled = await call(ts.base, 'POST', '/control/extensions/monitor/rollback');
    assert.equal(rolled.status, 200, rolled.text);
    const rolledOutcome = (rolled.json?.['results'] as Record<string, unknown>)[
      'extension'
    ] as Record<string, unknown>;
    assert.equal(rolledOutcome['rolledBack'], true);
    assert.equal(rolledOutcome['fromVersion'], '2.0.0');
    assert.equal(rolledOutcome['toVersion'], '1.0.0');
    harness.live.delete('monitor@1.0.0');
    const retired = await call(ts.base, 'POST', '/control/extensions/monitor/retire');
    assert.equal(retired.status, 200, retired.text);
    assert.deepEqual((retired.json?.['results'] as Record<string, unknown>)['extension'], {
      slotId: 'monitor',
      retired: true,
    });
    const aiUpgrade = await call(ts.base, 'POST', '/control/extensions/ai/upgrade', {
      version: '1.0.0',
    });
    assert.equal(aiUpgrade.status, 200, aiUpgrade.text);
    const aiRollback = await call(ts.base, 'POST', '/control/extensions/ai/rollback');
    assert.equal(aiRollback.status, 200, aiRollback.text);
    const aiOutcome = (aiRollback.json?.['results'] as Record<string, unknown>)[
      'extension'
    ] as Record<string, unknown>;
    assert.equal(aiOutcome['rolledBack'], false);
    assert.equal(aiOutcome['reason'], 'no-retiring-version');

    const all = auditOf(await call(ts.base, 'GET', '/control/extensions/monitor/audit'));
    assert.equal(all.slotId, 'monitor');
    assert.equal(all.total, 5);
    assert.deepEqual(
      all.entries.map((entry) => [entry.seq, entry.action, entry.ok]),
      [
        [1, 'upgrade', true],
        [2, 'upgrade', true],
        [3, 'retire', true],
        [4, 'rollback', true],
        [5, 'retire', true],
      ],
    );
    assertAuditEntry(all.entries[0]!, {
      seq: 1,
      action: 'upgrade',
      slotId: 'monitor',
      ok: true,
      eventTypes: ['upgrade_started', 'version_registered', 'version_loaded'],
    });
    assert.equal(all.entries[0]!.outcome['toVersion'], '1.0.0');
    assertAuditEntry(all.entries[1]!, {
      seq: 2,
      action: 'upgrade',
      slotId: 'monitor',
      ok: true,
      eventTypes: [
        'upgrade_started',
        'version_registered',
        'version_loaded',
        'retire_pending',
      ],
    });
    assert.equal(all.entries[1]!.outcome['phase'], 'retiring');
    assert.equal(all.entries[1]!.outcome['pendingVersion'], '1.0.0');
    assertAuditEntry(all.entries[2]!, {
      seq: 3,
      action: 'retire',
      slotId: 'monitor',
      ok: true,
      eventTypes: ['retire_pending'],
    });
    assert.equal(all.entries[2]!.outcome['reason'], 'E_REFERENCES_LIVE');
    assertAuditEntry(all.entries[3]!, {
      seq: 4,
      action: 'rollback',
      slotId: 'monitor',
      ok: true,
      eventTypes: ['rollback_started', 'rollback_completed'],
    });
    assert.equal(all.entries[3]!.outcome['toVersion'], '1.0.0');
    assertAuditEntry(all.entries[4]!, {
      seq: 5,
      action: 'retire',
      slotId: 'monitor',
      ok: true,
      eventTypes: ['version_retired'],
    });
    assert.equal(all.entries[4]!.outcome['retired'], true);

    const limited = auditOf(
      await call(ts.base, 'GET', '/control/extensions/monitor/audit?limit=2'),
    );
    assert.equal(limited.total, 5);
    assert.deepEqual(
      limited.entries.map((entry) => entry.seq),
      [4, 5],
    );
    const limitedPage = (
      (await call(ts.base, 'GET', '/control/extensions/monitor/audit?limit=2')).json?.['results'] as Record<string, unknown>
    )['page'] as Record<string, unknown>;
    assert.deepEqual(limitedPage, {
      limit: 2,
      total: 5,
      before: null,
      after: null,
      hasOlder: true,
      hasNewer: false,
      olderCursor: 4,
      newerCursor: null,
    });
    const older = await call(ts.base, 'GET', '/control/extensions/monitor/audit?limit=2&before=4');
    assert.deepEqual(
      auditOf(older).entries.map((entry) => entry.seq),
      [2, 3],
    );
    assert.deepEqual(
      ((older.json?.['results'] as Record<string, unknown>)['page'] as Record<string, unknown>),
      {
        limit: 2,
        total: 5,
        before: 4,
        after: null,
        hasOlder: true,
        hasNewer: true,
        olderCursor: 2,
        newerCursor: 3,
      },
    );
    const oldest = await call(ts.base, 'GET', '/control/extensions/monitor/audit?limit=2&before=2');
    assert.deepEqual(
      auditOf(oldest).entries.map((entry) => entry.seq),
      [1],
    );
    assert.deepEqual(
      ((oldest.json?.['results'] as Record<string, unknown>)['page'] as Record<string, unknown>),
      {
        limit: 2,
        total: 5,
        before: 2,
        after: null,
        hasOlder: false,
        hasNewer: true,
        olderCursor: null,
        newerCursor: 1,
      },
    );
    const newer = await call(ts.base, 'GET', '/control/extensions/monitor/audit?limit=2&after=2');
    assert.deepEqual(
      auditOf(newer).entries.map((entry) => entry.seq),
      [3, 4],
    );
    assert.deepEqual(
      ((newer.json?.['results'] as Record<string, unknown>)['page'] as Record<string, unknown>),
      {
        limit: 2,
        total: 5,
        before: null,
        after: 2,
        hasOlder: true,
        hasNewer: true,
        olderCursor: 3,
        newerCursor: 4,
      },
    );
    const bounded = await call(
      ts.base,
      'GET',
      '/control/extensions/monitor/audit?limit=1&after=1&before=5',
    );
    assert.deepEqual(
      auditOf(bounded).entries.map((entry) => entry.seq),
      [2],
    );
    assert.deepEqual(
      ((bounded.json?.['results'] as Record<string, unknown>)['page'] as Record<string, unknown>),
      {
        limit: 1,
        total: 5,
        before: 5,
        after: 1,
        hasOlder: true,
        hasNewer: true,
        olderCursor: 2,
        newerCursor: 2,
      },
    );
    const emptyBefore = await call(
      ts.base,
      'GET',
      '/control/extensions/monitor/audit?before=1',
    );
    assert.deepEqual(auditOf(emptyBefore).entries, []);
    assert.deepEqual(
      ((emptyBefore.json?.['results'] as Record<string, unknown>)['page'] as Record<string, unknown>),
      {
        limit: DEFAULT_EXTENSION_AUDIT_LIMIT,
        total: 5,
        before: 1,
        after: null,
        hasOlder: false,
        hasNewer: false,
        olderCursor: null,
        newerCursor: null,
      },
    );
    const aiAudit = auditOf(await call(ts.base, 'GET', '/control/extensions/ai/audit'));
    assert.equal(aiAudit.total, 2);
    assert.deepEqual(
      aiAudit.entries.map((entry) => [entry.seq, entry.action, entry.ok]),
      [
        [6, 'upgrade', true],
        [7, 'rollback', true],
      ],
    );
    assert.equal(aiAudit.entries[1]!.outcome['rolledBack'], false);
    assert.equal(aiAudit.entries[1]!.outcome['reason'], 'no-retiring-version');

    const raw = readFileSync(join(ts.dir, EXTENSION_UPGRADE_AUDIT_FILE), 'utf8');
    const lines = raw.trimEnd().split('\n');
    assert.equal(lines.length, 7);
    assert.equal((JSON.parse(lines[0]!) as Record<string, unknown>)['seq'], 1);
  } finally {
    await ts.close();
  }
});

test('failed upgrades are audited with translated errors and orchestrator events', async () => {
  const harness = createPorts();
  harness.configured.set('monitor', '1.0.0');
  harness.fails.add('monitor@2.0.0');
  const ts = await start(harness.ports);
  try {
    const activate = await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', {
      version: '1.0.0',
    });
    assert.equal(activate.status, 200, activate.text);
    const failed = await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', {
      version: '2.0.0',
    });
    const problem = assertProblem(failed, 500, 'E_EXTENSION_LOAD_FAILED');
    assert.deepEqual(problem['context'], { slotId: 'monitor', version: '2.0.0' });
    assert.equal(problem['retryable'], true);
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', { version: 'bad!' }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/unknown/upgrade', { version: '1.0.0' }),
      404,
      'E_NOT_FOUND',
    );

    const audit = auditOf(await call(ts.base, 'GET', '/control/extensions/monitor/audit'));
    assert.equal(audit.total, 2);
    const failure = audit.entries[1]!;
    assertAuditEntry(failure, {
      seq: 2,
      action: 'upgrade',
      slotId: 'monitor',
      ok: false,
      eventTypes: [
        'upgrade_started',
        'version_registered',
        'rollback_completed',
        'upgrade_failed',
      ],
    });
    assert.deepEqual(failure.outcome, {});
    assert.equal(failure.error?.code, 'E_EXTENSION_LOAD_FAILED');
    assert.match(failure.error?.message ?? '', /artifact 2\.0\.0 is unreadable/);
    assert.deepEqual(failure.error?.details, { slotId: 'monitor', version: '2.0.0' });
    assert.equal(failure.events[2]!.details['automatic'], true);

    const inFlight = await start(harness.ports);
    try {
      let release: () => void = () => undefined;
      harness.control.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending = call(inFlight.base, 'POST', '/control/extensions/monitor/upgrade', {
        version: '1.0.0',
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
      const conflict = assertProblem(
        await call(inFlight.base, 'POST', '/control/extensions/monitor/rollback'),
        409,
        'E_UPGRADE_IN_PROGRESS',
      );
      assert.deepEqual(conflict['context'], { slotId: 'monitor' });
      assert.equal(
        auditOf(await call(inFlight.base, 'GET', '/control/extensions/monitor/audit')).total,
        0,
      );
      release();
      const finished = await pending;
      assert.equal(finished.status, 200, finished.text);
      const after = auditOf(await call(inFlight.base, 'GET', '/control/extensions/monitor/audit'));
      assert.equal(after.total, 1);
    } finally {
      await inFlight.close();
    }
  } finally {
    await ts.close();
  }
});

test('direct surface operations audit error shapes without a context or a thrown Error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extaudit-surface-'));
  try {
    const file = join(dir, 'audit.jsonl');
    const configured = new Map<string, string>([['monitor', '1.0.0']]);
    const basePorts: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => configured.get(slotId),
      load: async () => undefined,
    };
    const noAudit = new ExtensionUpgradeSurface(basePorts);
    assert.deepEqual(await noAudit.rollback('unknown'), null);
    assert.deepEqual(await noAudit.upgrade('unknown', { version: '1.0.0' }), null);
    assert.equal(noAudit.retire('unknown'), null);
    const memoryOutcome = await noAudit.upgrade('monitor', { version: '1.0.0' });
    assert.equal(memoryOutcome?.toVersion, '1.0.0');
    assert.deepEqual(await noAudit.rollback('monitor'), {
      slotId: 'monitor',
      rolledBack: false,
      reason: 'no-retiring-version',
    });
    assert.deepEqual(noAudit.retire('monitor'), {
      slotId: 'monitor',
      retired: false,
      reason: 'no-retiring-version',
    });
    assert.deepEqual(noAudit.audit('monitor'), { slotId: 'monitor', total: 0, entries: [] });
    assert.deepEqual(noAudit.auditPage('monitor'), {
      slotId: 'monitor',
      total: 0,
      limit: DEFAULT_EXTENSION_AUDIT_LIMIT,
      before: null,
      after: null,
      entries: [],
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    });
    assert.deepEqual(noAudit.auditPage(null, { limit: 5, before: 7, after: 2 }), {
      slotId: null,
      total: 0,
      limit: 5,
      before: 7,
      after: 2,
      entries: [],
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    });
    assert.throws(
      () => noAudit.auditPage('unknown'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_FOUND' &&
        error.context?.['slotId'] === 'unknown',
    );

    const audited = new ExtensionUpgradeSurface(basePorts, { auditFile: file });
    const plainErrorPorts: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => {
        if (slotId === 'ai') throw new Error('host configuration failed');
        return configured.get(slotId);
      },
      load: async () => undefined,
    };
    const plainErrorSurface = new ExtensionUpgradeSurface(plainErrorPorts, { auditFile: file });
    await assert.rejects(
      plainErrorSurface.upgrade('ai', { version: '1.0.0' }),
      (error: unknown) => error instanceof Error && error.message === 'host configuration failed',
    );
    assert.equal((await audited.audit('ai')).total, 1);
    assert.deepEqual(
      audited.auditPage('ai', { limit: 1 }).entries.map((entry) => entry.seq),
      [1],
    );
    assert.equal(audited.auditPage('ai', { limit: 1 }).hasOlder, false);
    assert.equal(audited.auditPage(null, { limit: 1 }).total, 1);
    const plainFailure = (await audited.audit('ai')).entries[0]!;
    assert.equal(plainFailure.ok, false);
    assert.equal(plainFailure.error?.code, 'E_INTERNAL');
    assert.equal(plainFailure.error?.message, 'host configuration failed');
    assert.equal(Object.hasOwn(plainFailure.error ?? {}, 'details'), false);

    const contextError = Object.assign(new Error('contextual failure'), {
      context: { slotId: 'monitor', attempt: 1 },
    });
    const contextualPorts: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => {
        if (slotId === 'monitor') throw contextError;
        return undefined;
      },
      load: async () => undefined,
    };
    const contextualSurface = new ExtensionUpgradeSurface(contextualPorts, { auditFile: file });
    await assert.rejects(contextualSurface.upgrade('monitor', { version: '1.0.0' }), contextError);
    const contextual = (await contextualSurface.audit('monitor')).entries[0]!;
    assert.equal(contextual.ok, false);
    assert.equal(contextual.error?.code, 'E_INTERNAL');
    assert.deepEqual(contextual.error?.details, { slotId: 'monitor', attempt: 1 });

    const stringPorts: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => {
        if (slotId === 'aws') throw 'string failure';
        return undefined;
      },
      load: async () => undefined,
    };
    const stringSurface = new ExtensionUpgradeSurface(stringPorts, { auditFile: file });
    await assert.rejects(
      stringSurface.upgrade('aws', { version: '1.0.0' }),
      (error: unknown) => error === 'string failure',
    );
    const stringFailure = (await stringSurface.audit('aws')).entries[0]!;
    assert.equal(stringFailure.error?.code, 'E_INTERNAL');
    assert.equal(stringFailure.error?.message, 'string failure');

    assert.throws(
      () => audited.audit('unknown'),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_FOUND' &&
        error.context?.['slotId'] === 'unknown',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit history survives restarts and sequence numbers continue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extaudit-restart-'));
  const harness = createPorts();
  harness.configured.set('monitor', '1.0.0');
  const first = await start(harness.ports, dir);
  try {
    const upgrade = await call(first.base, 'POST', '/control/extensions/monitor/upgrade', {
      version: '1.0.0',
    });
    assert.equal(upgrade.status, 200, upgrade.text);
    assert.equal(
      auditOf(await call(first.base, 'GET', '/control/extensions/monitor/audit')).total,
      1,
    );
  } finally {
    await first.close();
  }

  const secondHarness = createPorts();
  secondHarness.configured.set('monitor', '2.0.0');
  const second = await start(secondHarness.ports, dir);
  try {
    const history = auditOf(await call(second.base, 'GET', '/control/extensions/monitor/audit'));
    assert.equal(history.total, 1);
    assert.equal(history.entries[0]!.seq, 1);
    assert.equal(history.entries[0]!.outcome['toVersion'], '1.0.0');
    const upgrade = await call(second.base, 'POST', '/control/extensions/monitor/upgrade', {
      version: '2.0.0',
    });
    assert.equal(upgrade.status, 200, upgrade.text);
    const after = auditOf(await call(second.base, 'GET', '/control/extensions/monitor/audit'));
    assert.equal(after.total, 2);
    assert.deepEqual(
      after.entries.map((entry) => [entry.seq, entry.outcome['toVersion']]),
      [
        [1, '1.0.0'],
        [2, '2.0.0'],
      ],
    );
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed lines are ignored and audit writes stay best effort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extaudit-malformed-'));
  try {
    const file = join(dir, 'nested', 'audit.jsonl');
    const log = new ExtensionUpgradeAuditLog({ file });
    assert.deepEqual(log.read('monitor'), { slotId: 'monitor', total: 0, entries: [] });
    const record: ExtensionUpgradeAuditRecord = {
      action: 'upgrade',
      slotId: 'monitor',
      timestamp: 10,
      ok: true,
      outcome: { toVersion: '1.0.0' },
      events: [],
    };
    const first = log.append(record);
    assert.equal(first?.seq, 1);
    mkdirSync(join(dir, 'nested'), { recursive: true });
    const valid = JSON.stringify({
      seq: 5,
      action: 'retire',
      slotId: 'monitor',
      timestamp: 20,
      ok: true,
      outcome: { retired: true },
      events: [],
    });
    const badLines = [
      '{truncated',
      '[]',
      JSON.stringify({ seq: 0 }),
      JSON.stringify({ seq: 2, action: 'other', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: '', timestamp: 1, ok: true, outcome: {}, events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1.5, ok: true, outcome: {}, events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: 'yes', outcome: {}, events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: [], events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, error: 'bad', events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, error: { code: 1, message: 'x' }, events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, error: { code: 'E', message: 1 }, events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, error: { code: 'E', message: 'x', details: [] }, events: [] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, events: 'no' }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, events: [1] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, events: [{ type: 1, slotId: 'monitor', timestamp: 1, details: {} }] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, events: [{ type: 'x', slotId: 'monitor', timestamp: 'bad', details: {} }] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, events: [{ type: 'x', slotId: 'monitor', timestamp: 1, details: [] }] }),
      JSON.stringify({ seq: 2, action: 'upgrade', slotId: 'monitor', timestamp: 1, ok: true, outcome: {}, error: { code: 'E', message: 'x' }, events: [{ type: 'x', slotId: 'monitor', timestamp: 1, details: {}, version: 5 }] }),
    ];
    writeFileSync(file, `${readFileSync(file, 'utf8')}${badLines.join('\n')}\n\n${valid}\n`);
    const reloaded = new ExtensionUpgradeAuditLog({ file });
    const read = reloaded.read('monitor');
    assert.equal(read.total, 2);
    assert.deepEqual(
      read.entries.map((entry) => entry.seq),
      [1, 5],
    );
    assert.deepEqual(reloaded.read('monitor', 1).entries.map((entry) => entry.seq), [5]);
    assert.deepEqual(reloaded.read('ai'), { slotId: 'ai', total: 0, entries: [] });
    const next = reloaded.append(record);
    assert.equal(next?.seq, 6);
    assert.equal(reloaded.read('monitor').total, 3);

    const directoryLog = new ExtensionUpgradeAuditLog({ file: dir });
    assert.equal(directoryLog.append(record), null);
    assert.deepEqual(directoryLog.read('monitor'), { slotId: 'monitor', total: 0, entries: [] });

    const harness = createPorts();
    harness.configured.set('monitor', '1.0.0');
    const blockedDir = mkdtempSync(join(tmpdir(), 'novadb-extaudit-blocked-'));
    mkdirSync(join(blockedDir, EXTENSION_UPGRADE_AUDIT_FILE));
    const ts = await start(harness.ports, blockedDir);
    try {
      const upgrade = await call(ts.base, 'POST', '/control/extensions/monitor/upgrade', {
        version: '1.0.0',
      });
      assert.equal(upgrade.status, 200, upgrade.text);
      const audit = auditOf(await call(ts.base, 'GET', '/control/extensions/monitor/audit'));
      assert.equal(audit.total, 0);
    } finally {
      await ts.close();
      rmSync(blockedDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit log cursor pages walk slots, bounds, time windows and validate queries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extaudit-page-'));
  try {
    const file = join(dir, 'audit.jsonl');
    const log = new ExtensionUpgradeAuditLog({ file });
    assert.deepEqual(log.page(null), {
      slotId: null,
      total: 0,
      limit: DEFAULT_EXTENSION_AUDIT_LIMIT,
      before: null,
      after: null,
      entries: [],
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    });
    const slots = ['monitor', 'ai', 'monitor', 'monitor', 'ai', 'monitor', 'monitor'];
    for (const [index, slotId] of slots.entries()) {
      const stored = log.append({
        action: index % 2 === 0 ? 'upgrade' : 'rollback',
        slotId,
        timestamp: (index + 1) * 10,
        ok: true,
        outcome: { step: index + 1 },
        events: [],
      });
      assert.equal(stored?.seq, index + 1);
    }
    const first = log.page('monitor', { limit: 2 });
    assert.equal(first.total, 5);
    assert.deepEqual(first.entries.map((entry) => entry.seq), [6, 7]);
    assert.equal(first.hasOlder, true);
    assert.equal(first.hasNewer, false);
    assert.equal(first.olderCursor, 6);
    assert.equal(first.newerCursor, null);
    const middle = log.page('monitor', { limit: 2, before: 6 });
    assert.deepEqual(middle.entries.map((entry) => entry.seq), [3, 4]);
    assert.equal(middle.hasOlder, true);
    assert.equal(middle.hasNewer, true);
    assert.equal(middle.olderCursor, 3);
    assert.equal(middle.newerCursor, 4);
    const oldest = log.page('monitor', { limit: 2, before: 3 });
    assert.deepEqual(oldest.entries.map((entry) => entry.seq), [1]);
    assert.equal(oldest.hasOlder, false);
    assert.equal(oldest.hasNewer, true);
    assert.equal(oldest.olderCursor, null);
    assert.equal(oldest.newerCursor, 1);
    const forward = log.page('monitor', { limit: 2, after: 1 });
    assert.deepEqual(forward.entries.map((entry) => entry.seq), [3, 4]);
    assert.equal(forward.hasOlder, true);
    assert.equal(forward.hasNewer, true);
    assert.equal(forward.olderCursor, 3);
    assert.equal(forward.newerCursor, 4);
    const all = log.page(null, { limit: 3 });
    assert.equal(all.total, 7);
    assert.deepEqual(all.entries.map((entry) => entry.seq), [5, 6, 7]);
    assert.equal(all.slotId, null);
    const unknown = log.page('aws', { limit: 3 });
    assert.deepEqual(unknown.entries, []);
    assert.equal(unknown.total, 0);
    assert.equal(unknown.hasOlder, false);
    const windowed = log.page('monitor', { limit: 10, since: 20, until: 50 });
    assert.deepEqual(windowed.entries.map((entry) => entry.seq), [3, 4]);
    assert.equal(windowed.total, 2);
    assert.equal(windowed.before, null);
    assert.equal(windowed.after, null);
    const forwardWindow = log.page(null, { limit: 1, after: 1, before: 5, since: 0, until: 50 });
    assert.deepEqual(forwardWindow.entries.map((entry) => entry.seq), [2]);
    assert.equal(forwardWindow.hasOlder, true);
    assert.equal(forwardWindow.hasNewer, true);
    assert.equal(forwardWindow.olderCursor, 2);
    assert.equal(forwardWindow.newerCursor, 2);
    assert.equal(forwardWindow.before, 5);
    assert.equal(forwardWindow.after, 1);
    for (const query of [
      { limit: 0 },
      { limit: MAX_EXTENSION_AUDIT_LIMIT + 1 },
      { limit: 1.5 },
      { before: 0 },
      { before: 1.5 },
      { after: -1 },
      { after: 0.5 },
      { before: 5, after: 5 },
      { before: 4, after: 5 },
      { since: -1 },
      { until: 1.5 },
      { since: 10, until: 5 },
    ]) {
      assert.throws(
        () => log.page('monitor', query),
        (error: unknown) => error instanceof ConfigError,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
