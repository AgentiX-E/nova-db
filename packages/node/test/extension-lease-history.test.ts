import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import {
  EXTENSION_UPGRADE_LEASE_SCHEMA,
  ExtensionUpgradeLeaseStore,
  MAX_EXTENSION_LEASE_HISTORY,
  type ExtensionLeaseHistoryEntry,
} from '../src/http/upgrade-lease.ts';
import {
  ExtensionUpgradeSurface,
  type ExtensionUpgradePorts,
} from '../src/http/extension-upgrades.ts';
import { createNovaServer } from '../src/http/server.ts';

const REPLACED_AT_1000: ExtensionLeaseHistoryEntry = {
  version: '1.0.0',
  outcome: 'replaced',
  since: null,
  until: 1000,
};

test('lease checkpoint store persists history and rejects malformed history per slot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-history-store-'));
  try {
    const file = join(dir, 'leases.json');
    const store = new ExtensionUpgradeLeaseStore({ file });
    assert.equal(
      store.write({
        monitor: {
          active: '2.0.0',
          activeSince: 20,
          history: [REPLACED_AT_1000, { version: '0.9.0', outcome: 'retired', since: 10, until: 900 }],
        },
        ai: { active: '1.0.0' },
      }),
      true,
    );
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(written['schema'], EXTENSION_UPGRADE_LEASE_SCHEMA);
    assert.deepEqual(written['slots'], {
      monitor: {
        active: '2.0.0',
        activeSince: 20,
        history: [REPLACED_AT_1000, { version: '0.9.0', outcome: 'retired', since: 10, until: 900 }],
      },
      ai: { active: '1.0.0' },
    });
    assert.deepEqual(store.read(), {
      monitor: {
        active: '2.0.0',
        activeSince: 20,
        history: [REPLACED_AT_1000, { version: '0.9.0', outcome: 'retired', since: 10, until: 900 }],
      },
      ai: { active: '1.0.0' },
    });

    // Legacy schema 2 checkpoints remain readable with or without history fields.
    writeFileSync(
      file,
      JSON.stringify({
        schema: 2,
        slots: {
          monitor: {
            active: '2.0.0',
            history: [{ version: '1.0.0', outcome: 'replaced', since: 5, until: 10 }],
          },
          ai: { active: '1.0.0', retiring: '0.9.0' },
        },
      }),
    );
    assert.deepEqual(store.read(), {
      monitor: {
        active: '2.0.0',
        history: [{ version: '1.0.0', outcome: 'replaced', since: 5, until: 10 }],
      },
      ai: { active: '1.0.0', retiring: '0.9.0' },
    });

    const good = { active: '2.0.0' };
    const malformedHistories: readonly unknown[] = [
      'nope',
      [null],
      [{}],
      [{ version: 'bad!', outcome: 'replaced', since: null, until: 5 }],
      [{ version: '1.0.0', outcome: 'moved', since: null, until: 5 }],
      [{ version: '1.0.0', outcome: 'replaced', since: 'x', until: 5 }],
      [{ version: '1.0.0', outcome: 'replaced', since: -1, until: 5 }],
      [{ version: '1.0.0', outcome: 'replaced', since: 1.5, until: 5 }],
      [{ version: '1.0.0', outcome: 'replaced', since: null, until: -1 }],
      [{ version: '1.0.0', outcome: 'replaced', since: null, until: 1.5 }],
      [{ version: '1.0.0', outcome: 'replaced', since: null }],
    ];
    for (const history of malformedHistories) {
      writeFileSync(file, JSON.stringify({ schema: 3, slots: { bad: { active: '1.0.0', history }, good } }));
      assert.deepEqual(store.read(), { good }, JSON.stringify(history));
    }

    // Reading trims an oversized history to the newest bounded window.
    const oversized = Array.from({ length: MAX_EXTENSION_LEASE_HISTORY + 8 }, (_, index) => ({
      version: `1.0.${index}`,
      outcome: index % 2 === 0 ? 'replaced' : 'retired',
      since: index,
      until: 1000 + index,
    }));
    writeFileSync(file, JSON.stringify({ schema: 3, slots: { monitor: { active: '2.0.0', history: oversized } } }));
    const trimmed = store.read();
    assert.equal(trimmed['monitor']?.history?.length, MAX_EXTENSION_LEASE_HISTORY);
    assert.deepEqual(trimmed['monitor']?.history, oversized.slice(-MAX_EXTENSION_LEASE_HISTORY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface records replaced and retired history entries and restores them after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-history-surface-'));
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
    assert.equal((await surface.upgrade('monitor', { version: '1.0.0' }))?.toVersion, '1.0.0');
    assert.deepEqual(surface.lease('monitor').history, []);
    live.add('1.0.0');
    clock = 2000;
    assert.equal(
      (await surface.upgrade('monitor', { version: '2.0.0', retireTimeoutMs: 0 }))?.phase,
      'retiring',
    );
    assert.deepEqual(surface.lease('monitor').history, []);
    clock = 2500;
    live.clear();
    assert.equal((await surface.upgrade('monitor', { version: '3.0.0' }))?.toVersion, '3.0.0');
    assert.deepEqual(surface.lease('monitor').history, [
      { version: '2.0.0', outcome: 'replaced', since: 2000, until: 2500 },
      { version: '1.0.0', outcome: 'replaced', since: 2000, until: 2500 },
    ]);
    clock = 3000;
    live.add('3.0.0');
    assert.equal(
      (await surface.upgrade('monitor', { version: '4.0.0', retireTimeoutMs: 0 }))?.phase,
      'retiring',
    );
    clock = 3500;
    live.delete('3.0.0');
    assert.deepEqual(surface.retire('monitor'), { slotId: 'monitor', retired: true });
    assert.deepEqual(surface.lease('monitor').history, [
      { version: '2.0.0', outcome: 'replaced', since: 2000, until: 2500 },
      { version: '1.0.0', outcome: 'replaced', since: 2000, until: 2500 },
      { version: '3.0.0', outcome: 'retired', since: 3000, until: 3500 },
    ]);
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      slots: { monitor: { active: string; activeSince: number; history: ExtensionLeaseHistoryEntry[] } };
    };
    assert.equal(persisted.schema, 3);
    assert.equal(persisted.slots.monitor.active, '4.0.0');
    assert.equal(persisted.slots.monitor.activeSince, 3000);
    assert.deepEqual(persisted.slots.monitor.history, [
      { version: '2.0.0', outcome: 'replaced', since: 2000, until: 2500 },
      { version: '1.0.0', outcome: 'replaced', since: 2000, until: 2500 },
      { version: '3.0.0', outcome: 'retired', since: 3000, until: 3500 },
    ]);

    configured.set('monitor', '4.0.0');
    clock = 4000;
    const restored = new ExtensionUpgradeSurface(ports, {
      auditFile: null,
      leaseFile: file,
      now: () => clock,
    });
    assert.equal(restored.lease('monitor').active, '4.0.0');
    assert.equal(restored.lease('monitor').activeSince, 3000);
    assert.deepEqual(restored.lease('monitor').history, persisted.slots.monitor.history);
    clock = 5000;
    assert.equal((await restored.upgrade('monitor', { version: '5.0.0' }))?.toVersion, '5.0.0');
    assert.deepEqual(restored.lease('monitor').history, [
      { version: '2.0.0', outcome: 'replaced', since: 2000, until: 2500 },
      { version: '1.0.0', outcome: 'replaced', since: 2000, until: 2500 },
      { version: '3.0.0', outcome: 'retired', since: 3000, until: 3500 },
      { version: '4.0.0', outcome: 'replaced', since: 3000, until: 5000 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rollback keeps both leases live and a later retire records only the drained version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-history-rollback-'));
  try {
    const configured = new Map<string, string>([['monitor', '1.0.0']]);
    const live = new Set<string>();
    const ports: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => configured.get(slotId),
      load: async () => undefined,
      inUse: (_slotId, version) => live.has(version),
      sleep: async () => undefined,
    };
    let clock = 100;
    const surface = new ExtensionUpgradeSurface(ports, {
      auditFile: null,
      leaseFile: join(dir, 'leases.json'),
      now: () => clock,
    });
    assert.equal((await surface.upgrade('monitor', { version: '1.0.0' }))?.toVersion, '1.0.0');
    live.add('1.0.0');
    clock = 200;
    assert.equal(
      (await surface.upgrade('monitor', { version: '2.0.0', retireTimeoutMs: 0 }))?.phase,
      'retiring',
    );
    clock = 300;
    assert.deepEqual(await surface.rollback('monitor'), {
      slotId: 'monitor',
      rolledBack: true,
      fromVersion: '2.0.0',
      toVersion: '1.0.0',
    });
    assert.deepEqual(surface.lease('monitor').history, []);
    assert.equal(surface.lease('monitor').active, '1.0.0');
    assert.equal(surface.lease('monitor').retiring, '2.0.0');
    live.clear();
    clock = 400;
    assert.deepEqual(surface.retire('monitor'), { slotId: 'monitor', retired: true });
    assert.deepEqual(surface.lease('monitor').history, [
      { version: '2.0.0', outcome: 'retired', since: 300, until: 400 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lease history stays bounded to the newest entries across many upgrades', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-history-bound-'));
  try {
    const configured = new Map<string, string>([['monitor', '1.0.0']]);
    const ports: ExtensionUpgradePorts = {
      configuredVersion: (slotId) => configured.get(slotId),
      load: async () => undefined,
    };
    let clock = 10;
    const file = join(dir, 'leases.json');
    const surface = new ExtensionUpgradeSurface(ports, {
      auditFile: null,
      leaseFile: file,
      now: () => clock,
    });
    const versions = Array.from({ length: MAX_EXTENSION_LEASE_HISTORY + 4 }, (_, index) => `1.0.${index}`);
    assert.equal((await surface.upgrade('monitor', { version: versions[0] }))?.toVersion, versions[0]);
    for (const version of versions.slice(1)) {
      clock += 10;
      assert.equal((await surface.upgrade('monitor', { version }))?.toVersion, version);
    }
    const history = surface.lease('monitor').history;
    assert.equal(history.length, MAX_EXTENSION_LEASE_HISTORY);
    const expectedLeaving = versions.slice(0, -1).slice(-MAX_EXTENSION_LEASE_HISTORY);
    assert.deepEqual(
      history.map((entry) => entry.version),
      expectedLeaving,
    );
    assert.equal(history.every((entry) => entry.outcome === 'replaced'), true);
    assert.equal(history[0]?.since, versions.indexOf(history[0]!.version) * 10 + 10);
    const written = JSON.parse(readFileSync(file, 'utf8')) as {
      slots: { monitor: { history: ExtensionLeaseHistoryEntry[] } };
    };
    assert.equal(written.slots.monitor.history.length, MAX_EXTENSION_LEASE_HISTORY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lease control route returns persisted lease history over HTTP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extlease-history-http-'));
  const server = createNovaServer(
    parseUserConfig({
      dataDir: dir,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    {
      extensionUpgrades: {
        configuredVersion: (slotId: string) => (slotId === 'monitor' ? '1.0.0' : undefined),
        load: async () => undefined,
      },
    },
  );
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  try {
    const first = await fetch(`${base}/control/extensions/monitor/upgrade`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0.0' }),
    });
    assert.equal(first.status, 200, await first.text());
    const second = await fetch(`${base}/control/extensions/monitor/upgrade`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: '2.0.0' }),
    });
    assert.equal(second.status, 200, await second.text());
    const response = await fetch(`${base}/control/extensions/monitor/lease`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      results: { lease: { slotId: string; active: string; history: ExtensionLeaseHistoryEntry[] } };
    };
    const lease = body.results.lease;
    assert.equal(lease.slotId, 'monitor');
    assert.equal(lease.active, '2.0.0');
    assert.equal(lease.history.length, 1);
    const entry = lease.history[0]!;
    assert.equal(entry.version, '1.0.0');
    assert.equal(entry.outcome, 'replaced');
    assert.equal(typeof entry.since, 'number');
    assert.equal(typeof entry.until, 'number');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
