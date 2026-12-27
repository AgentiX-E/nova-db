import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  ExtensionDownloadError,
  type DownloadedExtension,
  type ExtensionDownloader,
  type ExtensionPackageRef,
} from '@agentix-e/db-node/extension';
import { extensionObservationHistogram } from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError } from '../src/errors.ts';
import {
  EXTENSION_LIFECYCLE_CHECKPOINT_FILE,
  EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA,
  ExtensionLifecycleCheckpointStore,
  MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS,
  type ExtensionLifecycleEventCheckpoint,
  type ExtensionLifecycleSlotCheckpoint,
} from '../src/http/lifecycle-checkpoint.ts';
import {
  EXTENSION_LIFECYCLE_ROOT_DIRECTORY,
  ExtensionLifecycleSurface,
  type ExtensionLifecycleOutcome,
  type ExtensionLifecycleSettings,
} from '../src/http/extension-lifecycle.ts';
import { observeExtensionLifecycle } from '../src/http/extension-observation.ts';
import {
  ExtensionReplayDownloader,
  inspectInstalledExtension,
} from '../src/http/lifecycle-replay.ts';
import { createNovaServer } from '../src/http/server.ts';

interface Registry {
  readonly url: string;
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
export function load(context, scope) { return { loaded: scope.version }; }
export function beforeStart(context, scope) {
  scope.resources.register({ name: 'serving-before-' + VERSION, kind: 'pool', release() {} });
}
export function activate(context) { return { slot: 'workbench', version: VERSION }; }
export function deactivate(context, activation) {}
export function beforeUnload(context, scope) {}
export function unload(context, scope) {}
`;
}

async function startRegistry(): Promise<Registry> {
  const packages = new Map<string, Map<string, { readonly tarball: Buffer; readonly integrity: string }>>();
  const tarballs = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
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
    publish(packageName, version, files): void {
      const manifest = JSON.stringify({ name: packageName, version, module: 'index.js', type: 'module' });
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

function completed<T>(outcome: ExtensionLifecycleOutcome<T>): T {
  assert.equal(outcome.status, 'completed');
  assert.ok(outcome.status === 'completed');
  return outcome.value;
}

function checkpointOf(file: string): {
  schema: number;
  savedAt: number;
  slots: Record<string, ExtensionLifecycleSlotCheckpoint>;
  events: ExtensionLifecycleEventCheckpoint[];
} {
  return JSON.parse(readFileSync(file, 'utf8')) as {
    schema: number;
    savedAt: number;
    slots: Record<string, ExtensionLifecycleSlotCheckpoint>;
    events: ExtensionLifecycleEventCheckpoint[];
  };
}

const SLOT: ExtensionLifecycleSlotCheckpoint = {
  slotId: 'workbench',
  state: 'active',
  version: '2.0.0',
  activeVersion: '2.0.0',
  standbyVersion: '1.9.0',
  installedVersions: ['1.9.0', '2.0.0'],
  updatedAt: 1200,
};

const EVENT: ExtensionLifecycleEventCheckpoint = {
  type: 'started',
  timestamp: 1100,
  slotId: 'workbench',
  nodeId: 'node-a',
  version: '2.0.0',
  details: { directory: '/ext/workbench/2.0.0' },
};

test('lifecycle checkpoint store round-trips slots and events and rejects malformed files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-checkpoint-store-'));
  try {
    const file = join(dir, 'lifecycle.json');
    const store = new ExtensionLifecycleCheckpointStore({ file });
    assert.equal(store.read(), null);
    assert.equal(store.write({ savedAt: 1300, slots: { workbench: SLOT }, events: [EVENT] }), true);
    const written = checkpointOf(file);
    assert.equal(written.schema, EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA);
    assert.equal(written.savedAt, 1300);
    assert.deepEqual(written.slots, { workbench: SLOT });
    assert.deepEqual(written.events, [EVENT]);
    assert.deepEqual(store.read(), {
      schema: EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA,
      savedAt: 1300,
      slots: { workbench: SLOT },
      events: [EVENT],
    });
    const minimal: ExtensionLifecycleSlotCheckpoint = {
      slotId: 'ai',
      state: 'absent',
      installedVersions: [],
      updatedAt: 5,
    };
    assert.equal(
      store.write({ savedAt: 1301, slots: { workbench: SLOT, ai: minimal }, events: [EVENT] }),
      true,
    );
    assert.deepEqual(store.read()?.slots, { workbench: SLOT, ai: minimal });

    // A missing, non-JSON, non-object or wrong-schema file restores nothing.
    rmSync(file);
    assert.equal(store.read(), null);
    const brokenFiles = [
      '{"schema":1,',
      '[]',
      '"text"',
      JSON.stringify({ schema: 2, savedAt: 1, slots: {}, events: [] }),
      JSON.stringify({ schema: 1, savedAt: -1, slots: {}, events: [] }),
      JSON.stringify({ schema: 1, savedAt: 1.5, slots: {}, events: [] }),
      JSON.stringify({ schema: 1, savedAt: 1, slots: [], events: [] }),
      JSON.stringify({ schema: 1, savedAt: 1, slots: {}, events: {} }),
    ];
    for (const body of brokenFiles) {
      writeFileSync(file, body);
      assert.equal(store.read(), null, body);
    }

    // Malformed slot entries are skipped while valid slots remain.
    const malformedSlots: readonly unknown[] = [
      'nope',
      { ...SLOT, slotId: 'monitor' },
      { ...SLOT, slotId: 'cache' },
      { ...SLOT, state: 'restoring' },
      { ...SLOT, version: 'bad!' },
      { ...SLOT, activeVersion: 'bad!' },
      { ...SLOT, standbyVersion: 'bad!' },
      { ...SLOT, installedVersions: '1.0.0' },
      { ...SLOT, installedVersions: ['1.0.0', 'bad!'] },
      { ...SLOT, updatedAt: -1 },
      { ...SLOT, updatedAt: 1.5 },
    ];
    for (const raw of malformedSlots) {
      writeFileSync(
        file,
        JSON.stringify({ schema: 1, savedAt: 1, slots: { workbench: raw, ai: { ...SLOT, slotId: 'ai', state: 'loaded', version: '1.0.0', activeVersion: undefined, standbyVersion: '1.0.0', installedVersions: ['1.0.0'] } }, events: [] }),
      );
      const read = store.read();
      assert.ok(read !== null);
      assert.deepEqual(Object.keys(read.slots), ['ai'], JSON.stringify(raw));
    }

    // Malformed event entries are dropped while valid events remain.
    const malformedEvents: readonly unknown[] = [
      'nope',
      { ...EVENT, type: 'moved' },
      { ...EVENT, timestamp: -1 },
      { ...EVENT, timestamp: 1.5 },
      { ...EVENT, slotId: 'cache' },
      { ...EVENT, nodeId: '' },
      { ...EVENT, nodeId: 7 },
      { ...EVENT, nodeId: 'n'.repeat(129) },
      { ...EVENT, version: '' },
      { ...EVENT, version: 'v'.repeat(65) },
      { ...EVENT, version: 7 },
      { ...EVENT, details: 'nope' },
      { ...EVENT, details: [] },
    ];
    for (const raw of malformedEvents) {
      writeFileSync(
        file,
        JSON.stringify({ schema: 1, savedAt: 1, slots: {}, events: [raw, { ...EVENT, type: 'installed' }] }),
      );
      const read = store.read();
      assert.ok(read !== null);
      assert.deepEqual(read.events.map((event) => event.type), ['installed'], JSON.stringify(raw));
    }

    // Reading and writing both keep only the newest bounded event window.
    const many = Array.from({ length: MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS + 8 }, (_, index) => ({
      ...EVENT,
      timestamp: index,
      version: `1.0.${index}`,
    }));
    writeFileSync(
      file,
      JSON.stringify({ schema: 1, savedAt: 1, slots: {}, events: many, ignored: true }),
    );
    const trimmed = store.read();
    assert.ok(trimmed !== null);
    assert.equal(trimmed.events.length, MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS);
    assert.deepEqual(trimmed.events, many.slice(-MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS));
    assert.equal(store.write({ savedAt: 2, slots: {}, events: many }), true);
    assert.equal(checkpointOf(file).events.length, MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS);

    assert.throws(
      () => new ExtensionLifecycleCheckpointStore({ file: '' }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionLifecycleCheckpoint.file',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface persists snapshots and events and restores them after a restart', async () => {
  const registry = await startRegistry();
  registry.publish('workbench', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-checkpoint-surface-'));
  const file = join(dir, EXTENSION_LIFECYCLE_CHECKPOINT_FILE);
  const root = join(dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY);
  const settings: ExtensionLifecycleSettings = {
    nodeId: 'node-a',
    registries: [{ url: registry.url }],
  };
  try {
    const surface = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    const installed = completed(await surface.install('workbench', { version: '1.0.0' }));
    assert.equal(installed.state, 'installed');
    const afterInstall = checkpointOf(file);
    assert.equal(afterInstall.schema, EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA);
    assert.equal(afterInstall.slots['workbench']?.state, 'installed');
    assert.equal(afterInstall.slots['workbench']?.version, '1.0.0');
    assert.deepEqual(afterInstall.slots['workbench']?.installedVersions, ['1.0.0']);
    assert.equal(typeof afterInstall.slots['workbench']?.updatedAt, 'number');
    assert.deepEqual(afterInstall.events.map((event) => event.type), ['install_started', 'installed']);
    assert.equal(afterInstall.events[0]?.nodeId, 'node-a');

    const started = completed(await surface.start('workbench', { version: '1.0.0' }));
    assert.equal(started.state, 'active');
    const afterStart = checkpointOf(file);
    assert.equal(afterStart.slots['workbench']?.state, 'active');
    assert.equal(afterStart.slots['workbench']?.activeVersion, '1.0.0');
    assert.equal(afterStart.slots['workbench']?.standbyVersion, '1.0.0');
    assert.deepEqual(afterStart.events.map((event) => event.type), [
      'install_started',
      'installed',
      'load_started',
      'loaded',
      'start_started',
      'started',
    ]);
    const liveEvents = surface.events();
    assert.equal(liveEvents.length, 6);

    // A new surface over the same files restores the last-known snapshot and trail.
    const restored = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    const status = restored.status();
    assert.equal(status.nodeId, 'node-a');
    assert.equal(status.slots.length, 1);
    const slot = status.slots[0]!;
    assert.equal(slot.slotId, 'workbench');
    assert.equal(slot.state, 'active');
    assert.equal(slot.version, '1.0.0');
    assert.equal(slot.activeVersion, '1.0.0');
    assert.equal(slot.standbyVersion, '1.0.0');
    assert.deepEqual(slot.installedVersions, ['1.0.0']);
    assert.equal(slot.busy, false);
    assert.deepEqual(slot.resources, []);
    assert.equal(slot.restored, true);
    assert.deepEqual(restored.snapshot('workbench'), slot);
    assert.equal(restored.snapshot('ai'), null);
    assert.deepEqual(
      restored.events().map((event) => event.type),
      liveEvents.map((event) => event.type),
    );
    assert.deepEqual(
      restored.events(2).map((event) => event.type),
      ['start_started', 'started'],
    );
    assert.deepEqual(restored.events(0), []);

    // The first live mutation clears the restored flag and appends without duplicates.
    const reinstalled = completed(await restored.install('workbench', { version: '1.0.0' }));
    assert.equal(reinstalled.state, 'installed');
    const liveSlot = restored.snapshot('workbench');
    assert.ok(liveSlot !== null);
    assert.equal(liveSlot.restored, false);
    assert.equal(liveSlot.state, 'installed');
    assert.deepEqual(
      restored.events().map((event) => event.type),
      ['install_started', 'installed', 'load_started', 'loaded', 'start_started', 'started', 'install_started', 'installed'],
    );
    assert.equal(restored.events().length, 8);
    restored.close();
    restored.close();
    const afterReinstall = checkpointOf(file);
    assert.equal(afterReinstall.slots['workbench']?.state, 'installed');
    assert.equal(afterReinstall.events.length, 8);
    const fromStore = new ExtensionLifecycleCheckpointStore({ file }).read();
    assert.ok(fromStore !== null);
    assert.equal(fromStore.events.length, 8);
  } finally {
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface enforces event TTL, option bounds and tolerates unreadable or unwritable checkpoints', async () => {
  const registry = await startRegistry();
  registry.publish('workbench', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-checkpoint-edges-'));
  const root = join(dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY);
  const settings: ExtensionLifecycleSettings = {
    nodeId: 'node-a',
    registries: [{ url: registry.url }],
  };
  try {
    for (const ttl of [0, -5, 1.5, Number.NaN]) {
      assert.throws(
        () => new ExtensionLifecycleSurface(settings, root, { lifecycleEventTtlMs: ttl }),
        (error: unknown) =>
          error instanceof ConfigError && error.path === 'extensionLifecycleEventTtlMs',
        String(ttl),
      );
    }
    assert.throws(
      () => new ExtensionLifecycleSurface(settings, root, { lifecycleFile: '' }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionLifecycleCheckpoint.file',
    );

    // A checkpoint path that cannot be written never fails a lifecycle action.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory');
    const unwritable = join(blocker, 'lifecycle.json');
    const failing = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: unwritable });
    const installed = completed(await failing.install('workbench', { version: '1.0.0' }));
    assert.equal(installed.state, 'installed');
    assert.equal(failing.snapshot('workbench')?.restored, false);
    assert.equal(existsSync(unwritable), false);
    failing.close();

    // A malformed checkpoint is ignored and the next mutation rewrites a valid one.
    const file = join(dir, 'lifecycle.json');
    writeFileSync(file, '{"schema":1,');
    const malformed = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    assert.deepEqual(malformed.status().slots, []);
    assert.equal(malformed.snapshot('workbench'), null);
    completed(await malformed.install('workbench', { version: '1.0.0' }));
    assert.equal(checkpointOf(file).schema, EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA);
    assert.equal(checkpointOf(file).slots['workbench']?.state, 'installed');
    malformed.close();

    // Events older than the configured TTL disappear from reads and from the file.
    const ttlFile = join(dir, 'lifecycle-ttl.json');
    const ttl = new ExtensionLifecycleSurface(settings, root, {
      lifecycleFile: ttlFile,
      lifecycleEventTtlMs: 1,
    });
    completed(await ttl.install('workbench', { version: '1.0.0' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(ttl.events(), []);
    ttl.close();
    assert.deepEqual(checkpointOf(ttlFile).events, []);
    const restoredTtl = new ExtensionLifecycleSurface(settings, root, {
      lifecycleFile: ttlFile,
      lifecycleEventTtlMs: 1,
    });
    assert.deepEqual(restoredTtl.events(), []);
    assert.equal(restoredTtl.snapshot('workbench')?.restored, true);
    assert.equal(restoredTtl.snapshot('workbench')?.state, 'installed');
    restoredTtl.close();
  } finally {
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpointed lifecycle state replays offline on a real server restart', async () => {
  const registry = await startRegistry();
  registry.publish('workbench', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-checkpoint-http-'));
  const settings: ExtensionLifecycleSettings = {
    nodeId: 'node-a',
    registries: [{ url: registry.url }],
  };
  const startServer = async (): Promise<{
    readonly base: string;
    close(): Promise<void>;
  }> => {
    const server = createNovaServer(
      parseUserConfig({
        dataDir: dir,
        listen: { host: '127.0.0.1', port: 0 },
        storage: { fsync: false },
      }),
      { extensionLifecycle: settings },
    );
    const { host, port } = await server.listen();
    return {
      base: `http://${host}:${port}`,
      async close(): Promise<void> {
        await server.close();
      },
    };
  };
  try {
    const first = await startServer();
    try {
      const installed = await fetch(`${first.base}/control/extensions/lifecycle/workbench/install`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '1.0.0' }),
      });
      assert.equal(installed.status, 200, await installed.text());
      const started = await fetch(`${first.base}/control/extensions/lifecycle/workbench/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '1.0.0' }),
      });
      assert.equal(started.status, 200, await started.text());
    } finally {
      await first.close();
    }
    assert.equal(existsSync(join(dir, EXTENSION_LIFECYCLE_CHECKPOINT_FILE)), true);
    // Restart must not need the registry: the package replays from the local root.
    await registry.close();

    const second = await startServer();
    try {
      const statusResponse = await fetch(`${second.base}/control/extensions/lifecycle`);
      assert.equal(statusResponse.status, 200);
      const status = (await statusResponse.json()) as {
        results: {
          lifecycle: {
            nodeId: string;
            slots: readonly Record<string, unknown>[];
          };
        };
      };
      assert.equal(status.results.lifecycle.nodeId, 'node-a');
      const slot = status.results.lifecycle.slots.find((entry) => entry['slotId'] === 'workbench');
      assert.ok(slot !== undefined);
      assert.equal(slot['state'], 'active');
      assert.equal(slot['restored'], false);
      assert.equal(slot['activeVersion'], '1.0.0');
      assert.deepEqual(slot['installedVersions'], ['1.0.0']);
      const resources = slot['resources'] as readonly { name: string }[];
      assert.deepEqual(
        resources.map((resource) => resource.name).sort(),
        ['serving-before-1.0.0', 'standby-before-1.0.0'],
      );

      const snapshotResponse = await fetch(
        `${second.base}/control/extensions/lifecycle/workbench/snapshot`,
      );
      assert.equal(snapshotResponse.status, 200);
      const snapshot = (await snapshotResponse.json()) as {
        results: { snapshot: Record<string, unknown> };
      };
      assert.equal(snapshot.results.snapshot['restored'], false);
      assert.equal(snapshot.results.snapshot['state'], 'active');

      const replayResponse = await fetch(`${second.base}/control/extensions/lifecycle/replay`);
      assert.equal(replayResponse.status, 200);
      const replay = (await replayResponse.json()) as {
        results: {
          replay: {
            replayed: readonly string[];
            failed: readonly string[];
            failures: readonly unknown[];
          };
        };
      };
      assert.deepEqual(replay.results.replay.replayed, ['workbench']);
      assert.deepEqual(replay.results.replay.failed, []);
      assert.deepEqual(replay.results.replay.failures, []);

      const eventsResponse = await fetch(`${second.base}/control/extensions/lifecycle/events`);
      assert.equal(eventsResponse.status, 200);
      const events = (await eventsResponse.json()) as {
        results: { events: readonly { type: string; slotId: string }[] };
      };
      const expectedTrail = [
        'install_started',
        'installed',
        'load_started',
        'loaded',
        'start_started',
        'started',
      ];
      assert.deepEqual(
        events.results.events.map((event) => event.type),
        [...expectedTrail, ...expectedTrail],
      );

      const unknown = await fetch(`${second.base}/control/extensions/lifecycle/ai/snapshot`);
      assert.equal(unknown.status, 404);
      const problem = (await unknown.json()) as Record<string, unknown>;
      assert.equal(problem['code'], 'E_NOT_FOUND');

      const stopped = await fetch(`${second.base}/control/extensions/lifecycle/workbench/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '1.0.0' }),
      });
      assert.equal(stopped.status, 200, await stopped.text());
      const after = (await (await fetch(`${second.base}/control/extensions/lifecycle`)).json()) as {
        results: { lifecycle: { slots: readonly Record<string, unknown>[] } };
      };
      const live = after.results.lifecycle.slots.find((entry) => entry['slotId'] === 'workbench');
      assert.equal(live?.['restored'], false);
      assert.equal(live?.['state'], 'loaded');
      const trail = (await (
        await fetch(`${second.base}/control/extensions/lifecycle/events`)
      ).json()) as { results: { events: readonly { type: string }[] } };
      assert.equal(trail.results.events.length, 14);
      assert.deepEqual(
        trail.results.events.slice(-2).map((event) => event.type),
        ['stop_started', 'stopped'],
      );
    } finally {
      await second.close();
    }
  } finally {
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Workbench observation and histogram surface restored lifecycle state and events', async () => {
  const registry = await startRegistry();
  registry.publish('workbench', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-checkpoint-observe-'));
  const root = join(dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY);
  const file = join(dir, EXTENSION_LIFECYCLE_CHECKPOINT_FILE);
  const settings: ExtensionLifecycleSettings = {
    nodeId: 'node-a',
    registries: [{ url: registry.url }],
  };
  try {
    const first = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    completed(await first.install('workbench', { version: '1.0.0' }));
    completed(await first.start('workbench', { version: '1.0.0' }));
    first.close();
    const restored = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    const observation = observeExtensionLifecycle({ lifecycle: restored, upgrades: null });
    assert.ok(observation !== null);
    const workbench = observation.slots.find((slot) => slot.slotId === 'workbench');
    assert.ok(workbench !== undefined);
    assert.equal(workbench.restored, true);
    assert.equal(workbench.state, 'active');
    assert.equal(workbench.activeVersion, '1.0.0');
    assert.deepEqual(workbench.resources, []);
    const absent = observation.slots.find((slot) => slot.slotId === 'ai');
    assert.equal(absent?.restored, false);
    assert.equal(absent?.state, 'absent');
    assert.equal(observation.events.length, 6);
    assert.equal(observation.events.every((event) => event.nodeId === 'node-a'), true);
    const histogram = extensionObservationHistogram(observation, { bucketMs: 60000 });
    assert.equal(histogram.available, true);
    assert.equal(histogram.total, 6);
    assert.equal(histogram.buckets.length >= 1, true);
    assert.equal(
      histogram.buckets.reduce((sum, bucket) => sum + bucket.events, 0),
      6,
    );
    restored.close();
  } finally {
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeInstalledPackage(
  root: string,
  slotId: string,
  version: string,
  options: {
    readonly name?: string;
    readonly manifest?: string;
    readonly source?: string;
    readonly files?: Readonly<Record<string, string>>;
  } = {},
): string {
  const directory = join(root, slotId, version);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'package.json'),
    options.manifest ??
      JSON.stringify({
        name: options.name ?? `@test/${slotId}`,
        version,
        type: 'module',
        module: 'index.js',
      }),
  );
  if (options.source !== undefined) writeFileSync(join(directory, 'index.js'), options.source);
  for (const [name, text] of Object.entries(options.files ?? {})) {
    writeFileSync(join(directory, name), text);
  }
  return directory;
}

test('local replay downloader validates installed packages and never touches the network', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-replay-downloader-'));
  const root = join(dir, 'extensions');
  try {
    const workbench = writeInstalledPackage(root, 'workbench', '1.0.0', {
      name: '@test/workbench',
      source: 'export const ok = true;\n',
      files: { 'alt.js': 'export const alt = true;\n' },
    });
    const info = await inspectInstalledExtension(root, {
      slotId: 'workbench',
      version: '1.0.0',
    });
    assert.deepEqual(info, {
      slotId: 'workbench',
      version: '1.0.0',
      packageName: '@test/workbench',
      directory: workbench,
      entry: join(workbench, 'index.js'),
    });
    assert.equal(
      (await inspectInstalledExtension(root, {
        slotId: 'workbench',
        version: '1.0.0',
        packageName: '@test/workbench',
        entry: 'alt.js',
      })).entry,
      join(workbench, 'alt.js'),
    );
    writeInstalledPackage(root, 'workbench', '1.0.1', {
      manifest: JSON.stringify({ name: '@test/workbench', version: '1.0.1', module: '', main: 'main.js' }),
      files: { 'main.js': 'export const main = true;\n' },
    });
    assert.equal(
      (await inspectInstalledExtension(root, { slotId: 'workbench', version: '1.0.1' })).entry,
      join(root, 'workbench', '1.0.1', 'main.js'),
    );

    const unsafe: readonly [string, string][] = [
      ['', '1.0.0'],
      ['.', '1.0.0'],
      ['..', '1.0.0'],
      ['a/b', '1.0.0'],
      ['a\\b', '1.0.0'],
      ['a\0b', '1.0.0'],
      ['workbench', ''],
      ['workbench', '.'],
      ['workbench', '..'],
      ['workbench', '1/0'],
      ['workbench', '1\\0'],
      ['workbench', '1\0'],
    ];
    for (const [slotId, version] of unsafe) {
      await assert.rejects(
        inspectInstalledExtension(root, { slotId, version }),
        (error: unknown) =>
          error instanceof ExtensionDownloadError && error.code === 'E_EXTENSION_PATH_UNSAFE',
        `${slotId}@${version}`,
      );
    }

    await assert.rejects(
      inspectInstalledExtension(root, { slotId: 'ai', version: '1.0.0' }),
      (error: unknown) =>
        error instanceof ExtensionDownloadError && error.code === 'E_EXTENSION_PACKAGE_NOT_FOUND',
    );
    mkdirSync(join(root, 'ai'), { recursive: true });
    writeFileSync(join(root, 'ai', '1.0.0'), 'not a directory');
    await assert.rejects(
      inspectInstalledExtension(root, { slotId: 'ai', version: '1.0.0' }),
      (error: unknown) =>
        error instanceof ExtensionDownloadError && error.code === 'E_EXTENSION_PACKAGE_NOT_FOUND',
    );

    const manifestFailure = async (
      version: string,
      manifestText: string | undefined,
      code: string,
    ): Promise<void> => {
      const directory = join(root, 'monitor', version);
      mkdirSync(directory, { recursive: true });
      if (manifestText !== undefined) writeFileSync(join(directory, 'package.json'), manifestText);
      await assert.rejects(
        inspectInstalledExtension(root, { slotId: 'monitor', version }),
        (error: unknown) => error instanceof ExtensionDownloadError && error.code === code,
        version,
      );
    };
    await manifestFailure('1.0.0', undefined, 'E_EXTENSION_MANIFEST_INVALID');
    await manifestFailure('1.0.1', '{"name":', 'E_EXTENSION_MANIFEST_INVALID');
    await manifestFailure('1.0.2', '[]', 'E_EXTENSION_MANIFEST_INVALID');
    await manifestFailure('1.0.3', '{"version":"1.0.3"}', 'E_EXTENSION_MANIFEST_INVALID');
    await manifestFailure(
      '1.0.4',
      JSON.stringify({ name: 'other', version: '1.0.4' }),
      'E_EXTENSION_ENTRY_MISSING',
    );
    await assert.rejects(
      inspectInstalledExtension(root, {
        slotId: 'monitor',
        version: '1.0.4',
        packageName: 'expected',
      }),
      (error: unknown) =>
        error instanceof ExtensionDownloadError && error.code === 'E_EXTENSION_PACKAGE_MISMATCH',
    );
    await manifestFailure(
      '1.0.5',
      JSON.stringify({ name: 'monitor', version: '1.0.4', module: 'index.js' }),
      'E_EXTENSION_PACKAGE_MISMATCH',
    );
    await manifestFailure(
      '1.0.6',
      JSON.stringify({ name: 'monitor', version: '1.0.6', module: 'index.js' }),
      'E_EXTENSION_ENTRY_MISSING',
    );
    await manifestFailure(
      '1.0.7',
      JSON.stringify({ name: 'monitor', version: '1.0.7', module: '../escape.js' }),
      'E_EXTENSION_ENTRY_OUTSIDE',
    );
    mkdirSync(join(root, 'monitor', '1.0.8', 'index.js'), { recursive: true });
    writeFileSync(
      join(root, 'monitor', '1.0.8', 'package.json'),
      JSON.stringify({ name: 'monitor', version: '1.0.8', module: 'index.js' }),
    );
    await assert.rejects(
      inspectInstalledExtension(root, { slotId: 'monitor', version: '1.0.8' }),
      (error: unknown) =>
        error instanceof ExtensionDownloadError && error.code === 'E_EXTENSION_ENTRY_MISSING',
    );

    let downloads = 0;
    let removed = '';
    const remote: DownloadedExtension = {
      slotId: 'workbench',
      version: '9.0.0',
      packageName: 'remote',
      directory: '/remote/workbench/9.0.0',
      entry: '/remote/workbench/9.0.0/index.js',
    };
    const base: ExtensionDownloader = {
      async download(): Promise<DownloadedExtension> {
        downloads += 1;
        return remote;
      },
      async remove(directory: string): Promise<void> {
        removed = directory;
      },
    };
    const downloader = new ExtensionReplayDownloader(base);
    assert.equal(downloader.replaying, false);
    assert.equal(
      await downloader.download(
        { slotId: 'workbench', version: '9.0.0' },
        { rootDirectory: root },
      ),
      remote,
    );
    assert.equal(downloads, 1);
    const local = await downloader.replay(async () => {
      assert.equal(downloader.replaying, true);
      const resolved = await downloader.download(
        { slotId: 'workbench', version: '1.0.0' },
        { rootDirectory: root },
      );
      await assert.rejects(
        downloader.replay(async () => undefined),
        (error: unknown) =>
          error instanceof ExtensionDownloadError && error.code === 'E_EXTENSION_PACKAGE_MISMATCH',
      );
      return resolved;
    });
    assert.equal(downloader.replaying, false);
    assert.equal(downloads, 1);
    assert.equal(local.version, '1.0.0');
    await assert.rejects(
      downloader.replay(async () => {
        throw new Error('inner failure');
      }),
      /inner failure/u,
    );
    assert.equal(downloader.replaying, false);
    await downloader.remove('/tmp/example');
    assert.equal(removed, '/tmp/example');

    const bare = new ExtensionReplayDownloader({
      async download(ref: ExtensionPackageRef): Promise<DownloadedExtension> {
        return {
          slotId: ref.slotId,
          version: ref.version,
          packageName: ref.packageName ?? ref.slotId,
          directory: '',
          entry: '',
        };
      },
    });
    const disposable = join(root, 'disposable');
    mkdirSync(disposable);
    await bare.remove(disposable);
    assert.equal(existsSync(disposable), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface replays checkpointed installed versions offline into live state', async () => {
  const registry = await startRegistry();
  registry.publish('workbench', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('workbench', '2.0.0', { 'index.js': extensionSource('2.0.0') });
  registry.publish('ai', '1.1.0', { 'index.js': extensionSource('1.1.0') });
  registry.publish('monitor', '1.2.0', { 'index.js': extensionSource('1.2.0') });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-replay-surface-'));
  const root = join(dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY);
  const file = join(dir, EXTENSION_LIFECYCLE_CHECKPOINT_FILE);
  const settings: ExtensionLifecycleSettings = {
    nodeId: 'node-a',
    registries: [{ url: registry.url }],
  };
  try {
    const first = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    completed(await first.install('workbench', { version: '1.0.0' }));
    completed(await first.start('workbench', { version: '1.0.0' }));
    completed(await first.install('workbench', { version: '2.0.0' }));
    completed(await first.stop('workbench', { version: '1.0.0' }));
    completed(await first.start('workbench', { version: '2.0.0' }));
    completed(await first.load('workbench', { version: '1.0.0' }));
    completed(await first.install('ai', { version: '1.1.0' }));
    completed(await first.load('ai', { version: '1.1.0' }));
    completed(await first.install('monitor', { version: '1.2.0' }));
    const checkpointBefore = checkpointOf(file);
    assert.equal(checkpointBefore.slots['workbench']?.state, 'active');
    assert.equal(checkpointBefore.slots['workbench']?.activeVersion, '2.0.0');
    assert.equal(checkpointBefore.slots['workbench']?.standbyVersion, '1.0.0');
    assert.equal(checkpointBefore.slots['ai']?.state, 'loaded');
    assert.equal(checkpointBefore.slots['monitor']?.state, 'installed');
    first.close();
    await registry.close();

    const second = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    assert.equal(second.lastReplay(), null);
    const report = await second.replayInstalled();
    assert.deepEqual(report, {
      replayed: ['workbench', 'ai', 'monitor'],
      failed: [],
      failures: [],
    });
    assert.equal(second.lastReplay(), report);
    assert.equal(await second.replayInstalled(), report);

    const workbench = second.snapshot('workbench');
    assert.ok(workbench !== null);
    assert.equal(workbench.restored, false);
    assert.equal(workbench.state, 'active');
    assert.equal(workbench.version, '2.0.0');
    assert.equal(workbench.activeVersion, '2.0.0');
    assert.equal(workbench.standbyVersion, '1.0.0');
    assert.deepEqual(workbench.installedVersions, ['1.0.0', '2.0.0']);
    assert.deepEqual(
      workbench.resources.map((resource) => resource.name).sort(),
      ['serving-before-2.0.0', 'standby-before-1.0.0', 'standby-before-2.0.0'],
    );
    const ai = second.snapshot('ai');
    assert.ok(ai !== null);
    assert.equal(ai.restored, false);
    assert.equal(ai.state, 'loaded');
    assert.equal(ai.version, '1.1.0');
    assert.equal(ai.standbyVersion, '1.1.0');
    assert.deepEqual(
      ai.resources.map((resource) => resource.name),
      ['standby-before-1.1.0'],
    );
    const monitor = second.snapshot('monitor');
    assert.ok(monitor !== null);
    assert.equal(monitor.restored, false);
    assert.equal(monitor.state, 'installed');
    assert.equal(monitor.version, '1.2.0');
    assert.deepEqual(monitor.resources, []);

    const eventsAfterReplay = second.events(MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS);
    const replayedEvents = eventsAfterReplay.slice(checkpointBefore.events.length);
    assert.deepEqual(
      replayedEvents.map((event) => `${event.slotId}:${event.type}`),
      [
        'workbench:install_started',
        'workbench:installed',
        'workbench:install_started',
        'workbench:installed',
        'workbench:load_started',
        'workbench:loaded',
        'workbench:start_started',
        'workbench:started',
        'workbench:load_started',
        'workbench:loaded',
        'ai:install_started',
        'ai:installed',
        'ai:load_started',
        'ai:loaded',
        'monitor:install_started',
        'monitor:installed',
      ],
    );
    second.close();
    const persisted = checkpointOf(file);
    assert.equal(persisted.slots['workbench']?.state, 'active');
    assert.equal(persisted.slots['workbench']?.activeVersion, '2.0.0');
    assert.equal(persisted.slots['workbench']?.standbyVersion, '1.0.0');
    assert.equal(persisted.slots['ai']?.state, 'loaded');
    assert.equal(persisted.slots['monitor']?.state, 'installed');
  } finally {
    await registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface replay isolates failed slots and keeps their restored snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-replay-failures-'));
  const root = join(dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY);
  const file = join(dir, EXTENSION_LIFECYCLE_CHECKPOINT_FILE);
  const settings: ExtensionLifecycleSettings = {
    nodeId: 'node-a',
    registries: [{ url: 'http://127.0.0.1:1' }],
  };
  const slot = (
    slotId: string,
    state: ExtensionLifecycleSlotCheckpoint['state'],
    installedVersions: readonly string[],
    extra: Partial<ExtensionLifecycleSlotCheckpoint> = {},
  ): ExtensionLifecycleSlotCheckpoint => ({
    slotId,
    state,
    installedVersions,
    updatedAt: 10,
    ...extra,
  });
  try {
    writeInstalledPackage(root, 'ai', '1.0.0', { source: extensionSource('1.0.0') });
    writeInstalledPackage(root, 'monitor', '1.2.0', { source: extensionSource('1.2.0') });
    writeInstalledPackage(root, 'aws', '1.3.0', {
      source:
        "export function activate() { return { slot: 'aws' }; }\nexport function load() { throw new Error('load boom'); }\n",
    });
    writeInstalledPackage(root, 'gcp', '1.4.0', {
      source: "export async function activate() { throw new Error('start boom'); }\n",
    });
    writeInstalledPackage(root, 'mqs', '1.5.0', { source: extensionSource('1.5.0') });
    writeInstalledPackage(root, 'virtualization', '1.6.0', {
      source: extensionSource('1.6.0'),
    });
    writeInstalledPackage(root, 'virtualization', '1.7.0', {
      source:
        "export function activate() { return { slot: 'virtualization' }; }\nexport function beforeLoad() { throw new Error('standby boom'); }\n",
    });
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA,
        savedAt: 11,
        slots: {
          // The package directory was removed before the restart.
          workbench: slot('workbench', 'active', ['1.0.0'], {
            version: '1.0.0',
            activeVersion: '1.0.0',
          }),
          ai: slot('ai', 'active', ['1.0.0']),
          monitor: slot('monitor', 'loaded', ['1.2.0']),
          aws: slot('aws', 'loaded', ['1.3.0'], {
            version: '1.3.0',
            standbyVersion: '1.3.0',
          }),
          gcp: slot('gcp', 'active', ['1.4.0'], {
            version: '1.4.0',
            activeVersion: '1.4.0',
          }),
          mqs: slot('mqs', 'installed', ['1.5.0'], { version: '1.5.0' }),
          virtualization: slot('virtualization', 'active', ['1.6.0', '1.7.0'], {
            version: '1.6.0',
            activeVersion: '1.6.0',
            standbyVersion: '1.7.0',
          }),
        },
        events: [],
      }),
    );

    const surface = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    const report = await surface.replayInstalled();
    assert.deepEqual(report.replayed, ['mqs']);
    assert.deepEqual(report.failed, [
      'workbench',
      'ai',
      'monitor',
      'aws',
      'gcp',
      'virtualization',
    ]);
    const bySlot = (slotId: string) => {
      const failure = report.failures.find((entry) => entry.slotId === slotId);
      assert.ok(failure !== undefined, slotId);
      return failure;
    };
    assert.equal(bySlot('workbench').action, 'install');
    assert.match(bySlot('workbench').message, /missing/u);
    assert.equal(bySlot('ai').action, 'start');
    assert.match(bySlot('ai').message, /records no active version/u);
    assert.equal(bySlot('monitor').action, 'load');
    assert.match(bySlot('monitor').message, /records no standby version/u);
    assert.equal(bySlot('aws').action, 'load');
    assert.match(bySlot('aws').message, /load boom/u);
    assert.equal(bySlot('gcp').action, 'start');
    assert.match(bySlot('gcp').message, /start boom/u);
    assert.equal(bySlot('virtualization').action, 'load');
    assert.match(bySlot('virtualization').message, /standby boom/u);
    assert.equal(report.failures.length, 6);
    assert.equal(surface.lastReplay(), report);
    assert.equal(surface.snapshot('workbench')?.restored, true);
    assert.equal(surface.snapshot('ai')?.restored, false);
    assert.equal(surface.snapshot('ai')?.state, 'installed');
    assert.equal(surface.snapshot('monitor')?.restored, false);
    assert.equal(surface.snapshot('monitor')?.state, 'installed');
    assert.equal(surface.snapshot('mqs')?.restored, false);
    assert.equal(surface.snapshot('mqs')?.state, 'installed');
    surface.close();
    const persisted = checkpointOf(file);
    assert.equal(persisted.slots['workbench']?.state, 'active');
    assert.equal(persisted.slots['ai']?.state, 'installed');
    assert.equal(persisted.slots['monitor']?.state, 'installed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface replay reports an install step blocked by a concurrent lifecycle action', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-lifecycle-replay-busy-'));
  const root = join(dir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY);
  const file = join(dir, EXTENSION_LIFECYCLE_CHECKPOINT_FILE);
  try {
    writeInstalledPackage(root, 'workbench', '1.0.0', { source: extensionSource('1.0.0') });
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA,
        savedAt: 11,
        slots: {
          workbench: {
            slotId: 'workbench',
            state: 'active',
            version: '1.0.0',
            activeVersion: '1.0.0',
            installedVersions: ['1.0.0'],
            updatedAt: 10,
          },
        },
        events: [],
      }),
    );
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    let markDownloadStarted!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      markDownloadStarted = resolve;
    });
    const settings: ExtensionLifecycleSettings = {
      nodeId: 'node-a',
      downloader: {
        async download(ref): Promise<DownloadedExtension> {
          markDownloadStarted();
          await downloadGate;
          return {
            slotId: ref.slotId,
            version: ref.version,
            packageName: 'manual',
            directory: '/manual/workbench/1.0.0',
            entry: '/manual/workbench/1.0.0/index.js',
          };
        },
      },
    };
    const surface = new ExtensionLifecycleSurface(settings, root, { lifecycleFile: file });
    const pendingInstall = surface.install('workbench', { version: '1.0.0' });
    await downloadStarted;
    const report = await surface.replayInstalled();
    assert.deepEqual(report.replayed, []);
    assert.deepEqual(report.failed, ['workbench']);
    assert.equal(report.failures.length, 1);
    assert.equal(report.failures[0]?.slotId, 'workbench');
    assert.equal(report.failures[0]?.version, '1.0.0');
    assert.equal(report.failures[0]?.action, 'install');
    assert.match(report.failures[0]?.message ?? '', /already in progress/u);
    releaseDownload();
    const completedInstall = await pendingInstall;
    assert.equal(completedInstall.status, 'completed');
    assert.equal(surface.snapshot('workbench')?.state, 'installed');
    surface.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
