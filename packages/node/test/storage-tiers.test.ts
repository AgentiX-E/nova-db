import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  MAX_STORAGE_TIER_BACKEND_PRIORITIES,
  ObjectStoreRegistry,
  STORAGE_TIER_IDS,
  validateStorageTierBackendPriority,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';
import {
  DEFAULT_STORAGE_TIER_LOCATIONS,
  MAX_DERIVED_OBJECT_STORE_REQUEST_BUDGET,
  MAX_OBJECT_STORE_REQUEST_BUDGET,
  MIN_OBJECT_STORE_REQUEST_BUDGET,
  StorageTierCatalog,
  deriveObjectStoreRequestBudget,
} from '../src/http/storage-tiers.ts';

function code(expected: string): (error: unknown) => boolean {
  return (error: unknown): boolean =>
    error instanceof NovaError && error.code === expected;
}

function registration(
  overrides: Partial<ObjectStoreBackendRegistration> = {},
): ObjectStoreBackendRegistration {
  return {
    name: 'aws-s3',
    package: '@agentix-e/novadb-extension-aws',
    schemes: ['s3'],
    priority: 100,
    configEpoch: 1,
    globalEpoch: 1,
    backend: new InMemoryStorageBackend(),
    ...overrides,
  };
}

function configError(storage: unknown, path: string): void {
  assert.throws(
    () =>
      parseUserConfig({
        dataDir: tmpdir(),
        listen: { host: '127.0.0.1', port: 0 },
        storage,
      }),
    (error: unknown) => error instanceof ConfigError && error.path === path,
  );
}

test('object store request budget derivation and default tier catalog', () => {
  assert.equal(MIN_OBJECT_STORE_REQUEST_BUDGET, 1);
  assert.equal(MAX_OBJECT_STORE_REQUEST_BUDGET, 1024);
  assert.equal(MAX_DERIVED_OBJECT_STORE_REQUEST_BUDGET, 16);
  assert.equal(deriveObjectStoreRequestBudget(1), 1);
  assert.equal(deriveObjectStoreRequestBudget(2), 1);
  assert.equal(deriveObjectStoreRequestBudget(8), 4);
  assert.equal(deriveObjectStoreRequestBudget(32), 16);
  assert.equal(deriveObjectStoreRequestBudget(64), 16);
  const derived = deriveObjectStoreRequestBudget();
  assert.ok(Number.isInteger(derived));
  assert.ok(derived >= 1 && derived <= 16);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, '4' as never]) {
    assert.throws(() => deriveObjectStoreRequestBudget(bad), code('E_VALIDATION_FAILED'));
  }

  assert.deepEqual([...STORAGE_TIER_IDS], ['hot', 'warm', 'cold', 'archive']);
  assert.deepEqual(DEFAULT_STORAGE_TIER_LOCATIONS, {
    hot: 'file:///var/lib/novadb/hot',
    warm: 'file:///var/lib/novadb/warm',
    cold: 'file:///var/lib/novadb/cold',
    archive: 'file:///var/lib/novadb/archive',
  });
  assert.equal(Object.isFrozen(DEFAULT_STORAGE_TIER_LOCATIONS), true);

  const catalog = new StorageTierCatalog();
  const tiers = catalog.list();
  assert.deepEqual(
    tiers.map((entry) => entry.tier),
    ['hot', 'warm', 'cold', 'archive'],
  );
  assert.deepEqual(
    tiers.map((entry) => entry.location),
    [
      'file:///var/lib/novadb/hot',
      'file:///var/lib/novadb/warm',
      'file:///var/lib/novadb/cold',
      'file:///var/lib/novadb/archive',
    ],
  );
  assert.deepEqual(tiers[0]!.parsed, {
    scheme: 'file',
    bucket: null,
    prefix: 'var/lib/novadb/hot',
    region: null,
    query: {},
  });
  assert.deepEqual(tiers[0]!.backendPriority, []);
  assert.equal(tiers[0]!.objectStoreRequestBudget, derived);
  assert.equal(catalog.tier('archive')!.location, 'file:///var/lib/novadb/archive');
  assert.equal(catalog.tier('cold')!.tier, 'cold');
  assert.equal(Object.isFrozen(tiers), true);
  assert.equal(Object.isFrozen(tiers[0]), true);
});

test('storage tier declarations reject malformed input', () => {
  assert.throws(() => new StorageTierCatalog('x' as never), code('E_VALIDATION_FAILED'));
  assert.throws(() => new StorageTierCatalog([]), code('E_VALIDATION_FAILED'));
  const five = ['hot', 'warm', 'cold', 'archive', 'hot'].map((tier) => ({
    tier,
    location: `file:///var/lib/novadb/${tier}`,
  }));
  assert.throws(() => new StorageTierCatalog(five as never), code('E_VALIDATION_FAILED'));
  assert.throws(() => new StorageTierCatalog([null as never]), code('E_VALIDATION_FAILED'));
  assert.throws(
    () => new StorageTierCatalog([{ tier: 'hot', location: 'file:///x', extra: 1 } as never]),
    code('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => new StorageTierCatalog([{ tier: 7 as never, location: 'file:///x' }]),
    code('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => new StorageTierCatalog([{ tier: 'glacier' as never, location: 'file:///x' }]),
    code('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () => new StorageTierCatalog([{ tier: 'hot', location: 42 as never }]),
    code('E_LOCATION_MALFORMED'),
  );
  assert.throws(
    () => new StorageTierCatalog([{ tier: 'hot', location: 's3://' }]),
    code('E_BUCKET_REQUIRED'),
  );
  assert.throws(
    () => new StorageTierCatalog([{ tier: 'hot', location: 'ftp://bucket/x' }]),
    code('E_SCHEME_UNKNOWN'),
  );
  assert.throws(
    () => new StorageTierCatalog([{ tier: 'hot', location: 's3://bucket/../x' }]),
    code('E_LOCATION_MALFORMED'),
  );
  assert.throws(
    () =>
      new StorageTierCatalog([
        { tier: 'hot', location: 'file:///x' },
        { tier: 'hot', location: 'file:///y' },
      ]),
    code('E_VALIDATION_FAILED'),
  );
  for (const budget of [0, 1025, 1.5, '2' as never]) {
    assert.throws(
      () =>
        new StorageTierCatalog([
          { tier: 'hot', location: 'file:///x', objectStoreRequestBudget: budget as never },
        ]),
      code('E_VALIDATION_FAILED'),
    );
  }
  assert.throws(
    () =>
      new StorageTierCatalog([
        { tier: 'hot', location: 'file:///x', backendPriority: 'x' as never },
      ]),
    code('E_VALIDATION_FAILED'),
  );

  const catalog = new StorageTierCatalog([
    {
      tier: 'archive',
      location: 's3://bucket/snapshots?region=us-east-1',
      backendPriority: [{ package: '@acme/aws', priority: 7, configEpoch: 1, globalEpoch: 2 }],
      objectStoreRequestBudget: 8,
    },
    { tier: 'hot', location: 'memory://cache' },
  ]);
  assert.deepEqual(
    catalog.list().map((entry) => entry.tier),
    ['hot', 'archive'],
  );
  assert.equal(catalog.tier('warm'), null);
  assert.equal(catalog.tier('archive')!.objectStoreRequestBudget, 8);
  assert.deepEqual(catalog.tier('archive')!.backendPriority, [
    { package: '@acme/aws', priority: 7, configEpoch: 1, globalEpoch: 2 },
  ]);
  assert.equal(catalog.tier('hot')!.objectStoreRequestBudget, deriveObjectStoreRequestBudget());
});

test('storage tier catalog resolves declared tiers with per-tier priority overrides', () => {
  const registry = new ObjectStoreRegistry([
    registration({ name: 'aws-s3', priority: 100 }),
    registration({
      name: 'gcs-s3',
      package: '@enterprise/novadb-ext-gcs',
      priority: 50,
    }),
    registration({
      name: 'local-fs',
      package: '@agentix-e/novadb-node',
      schemes: ['file'],
      priority: 5,
      configEpoch: 0,
      globalEpoch: 0,
    }),
  ]);
  const catalog = new StorageTierCatalog([
    { tier: 'hot', location: 'file:///var/lib/novadb/hot' },
    {
      tier: 'archive',
      location: 's3://novadb-archive/snapshots?region=us-east-1',
      backendPriority: [
        {
          package: '@enterprise/novadb-ext-gcs',
          priority: 500,
          configEpoch: 3,
          globalEpoch: 9,
        },
      ],
    },
  ]);
  const tiers = catalog.resolveAll(registry);
  assert.deepEqual(tiers, [
    {
      tier: 'hot',
      location: 'file:///var/lib/novadb/hot',
      backendId: 'local-fs',
      priority: 5,
    },
    {
      tier: 'archive',
      location: 's3://novadb-archive/snapshots?region=us-east-1',
      backendId: 'gcs-s3',
      priority: 500,
    },
  ]);
  assert.equal(Object.isFrozen(tiers), true);
  assert.equal(Object.isFrozen(tiers[0]), true);
  assert.equal(registry.frozen, true);
  assert.throws(
    () => registry.register(registration({ name: 'late' })),
    code('E_REGISTRY_FROZEN'),
  );
});

test('registry resolve validates and applies per-tier backend priority overrides', () => {
  assert.throws(
    () => validateStorageTierBackendPriority('x' as never),
    code('E_VALIDATION_FAILED'),
  );
  const many = Array.from({ length: MAX_STORAGE_TIER_BACKEND_PRIORITIES + 1 }, (_, index) => ({
    package: `pkg-${index}`,
    priority: 0,
    configEpoch: 0,
    globalEpoch: 0,
  }));
  assert.throws(() => validateStorageTierBackendPriority(many), code('E_VALIDATION_FAILED'));
  assert.throws(
    () => validateStorageTierBackendPriority([null as never]),
    code('E_VALIDATION_FAILED'),
  );
  assert.throws(
    () =>
      validateStorageTierBackendPriority([
        { package: 'pkg', priority: 1, configEpoch: 1, globalEpoch: 1, extra: true } as never,
      ]),
    code('E_VALIDATION_FAILED'),
  );
  for (const packageName of ['', 'has space', 7 as never]) {
    assert.throws(
      () =>
        validateStorageTierBackendPriority([
          { package: packageName, priority: 1, configEpoch: 1, globalEpoch: 1 } as never,
        ]),
      code('E_VALIDATION_FAILED'),
    );
  }
  assert.throws(
    () =>
      validateStorageTierBackendPriority([
        { package: 'pkg', priority: 1, configEpoch: 1, globalEpoch: 1 },
        { package: 'pkg', priority: 2, configEpoch: 2, globalEpoch: 2 },
      ]),
    code('E_VALIDATION_FAILED'),
  );
  for (const field of ['priority', 'configEpoch', 'globalEpoch'] as const) {
    const entry: Record<string, unknown> = {
      package: 'pkg',
      priority: 1,
      configEpoch: 1,
      globalEpoch: 1,
    };
    entry[field] = -1;
    assert.throws(
      () => validateStorageTierBackendPriority([entry as never]),
      code('E_VALIDATION_FAILED'),
    );
  }
  const valid = validateStorageTierBackendPriority([
    { package: 'pkg', priority: 2, configEpoch: 3, globalEpoch: 4 },
  ]);
  assert.deepEqual(valid, [{ package: 'pkg', priority: 2, configEpoch: 3, globalEpoch: 4 }]);
  assert.equal(Object.isFrozen(valid), true);

  const registry = new ObjectStoreRegistry([
    registration({ name: 'aws-s3', package: 'aws', priority: 100, configEpoch: 2, globalEpoch: 2 }),
    registration({ name: 'gcs-s3', package: 'gcs', priority: 50, configEpoch: 1, globalEpoch: 1 }),
  ]);
  const priority = registry.resolve(
    { tier: 'archive', location: 's3://bucket/prefix' },
    [{ package: 'gcs', priority: 200, configEpoch: 0, globalEpoch: 0 }],
  );
  assert.equal(priority.selected, 'gcs-s3');
  assert.equal(priority.reason, 'priority');
  assert.deepEqual(
    priority.candidates.map((entry) => [
      entry.name,
      entry.priority,
      entry.configEpoch,
      entry.globalEpoch,
    ]),
    [
      ['gcs-s3', 200, 0, 0],
      ['aws-s3', 100, 2, 2],
    ],
  );

  const unlisted = registry.resolve(
    { tier: 'archive', location: 's3://bucket/prefix' },
    [{ package: 'other', priority: 900, configEpoch: 9, globalEpoch: 9 }],
  );
  assert.equal(unlisted.selected, 'aws-s3');
  assert.equal(unlisted.reason, 'priority');

  const epoch = registry.resolve(
    { tier: 'archive', location: 's3://bucket/prefix' },
    [{ package: 'gcs', priority: 100, configEpoch: 5, globalEpoch: 0 }],
  );
  assert.equal(epoch.selected, 'gcs-s3');
  assert.equal(epoch.reason, 'configEpoch');

  const global = registry.resolve(
    { tier: 'archive', location: 's3://bucket/prefix' },
    [{ package: 'gcs', priority: 100, configEpoch: 2, globalEpoch: 3 }],
  );
  assert.equal(global.selected, 'gcs-s3');
  assert.equal(global.reason, 'globalEpoch');

  assert.throws(
    () =>
      registry.resolve({ tier: 'archive', location: 's3://bucket/prefix' }, [
        { package: 'gcs', priority: 100, configEpoch: 2, globalEpoch: 2 },
      ]),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_TIE_BROKEN' &&
      JSON.stringify(error.context) ===
        JSON.stringify({
          tier: 'archive',
          scheme: 's3',
          candidates: ['aws-s3', 'gcs-s3'],
        }),
  );

  assert.throws(
    () => registry.resolve({ tier: 'archive', location: 's3://bucket/prefix' }, 'x' as never),
    code('E_VALIDATION_FAILED'),
  );
});

test('parseUserConfig validates storage.tiers and sorts them canonically', () => {
  const config = parseUserConfig({
    dataDir: tmpdir(),
    listen: { host: '127.0.0.1', port: 0 },
    storage: {
      fsync: false,
      tiers: [
        {
          tier: 'archive',
          location: 's3://novadb-archive/snapshots?region=us-east-1',
          backendPriority: [
            {
              package: '@agentix-e/novadb-extension-aws',
              priority: 100,
              configEpoch: 1,
              globalEpoch: 1,
            },
            {
              package: '@enterprise/novadb-ext-gcs',
              priority: 50,
              configEpoch: 1,
              globalEpoch: 1,
            },
          ],
          objectStoreRequestBudget: 12,
        },
        { tier: 'hot', location: 'file:///var/lib/novadb/hot' },
      ],
    },
  });
  assert.equal(config.storage.fsync, false);
  assert.deepEqual(config.storage.tiers, [
    {
      tier: 'hot',
      location: 'file:///var/lib/novadb/hot',
      backendPriority: [],
      objectStoreRequestBudget: deriveObjectStoreRequestBudget(),
    },
    {
      tier: 'archive',
      location: 's3://novadb-archive/snapshots?region=us-east-1',
      backendPriority: [
        {
          package: '@agentix-e/novadb-extension-aws',
          priority: 100,
          configEpoch: 1,
          globalEpoch: 1,
        },
        {
          package: '@enterprise/novadb-ext-gcs',
          priority: 50,
          configEpoch: 1,
          globalEpoch: 1,
        },
      ],
      objectStoreRequestBudget: 12,
    },
  ]);
  assert.equal(Object.isFrozen(config.storage.tiers), true);

  const plain = parseUserConfig({
    dataDir: tmpdir(),
    listen: { host: '127.0.0.1', port: 0 },
  });
  assert.deepEqual(plain.storage, { fsync: true });

  configError({ tiers: 'x' }, 'storage.tiers');
  configError({ tiers: [] }, 'storage.tiers');
  configError(
    {
      tiers: [
        { tier: 'hot', location: 'file:///x' },
        { tier: 'warm', location: 'file:///y' },
        { tier: 'cold', location: 'file:///z' },
        { tier: 'archive', location: 'file:///w' },
        { tier: 'hot', location: 'file:///v' },
      ],
    },
    'storage.tiers',
  );
  configError({ tiers: [null] }, 'storage.tiers[0]');
  configError(
    { tiers: [{ tier: 'hot', location: 'file:///x', extra: true }] },
    'storage.tiers[0].extra',
  );
  configError({ tiers: [{ tier: 1, location: 'file:///x' }] }, 'storage.tiers[0].tier');
  configError({ tiers: [{ tier: 'lunar', location: 'file:///x' }] }, 'storage.tiers[0].tier');
  configError(
    {
      tiers: [
        { tier: 'hot', location: 'file:///x' },
        { tier: 'hot', location: 'file:///y' },
      ],
    },
    'storage.tiers[1].tier',
  );
  configError({ tiers: [{ tier: 'hot', location: 42 }] }, 'storage.tiers[0].location');
  configError({ tiers: [{ tier: 'hot', location: 's3://' }] }, 'storage.tiers[0].location');
  configError(
    { tiers: [{ tier: 'hot', location: 'nope://bucket/x' }] },
    'storage.tiers[0].location',
  );
  configError(
    { tiers: [{ tier: 'hot', location: 's3://bucket/../x' }] },
    'storage.tiers[0].location',
  );
  configError(
    { tiers: [{ tier: 'hot', location: 'file:///x', backendPriority: 'x' }] },
    'storage.tiers[0].backendPriority',
  );
  configError(
    {
      tiers: [
        {
          tier: 'hot',
          location: 'file:///x',
          backendPriority: Array.from(
            { length: MAX_STORAGE_TIER_BACKEND_PRIORITIES + 1 },
            (_, index) => ({
              package: `pkg-${index}`,
              priority: 0,
              configEpoch: 0,
              globalEpoch: 0,
            }),
          ),
        },
      ],
    },
    'storage.tiers[0].backendPriority',
  );
  configError(
    { tiers: [{ tier: 'hot', location: 'file:///x', backendPriority: [null] }] },
    'storage.tiers[0].backendPriority[0]',
  );
  configError(
    {
      tiers: [
        {
          tier: 'hot',
          location: 'file:///x',
          backendPriority: [
            { package: 'pkg', priority: 1, configEpoch: 1, globalEpoch: 1, extra: 1 },
          ],
        },
      ],
    },
    'storage.tiers[0].backendPriority[0].extra',
  );
  configError(
    {
      tiers: [
        {
          tier: 'hot',
          location: 'file:///x',
          backendPriority: [
            { package: 'has space', priority: 1, configEpoch: 1, globalEpoch: 1 },
          ],
        },
      ],
    },
    'storage.tiers[0].backendPriority[0].package',
  );
  configError(
    {
      tiers: [
        {
          tier: 'hot',
          location: 'file:///x',
          backendPriority: [
            { package: 'pkg', priority: 1, configEpoch: 1, globalEpoch: 1 },
            { package: 'pkg', priority: 2, configEpoch: 2, globalEpoch: 2 },
          ],
        },
      ],
    },
    'storage.tiers[0].backendPriority[1].package',
  );
  configError(
    {
      tiers: [
        {
          tier: 'hot',
          location: 'file:///x',
          backendPriority: [{ package: 'pkg', priority: -1, configEpoch: 1, globalEpoch: 1 }],
        },
      ],
    },
    'storage.tiers[0].backendPriority[0].priority',
  );
  configError(
    {
      tiers: [
        {
          tier: 'hot',
          location: 'file:///x',
          backendPriority: [{ package: 'pkg', priority: 1, configEpoch: '1', globalEpoch: 1 }],
        },
      ],
    },
    'storage.tiers[0].backendPriority[0].configEpoch',
  );
  configError(
    {
      tiers: [
        {
          tier: 'hot',
          location: 'file:///x',
          backendPriority: [{ package: 'pkg', priority: 1, configEpoch: 1, globalEpoch: 1.5 }],
        },
      ],
    },
    'storage.tiers[0].backendPriority[0].globalEpoch',
  );
  for (const budget of [0, 1025, 1.5, 'x']) {
    configError(
      {
        tiers: [
          {
            tier: 'hot',
            location: 'file:///x',
            objectStoreRequestBudget: budget,
          },
        ],
      },
      'storage.tiers[0].objectStoreRequestBudget',
    );
  }
});

test('server builds storage tiers from config and fails closed without backends', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-tiers-config-'));
  try {
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: {
        fsync: false,
        tiers: [
          {
            tier: 'archive',
            location: 's3://novadb-archive/snapshots?region=us-east-1',
          },
        ],
      },
    });
    const registry = new ObjectStoreRegistry([
      registration({ name: 'aws-s3', priority: 100 }),
      registration({ name: 'gcs-s3', package: '@enterprise/novadb-ext-gcs', priority: 50 }),
    ]);
    const server = createNovaServer(config, { objectStoreRegistry: registry });
    const listening = await server.listen();
    const base = `http://${listening.host}:${listening.port}`;
    try {
      const response = await fetch(`${base}/admin/storage/tiers`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        results: {
          tiers: { tier: string; location: string; backendId: string; priority: number }[];
        };
        applied: number;
      };
      assert.equal(body.applied, 0);
      assert.deepEqual(body.results.tiers, [
        {
          tier: 'archive',
          location: 's3://novadb-archive/snapshots?region=us-east-1',
          backendId: 'aws-s3',
          priority: 100,
        },
      ]);
      assert.equal(registry.frozen, true);
      const badQuery = await fetch(`${base}/admin/storage/tiers?x=1`);
      assert.equal(badQuery.status, 400);
      const wrongMethod = await fetch(`${base}/admin/storage/tiers`, { method: 'POST' });
      assert.equal(wrongMethod.status, 405);
    } finally {
      await server.close();
    }

    const bareRoot = mkdtempSync(join(tmpdir(), 'novadb-tiers-bare-'));
    try {
      const bareRegistry = new ObjectStoreRegistry();
      const bare = createNovaServer(
        parseUserConfig({
          dataDir: bareRoot,
          listen: { host: '127.0.0.1', port: 0 },
          storage: { fsync: false },
        }),
        { objectStoreRegistry: bareRegistry },
      );
      const bareListening = await bare.listen();
      const bareBase = `http://${bareListening.host}:${bareListening.port}`;
      try {
        const missing = await fetch(`${bareBase}/admin/storage/tiers`);
        assert.equal(missing.status, 503);
        const missed = (await missing.json()) as { code: string; engineWriteDelta: number };
        assert.equal(missed.code, 'E_NO_BACKEND');
        assert.equal(missed.engineWriteDelta, 0);
        assert.equal(bareRegistry.frozen, true);
      } finally {
        await bare.close();
      }
    } finally {
      rmSync(bareRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP storage tiers route uses injected catalog and maps ties', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-tiers-http-'));
  try {
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () => createNovaServer(config, { storageTiers: {} as never }),
      (error: unknown) => error instanceof ConfigError && error.path === 'storageTiers',
    );
    const registry = new ObjectStoreRegistry([
      registration({ name: 'aws-s3', priority: 100 }),
      registration({ name: 'gcs-s3', package: '@enterprise/novadb-ext-gcs', priority: 50 }),
      registration({
        name: 'local-fs',
        package: '@agentix-e/novadb-node',
        schemes: ['file'],
        priority: 10,
      }),
      registration({ name: 'tie-a', priority: 1, schemes: ['memory'] }),
      registration({ name: 'tie-b', priority: 1, schemes: ['memory'] }),
    ]);
    const catalog = new StorageTierCatalog([
      { tier: 'hot', location: 'file:///var/lib/novadb/hot' },
      {
        tier: 'archive',
        location: 's3://novadb-archive/snapshots?region=us-east-1',
        backendPriority: [
          {
            package: '@enterprise/novadb-ext-gcs',
            priority: 400,
            configEpoch: 2,
            globalEpoch: 1,
          },
        ],
      },
    ]);
    const server = createNovaServer(config, {
      objectStoreRegistry: registry,
      storageTiers: catalog,
    });
    const listening = await server.listen();
    const base = `http://${listening.host}:${listening.port}`;
    try {
      const response = await fetch(`${base}/admin/storage/tiers`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        results: {
          tiers: { tier: string; location: string; backendId: string; priority: number }[];
        };
        applied: number;
      };
      assert.equal(body.applied, 0);
      assert.deepEqual(body.results.tiers, [
        {
          tier: 'hot',
          location: 'file:///var/lib/novadb/hot',
          backendId: 'local-fs',
          priority: 10,
        },
        {
          tier: 'archive',
          location: 's3://novadb-archive/snapshots?region=us-east-1',
          backendId: 'gcs-s3',
          priority: 400,
        },
      ]);
      assert.equal(registry.frozen, true);
      const repeat = await fetch(`${base}/admin/storage/tiers`);
      assert.equal(repeat.status, 200);
      assert.deepEqual(
        ((await repeat.json()) as { results: { tiers: unknown[] } }).results.tiers,
        body.results.tiers,
      );
    } finally {
      await server.close();
    }

    const tieRoot = mkdtempSync(join(tmpdir(), 'novadb-tiers-tie-'));
    try {
      const tieRegistry = new ObjectStoreRegistry([
        registration({ name: 'tie-a', priority: 1, schemes: ['memory'] }),
        registration({ name: 'tie-b', priority: 1, schemes: ['memory'] }),
      ]);
      const tie = createNovaServer(
        parseUserConfig({
          dataDir: tieRoot,
          listen: { host: '127.0.0.1', port: 0 },
          storage: { fsync: false },
        }),
        {
          objectStoreRegistry: tieRegistry,
          storageTiers: new StorageTierCatalog([
            { tier: 'warm', location: 'memory://cache/prefix' },
          ]),
        },
      );
      const tieListening = await tie.listen();
      const tieBase = `http://${tieListening.host}:${tieListening.port}`;
      try {
        const response = await fetch(`${tieBase}/admin/storage/tiers`);
        assert.equal(response.status, 409);
        const body = (await response.json()) as { code: string; engineWriteDelta: number };
        assert.equal(body.code, 'E_TIE_BROKEN');
        assert.equal(body.engineWriteDelta, 0);
        assert.equal(tieRegistry.frozen, true);
      } finally {
        await tie.close();
      }
    } finally {
      rmSync(tieRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
