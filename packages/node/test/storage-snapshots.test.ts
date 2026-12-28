import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { StoredItem, TableDefinition } from '@agentix-e/novadb-specs';
import { NovaError } from '../src/errors.ts';
import {
  MAX_SNAPSHOT_CHUNKS,
  MAX_SNAPSHOT_DOCUMENT_BYTES,
  MAX_SNAPSHOT_ENTRIES,
  MAX_STORAGE_SNAPSHOTS,
  ObjectStoreRegistry,
  StorageTierCatalog,
  parseObjectStoreLocation,
  type ObjectStoreBackendRegistration,
} from '../src/index.ts';
import {
  DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS,
  SNAPSHOT_ID_PATTERN,
  SnapshotCatalog,
  assertSnapshotDocumentBytes,
  buildSnapshotDocument,
  formatSnapshotLocation,
  parseSnapshotDocument,
  parseSnapshotsCreateBody,
  planSnapshotRestore,
  resolveSnapshotTarget,
  snapshotChunkKey,
  snapshotRetentionSeconds,
  splitSnapshotChunks,
  type SnapshotDescriptor,
} from '../src/http/storage-snapshots.ts';

function code(expected: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === expected;
}

function tableDefinition(archive?: TableDefinition['archive']): TableDefinition {
  return {
    name: 'orders',
    key: { partitionKey: 'pk' },
    indexes: ['by_pk'],
    analyticsPolicy: { sql: 'SELECT 1' },
    createdAtLsn: 3,
    ...(archive === undefined ? {} : { archive }),
  };
}

function definitionWithLifecycle(
  lifecycleRule: TableDefinition['lifecycleRule'],
): TableDefinition {
  return {
    name: 'orders',
    key: { partitionKey: 'pk' },
    indexes: [],
    analyticsPolicy: {},
    createdAtLsn: 3,
    ...(lifecycleRule === undefined ? {} : { lifecycleRule }),
  };
}

function documentObject(): Record<string, unknown> {
  return {
    formatVersion: 1,
    table: {
      name: 'orders',
      key: { partitionKey: 'pk' },
      indexes: ['by_pk'],
      analyticsPolicy: { sql: 'SELECT 1' },
      createdAtLsn: 3,
    },
    lsn: 7,
    revision: 2,
    entries: [
      { key: { partitionKey: 'a' }, value: { n: 1 }, version: 1, lsn: 4 },
      { key: { partitionKey: 'b' }, value: [1, 2], version: 2, lsn: 7 },
    ],
  };
}

function sortedDocumentObject(): Record<string, unknown> {
  return {
    formatVersion: 1,
    table: {
      name: 'orders',
      key: { partitionKey: 'pk', sortKey: 'sk' },
      indexes: [],
      analyticsPolicy: {},
      createdAtLsn: 3,
    },
    lsn: 7,
    revision: 2,
    entries: [{ key: { partitionKey: 'a', sortKey: 'b' }, value: null, version: 1, lsn: 4 }],
  };
}

function descriptorFixture(
  overrides: Partial<SnapshotDescriptor> = {},
): SnapshotDescriptor {
  const snapshotId = overrides.snapshotId ?? 's1';
  const lsn = overrides.lsn ?? 5;
  const sequence = Number(snapshotId.slice(1));
  return {
    snapshotId,
    tenant: 'default',
    table: 'orders',
    lsn,
    revision: 2,
    location: 's3://bucket/prefix/s1',
    backendId: 'aws-s3',
    fencingToken: `${sequence}:${lsn}`,
    compression: 'identity',
    encryption: 'none',
    chunking: 'fixed',
    parentSnapshotId: null,
    reusedChunks: 0,
    lockedUntil: null,
    chunks: [
      {
        index: 0,
        key: 'prefix/s1/chunk-0000.json',
        bytes: 3,
        sha256: 'a'.repeat(64),
      },
    ],
    bytes: 3,
    createdAt: '2026-01-01T00:00:00.000Z',
    retentionSeconds: 3600,
    ...overrides,
  };
}

function recordOfState(state: Record<string, unknown>): Record<string, unknown> {
  return (state['snapshots'] as Record<string, unknown>[])[0]!;
}

function stateFixture(): Record<string, unknown> {
  return {
    schema: 1,
    nextSequence: 2,
    snapshots: [{ ...descriptorFixture(), deletedAt: null }],
  };
}

function withFile<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-snapshot-unit-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('snapshot create body validation covers the closed request shape', () => {
  assert.deepEqual(parseSnapshotsCreateBody({ table: 'orders', lsn: 0, chunks: 1 }), {
    table: 'orders',
    lsn: 0,
    chunks: 1,
    chunking: 'fixed',
    parentSnapshotId: undefined,
  });
  assert.deepEqual(
    parseSnapshotsCreateBody({ table: 'orders', lsn: 4, chunks: MAX_SNAPSHOT_CHUNKS }),
    {
      table: 'orders',
      lsn: 4,
      chunks: MAX_SNAPSHOT_CHUNKS,
      chunking: 'fixed',
      parentSnapshotId: undefined,
    },
  );
  assert.deepEqual(parseSnapshotsCreateBody({ table: 'orders', lsn: 4 }), {
    table: 'orders',
    lsn: 4,
    chunks: null,
    chunking: 'cdc',
    parentSnapshotId: undefined,
  });
  assert.deepEqual(
    parseSnapshotsCreateBody({
      table: 'orders',
      lsn: 4,
      chunking: 'cdc',
      parentSnapshotId: 's12',
    }),
    {
      table: 'orders',
      lsn: 4,
      chunks: null,
      chunking: 'cdc',
      parentSnapshotId: 's12',
    },
  );
  assert.deepEqual(
    parseSnapshotsCreateBody({ table: 'orders', lsn: 4, chunking: 'fixed', chunks: 2, parentSnapshotId: null }),
    { table: 'orders', lsn: 4, chunks: 2, chunking: 'fixed', parentSnapshotId: null },
  );
  const invalidBodies: unknown[] = [
    undefined,
    null,
    [],
    'orders',
    { table: 'orders', lsn: 0, chunks: 1, extra: true },
    { lsn: 0, chunks: 1 },
    { table: 7, lsn: 0, chunks: 1 },
    { table: '', lsn: 0, chunks: 1 },
    { table: 'x'.repeat(257), lsn: 0, chunks: 1 },
    { table: 'orders', chunks: 1 },
    { table: 'orders', lsn: -1, chunks: 1 },
    { table: 'orders', lsn: 1.5, chunks: 1 },
    { table: 'orders', lsn: '1', chunks: 1 },
    { table: 'orders', lsn: 0, chunks: 0 },
    { table: 'orders', lsn: 0, chunks: MAX_SNAPSHOT_CHUNKS + 1 },
    { table: 'orders', lsn: 0, chunks: 1.5 },
    { table: 'orders', lsn: 0, chunks: '1' },
    { table: 'orders', lsn: 0, chunking: 'fixed' },
    { table: 'orders', lsn: 0, chunking: 'fixed', chunks: 0 },
    { table: 'orders', lsn: 0, chunking: 'cdc', chunks: 1 },
    { table: 'orders', lsn: 0, chunking: 'unknown' },
    { table: 'orders', lsn: 0, chunking: 1 },
    { table: 'orders', lsn: 0, chunking: 'cdc', parentSnapshotId: 'bad' },
    { table: 'orders', lsn: 0, chunking: 'cdc', parentSnapshotId: 7 },
    { table: 'orders', lsn: 0, chunking: 'cdc', parentSnapshotId: '' },
  ];
  for (const body of invalidBodies) {
    assert.throws(() => parseSnapshotsCreateBody(body), code('E_VALIDATION_FAILED'));
  }
});

test('snapshot chunk splitting is balanced across the requested count', () => {
  assert.equal(assertSnapshotDocumentBytes(0), undefined);
  assert.equal(assertSnapshotDocumentBytes(MAX_SNAPSHOT_DOCUMENT_BYTES), undefined);
  for (const bad of [-1, 1.5, MAX_SNAPSHOT_DOCUMENT_BYTES + 1]) {
    assert.throws(() => assertSnapshotDocumentBytes(bad), code('E_SNAPSHOT_TOO_LARGE'));
  }

  const empty = splitSnapshotChunks(Buffer.alloc(0), 4);
  assert.equal(empty.length, 1);
  assert.equal(empty[0]!.length, 0);
  const balanced = splitSnapshotChunks(Buffer.from('abcde'), 2);
  assert.deepEqual(
    balanced.map((chunk) => chunk.toString('utf8')),
    ['abc', 'de'],
  );
  const many = splitSnapshotChunks(Buffer.from('abcde'), 8);
  assert.deepEqual(
    many.map((chunk) => chunk.toString('utf8')),
    ['a', 'b', 'c', 'd', 'e'],
  );
  const single = splitSnapshotChunks(Buffer.from('abc'), 1);
  assert.equal(single.length, 1);
  assert.equal(single[0]!.toString('utf8'), 'abc');
  for (const bad of [0, MAX_SNAPSHOT_CHUNKS + 1, 1.5, Number.NaN]) {
    assert.throws(() => splitSnapshotChunks(Buffer.from('x'), bad), code('E_VALIDATION_FAILED'));
  }
});

test('snapshot locations and chunk keys derive from the parsed tier location', () => {
  const fileLocation = parseObjectStoreLocation('file:///var/lib/novadb/archive');
  assert.equal(formatSnapshotLocation(fileLocation, 's1'), 'file:///var/lib/novadb/archive/s1');
  const bucket = parseObjectStoreLocation('s3://novadb-archive/snapshots?region=us-east-1');
  assert.equal(
    formatSnapshotLocation(bucket, 's2'),
    's3://novadb-archive/snapshots/s2?region=us-east-1',
  );
  const bare = parseObjectStoreLocation('s3://bucket');
  assert.equal(formatSnapshotLocation(bare, 's3'), 's3://bucket/s3');
  assert.throws(() => formatSnapshotLocation(bucket, 'bad-id'), code('E_VALIDATION_FAILED'));
  assert.match('s1', SNAPSHOT_ID_PATTERN);

  assert.equal(snapshotChunkKey(bucket, 's2', 3), 'snapshots/s2/chunk-0003.json');
  assert.equal(snapshotChunkKey(bare, 's3', 0), 's3/chunk-0000.json');
});

test('snapshot documents round-trip and reject malformed shapes', () => {
  const text = buildSnapshotDocument(
    tableDefinition(),
    [
      { key: { partitionKey: 'a' }, value: { n: 1 }, version: 1, lsn: 4 },
      { key: { partitionKey: 'b' }, value: [1, 2], version: 2, lsn: 7 },
    ],
    7,
    2,
  );
  const parsed = parseSnapshotDocument(text);
  assert.deepEqual(parsed, documentObject());
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.table), true);
  assert.equal(Object.isFrozen(parsed.entries), true);

  const sorted = parseSnapshotDocument(JSON.stringify(sortedDocumentObject()));
  assert.equal(sorted.table.key.sortKey, 'sk');
  assert.equal(sorted.entries[0]!.key.sortKey, 'b');

  assert.throws(
    () =>
      buildSnapshotDocument(
        tableDefinition(),
        new Array<StoredItem>(MAX_SNAPSHOT_ENTRIES + 1),
        1,
        0,
      ),
    code('E_SNAPSHOT_TOO_LARGE'),
  );

  const base = (): Record<string, unknown> => documentObject();
  const mutate: Array<[string, (doc: Record<string, unknown>) => void]> = [
    ['table array', (doc) => (doc['table'] = [])],
    ['table unknown field', (doc) => ((doc['table'] as Record<string, unknown>)['x'] = 1)],
    [
      'table name missing',
      (doc) => delete (doc['table'] as Record<string, unknown>)['name'],
    ],
    [
      'table name empty',
      (doc) => ((doc['table'] as Record<string, unknown>)['name'] = ''),
    ],
    [
      'key array',
      (doc) => ((doc['table'] as Record<string, unknown>)['key'] = []),
    ],
    [
      'key unknown field',
      (doc) =>
        ((doc['table'] as Record<string, unknown>)['key'] as Record<string, unknown>)['x'] = 1,
    ],
    [
      'partitionKey number',
      (doc) =>
        ((doc['table'] as Record<string, unknown>)['key'] as Record<string, unknown>)[
          'partitionKey'
        ] = 1,
    ],
    [
      'sortKey number',
      (doc) =>
        ((doc['table'] as Record<string, unknown>)['key'] as Record<string, unknown>)['sortKey'] =
          1,
    ],
    [
      'indexes object',
      (doc) => ((doc['table'] as Record<string, unknown>)['indexes'] = {}),
    ],
    [
      'indexes entry number',
      (doc) => ((doc['table'] as Record<string, unknown>)['indexes'] = [1]),
    ],
    [
      'analyticsPolicy array',
      (doc) => ((doc['table'] as Record<string, unknown>)['analyticsPolicy'] = []),
    ],
    [
      'createdAtLsn negative',
      (doc) => ((doc['table'] as Record<string, unknown>)['createdAtLsn'] = -1),
    ],
    ['formatVersion', (doc) => (doc['formatVersion'] = 2)],
    ['lsn negative', (doc) => (doc['lsn'] = -1)],
    ['revision fraction', (doc) => (doc['revision'] = 1.5)],
    ['entries object', (doc) => (doc['entries'] = {})],
    ['entry number', (doc) => (doc['entries'] = [1])],
    [
      'entry unknown field',
      (doc) =>
        ((doc['entries'] as Record<string, unknown>[])[0]!)['extra'] = 1,
    ],
    [
      'entry value missing',
      (doc) =>
        delete ((doc['entries'] as Record<string, unknown>[])[0]!)['value'],
    ],
    [
      'entry key array',
      (doc) =>
        ((doc['entries'] as Record<string, unknown>[])[0]!)['key'] = [],
    ],
    [
      'entry key unknown field',
      (doc) =>
        (((doc['entries'] as Record<string, unknown>[])[0]!)['key'] as Record<string, unknown>)[
          'x'
        ] = 1,
    ],
    [
      'entry partitionKey empty',
      (doc) =>
        (((doc['entries'] as Record<string, unknown>[])[0]!)['key'] as Record<string, unknown>)[
          'partitionKey'
        ] = '',
    ],
    [
      'entry sortKey unexpected',
      (doc) =>
        (((doc['entries'] as Record<string, unknown>[])[0]!)['key'] as Record<string, unknown>)[
          'sortKey'
        ] = 'x',
    ],
    [
      'entry version negative',
      (doc) => ((doc['entries'] as Record<string, unknown>[])[0]!)['version'] = -1,
    ],
    [
      'entry lsn string',
      (doc) => ((doc['entries'] as Record<string, unknown>[])[0]!)['lsn'] = '1',
    ],
    [
      'duplicate keys',
      (doc) => {
        const entries = doc['entries'] as Record<string, unknown>[];
        entries.push({
          key: { partitionKey: 'a' },
          value: 2,
          version: 3,
          lsn: 8,
        });
      },
    ],
    [
      'too many entries',
      (doc) => (doc['entries'] = new Array(MAX_SNAPSHOT_ENTRIES + 1).fill({})),
    ],
  ];
  for (const [label, change] of mutate) {
    const doc = base();
    change(doc);
    assert.throws(
      () => parseSnapshotDocument(JSON.stringify(doc)),
      code('E_SNAPSHOT_CORRUPT'),
      label,
    );
  }
  for (const raw of ['not json', 'null', '[]', '{"formatVersion":1,"extra":1}']) {
    assert.throws(() => parseSnapshotDocument(raw), code('E_SNAPSHOT_CORRUPT'));
  }

  const missingSortKey = sortedDocumentObject();
  delete ((missingSortKey['entries'] as Record<string, unknown>[])[0]!['key'] as Record<
    string,
    unknown
  >)['sortKey'];
  assert.throws(
    () => parseSnapshotDocument(JSON.stringify(missingSortKey)),
    code('E_SNAPSHOT_CORRUPT'),
  );
});

test('snapshot restore planning writes only differences and deletes removed rows', () => {
  const entries: StoredItem[] = [
    { key: { partitionKey: 'a' }, value: { n: 1 }, version: 1, lsn: 2 },
    { key: { partitionKey: 'b' }, value: { n: 2 }, version: 1, lsn: 3 },
    { key: { partitionKey: 'c' }, value: { n: 3 }, version: 1, lsn: 4 },
  ];
  const current: StoredItem[] = [
    { key: { partitionKey: 'a' }, value: { n: 1 }, version: 1, lsn: 2 },
    { key: { partitionKey: 'b' }, value: { n: 9 }, version: 2, lsn: 5 },
    { key: { partitionKey: 'd' }, value: { n: 4 }, version: 2, lsn: 6 },
  ];
  const mutations = planSnapshotRestore(entries, current);
  assert.deepEqual(mutations, [
    { op: 'PUT', key: { partitionKey: 'b' }, value: { n: 2 } },
    { op: 'PUT', key: { partitionKey: 'c' }, value: { n: 3 } },
    { op: 'DELETE', key: { partitionKey: 'd' } },
  ]);
  assert.equal(Object.isFrozen(mutations), true);
  assert.deepEqual(planSnapshotRestore(entries, entries), []);
});

test('snapshot target resolution honors overrides, tiers and arbitration evidence', () => {
  const first = registration({ name: 'aws-s3', priority: 100 });
  const second = registration({
    name: 'gcs-s3',
    package: '@enterprise/novadb-ext-gcs',
    priority: 50,
  });

  const defaultRegistry = new ObjectStoreRegistry([
    registration({
      name: 'local-file',
      package: '@agentix-e/novadb-node',
      schemes: ['file'],
      priority: 10,
    }),
  ]);
  const defaultTarget = resolveSnapshotTarget(
    tableDefinition(),
    defaultRegistry,
    new StorageTierCatalog(),
  );
  assert.equal(defaultTarget.location, 'file:///var/lib/novadb/archive');
  assert.equal(defaultTarget.backendId, 'local-file');
  assert.equal(defaultTarget.parsed.scheme, 'file');

  const overrideTarget = resolveSnapshotTarget(
    tableDefinition({
      location: 's3://override-bucket/arch',
      backendPriority: [
        {
          package: '@enterprise/novadb-ext-gcs',
          priority: 200,
          configEpoch: 1,
          globalEpoch: 1,
        },
      ],
    }),
    new ObjectStoreRegistry([first, second]),
    new StorageTierCatalog([{ tier: 'hot', location: 'file:///var/lib/novadb/hot' }]),
  );
  assert.equal(overrideTarget.backendId, 'gcs-s3');
  assert.equal(overrideTarget.location, 's3://override-bucket/arch');

  const echoed = resolveSnapshotTarget(
    tableDefinition({ location: 's3://override-bucket/arch', backendId: 'aws-s3' }),
    new ObjectStoreRegistry([first, second]),
    new StorageTierCatalog([{ tier: 'hot', location: 'file:///var/lib/novadb/hot' }]),
  );
  assert.equal(echoed.backendId, 'aws-s3');

  const mismatchRegistry = new ObjectStoreRegistry([first, second]);
  assert.throws(
    () =>
      resolveSnapshotTarget(
        tableDefinition({ location: 's3://override-bucket/arch', backendId: 'gcs-s3' }),
        mismatchRegistry,
        new StorageTierCatalog([{ tier: 'hot', location: 'file:///var/lib/novadb/hot' }]),
      ),
    code('E_STORAGE_EPOCH_FENCED'),
  );

  const missingTierRegistry = new ObjectStoreRegistry([first, second]);
  assert.throws(
    () =>
      resolveSnapshotTarget(
        tableDefinition(),
        missingTierRegistry,
        new StorageTierCatalog([{ tier: 'hot', location: 's3://bucket/hot' }]),
      ),
    code('E_NO_BACKEND'),
  );
});

test('snapshot retention reads archiveRetentionSeconds or falls back to seven days', () => {
  assert.equal(
    snapshotRetentionSeconds(definitionWithLifecycle(undefined)),
    DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS,
  );
  assert.equal(
    snapshotRetentionSeconds(definitionWithLifecycle({ hotOnly: true })),
    DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS,
  );
  assert.equal(
    snapshotRetentionSeconds(
      definitionWithLifecycle({ archiveRetentionSeconds: '60' as unknown as number }),
    ),
    DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS,
  );
  assert.equal(
    snapshotRetentionSeconds(definitionWithLifecycle({ archiveRetentionSeconds: 1.5 })),
    DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS,
  );
  assert.equal(
    snapshotRetentionSeconds(definitionWithLifecycle({ archiveRetentionSeconds: -1 })),
    DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS,
  );
  assert.equal(
    snapshotRetentionSeconds(definitionWithLifecycle({ archiveRetentionSeconds: 0 })),
    0,
  );
  assert.equal(
    snapshotRetentionSeconds(definitionWithLifecycle({ archiveRetentionSeconds: 3600 })),
    3600,
  );
});

test('snapshot catalog keeps descriptors, tombstones and expiry in memory', () => {
  let tick = 0;
  const catalog = new SnapshotCatalog({
    now: () => `2026-01-01T00:00:0${tick}.000Z`,
  });
  assert.deepEqual(catalog.nextSnapshotId(), { snapshotId: 's1', sequence: 1 });
  assert.deepEqual(catalog.nextSnapshotId(), { snapshotId: 's2', sequence: 2 });
  assert.equal(catalog.timestamp(), '2026-01-01T00:00:00.000Z');

  const first = catalog.add(descriptorFixture());
  assert.equal(first.snapshotId, 's1');
  assert.throws(() => catalog.add(descriptorFixture()), code('E_VALIDATION_FAILED'));
  assert.equal(catalog.active('default', 's1')?.snapshotId, 's1');
  assert.equal(catalog.active('default', 's2'), null);
  assert.equal(catalog.active('default', 'bad-id'), null);
  assert.equal(catalog.active('other', 's1'), null);

  const other = catalog.add(descriptorFixture({ snapshotId: 's2', tenant: 'other' }));
  assert.equal(other.tenant, 'other');
  const longer = catalog.add(
    descriptorFixture({ snapshotId: 's3', retentionSeconds: 3600 }),
  );
  assert.equal(longer.retentionSeconds, 3600);
  const zero = catalog.add(descriptorFixture({ snapshotId: 's4', retentionSeconds: 0 }));
  assert.equal(zero.snapshotId, 's4');

  assert.equal(catalog.tombstone('default', 's1')?.snapshotId, 's1');
  assert.equal(catalog.tombstone('default', 's1'), null);
  assert.equal(catalog.tombstone('default', 's3')?.snapshotId, 's3');
  assert.equal(catalog.tombstone('default', 's4')?.snapshotId, 's4');
  assert.equal(catalog.tombstone('other', 's2')?.snapshotId, 's2');
  assert.equal(catalog.active('default', 's1'), null);

  const at = Date.parse('2026-01-01T00:00:00.000Z');
  assert.deepEqual(
    catalog.expired(at, 'default').map((entry) => entry.snapshotId),
    ['s4'],
  );
  assert.deepEqual(
    catalog.expired(at, 'other').map((entry) => entry.snapshotId),
    [],
  );
  assert.deepEqual(
    catalog.expired(at + 3_600_000, 'other').map((entry) => entry.snapshotId),
    ['s2'],
  );
  assert.deepEqual(
    catalog.expired(at + 3_600_000, 'default').map((entry) => entry.snapshotId),
    ['s1', 's3', 's4'],
  );

  catalog.removeAll([]);
  catalog.removeAll(['s4', 's404']);
  assert.equal(catalog.active('default', 's4'), null);
  assert.deepEqual(
    catalog.expired(at, 'default').map((entry) => entry.snapshotId),
    [],
  );
});

test('snapshot catalog enforces the capacity bound', () => {
  const catalog = new SnapshotCatalog();
  for (let index = 1; index <= MAX_STORAGE_SNAPSHOTS; index += 1) {
    const snapshotId = `s${index}`;
    catalog.add(
      descriptorFixture({
        snapshotId,
        fencingToken: `${index}:5`,
        location: `s3://bucket/prefix/${snapshotId}`,
        chunks: [
          {
            index: 0,
            key: `prefix/${snapshotId}/chunk-0000.json`,
            bytes: 3,
            sha256: 'a'.repeat(64),
          },
        ],
      }),
    );
  }
  assert.throws(
    () => catalog.add(descriptorFixture({ snapshotId: 's257', fencingToken: '257:5' })),
    code('E_SNAPSHOT_LIMIT'),
  );
});

test('snapshot catalog persists atomically with mode 0600 and reloads', () => {
  withFile((dir) => {
    const file = join(dir, 'storage-snapshots.json');
    const catalog = new SnapshotCatalog({
      file,
      now: () => '2026-01-02T00:00:00.000Z',
    });
    assert.deepEqual(catalog.nextSnapshotId(), { snapshotId: 's1', sequence: 1 });
    catalog.add(
      descriptorFixture({
        snapshotId: 's1',
        fencingToken: '1:5',
        chunks: [
          {
            index: 0,
            key: 'prefix/s1/chunk-0000.json',
            bytes: 3,
            sha256: 'a'.repeat(64),
          },
        ],
      }),
    );
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(written['schema'], 4);
    assert.equal(written['nextSequence'], 2);

    const reloaded = new SnapshotCatalog({
      file,
      now: () => '2026-01-02T00:00:00.000Z',
    });
    assert.equal(reloaded.active('default', 's1')?.snapshotId, 's1');
    assert.deepEqual(reloaded.nextSnapshotId(), { snapshotId: 's2', sequence: 2 });
    reloaded.add(
      descriptorFixture({
        snapshotId: 's2',
        fencingToken: '2:5',
        location: 's3://bucket/prefix/s2',
        chunks: [
          {
            index: 0,
            key: 'prefix/s2/chunk-0000.json',
            bytes: 3,
            sha256: 'a'.repeat(64),
          },
        ],
      }),
    );
    const deleted = reloaded.tombstone('default', 's1');
    assert.equal(deleted?.snapshotId, 's1');

    const afterTombstone = new SnapshotCatalog({ file });
    assert.equal(afterTombstone.active('default', 's1'), null);
    assert.equal(afterTombstone.active('default', 's2')?.snapshotId, 's2');
    assert.deepEqual(
      afterTombstone
        .expired(Date.parse('2026-01-02T00:00:00.000Z') + 3_600_000, 'default')
        .map((entry) => entry.snapshotId),
      ['s1'],
    );
  });
});

test('snapshot catalog refuses corrupt state documents and reports I/O failures', () => {
  withFile((dir) => {
    const file = join(dir, 'storage-snapshots.json');
    writeFileSync(file, '{not json');
    assert.throws(() => new SnapshotCatalog({ file }), code('E_SNAPSHOT_STATE_CORRUPT'));
    writeFileSync(file, JSON.stringify(stateFixture()));
    const valid = new SnapshotCatalog({ file });
    assert.equal(valid.active('default', 's1')?.snapshotId, 's1');

    const dirAsFile = mkdtempSync(join(dir, 'directory'));
    assert.throws(() => new SnapshotCatalog({ file: dirAsFile }), code('E_SNAPSHOT_STATE_FAILED'));
  });

  const recordOf = (state: Record<string, unknown>): Record<string, unknown> => {
    const snapshots = state['snapshots'] as Record<string, unknown>[];
    return snapshots[0]!;
  };
  const chunkOf = (state: Record<string, unknown>): Record<string, unknown> =>
    (recordOf(state)['chunks'] as Record<string, unknown>[])[0]!;
  const mutate: Array<[string, (state: Record<string, unknown>) => void]> = [
    ['unknown state field', (state) => (state['extra'] = true)],
    ['schema', (state) => (state['schema'] = 5)],
    ['schema type', (state) => (state['schema'] = '2')],
    ['nextSequence', (state) => (state['nextSequence'] = 0)],
    ['snapshots array', (state) => (state['snapshots'] = {})],
    [
      'snapshots too many',
      (state) => (state['snapshots'] = new Array(MAX_STORAGE_SNAPSHOTS + 1).fill(stateFixture()['snapshots']!)),
    ],
    ['record non-object', (state) => (state['snapshots'] = [1])],
    ['record unknown field', (state) => (recordOf(state)['extra'] = 1)],
    ['snapshotId missing', (state) => delete recordOf(state)['snapshotId']],
    ['snapshotId malformed', (state) => (recordOf(state)['snapshotId'] = 'bad')],
    ['snapshotId beyond nextSequence', (state) => (recordOf(state)['snapshotId'] = 's2')],
    ['tenant', (state) => (recordOf(state)['tenant'] = '')],
    ['table', (state) => (recordOf(state)['table'] = 1)],
    ['lsn', (state) => (recordOf(state)['lsn'] = -1)],
    ['revision', (state) => (recordOf(state)['revision'] = '1')],
    ['location missing', (state) => delete recordOf(state)['location']],
    ['location malformed', (state) => (recordOf(state)['location'] = 'not-a-location')],
    ['backendId', (state) => (recordOf(state)['backendId'] = '')],
    ['fencingToken', (state) => (recordOf(state)['fencingToken'] = '2:5')],
    ['compression', (state) => (recordOf(state)['compression'] = 'br')],
    ['encryption', (state) => (recordOf(state)['encryption'] = 'chacha')],
    ['chunking', (state) => (recordOf(state)['chunking'] = 'sliced')],
    ['parentSnapshotId malformed', (state) => (recordOf(state)['parentSnapshotId'] = 's12x')],
    ['parentSnapshotId self', (state) => (recordOf(state)['parentSnapshotId'] = 's1')],
    ['parentSnapshotId non-string', (state) => (recordOf(state)['parentSnapshotId'] = 2)],
    ['reusedChunks negative', (state) => (recordOf(state)['reusedChunks'] = -1)],
    ['reusedChunks above chunks', (state) => (recordOf(state)['reusedChunks'] = 2)],
    ['reusedChunks non-integer', (state) => (recordOf(state)['reusedChunks'] = 0.5)],
    ['lockedUntil malformed', (state) => (recordOf(state)['lockedUntil'] = 'tomorrow')],
    ['lockedUntil non-string', (state) => (recordOf(state)['lockedUntil'] = 5)],
    ['chunk iv without encryption', (state) => (chunkOf(state)['iv'] = 'a'.repeat(16))],
    ['chunk tag without encryption', (state) => (chunkOf(state)['tag'] = 'a'.repeat(22) + '==')],
    ['chunks array', (state) => (recordOf(state)['chunks'] = {})],
    ['chunks empty', (state) => (recordOf(state)['chunks'] = [])],
    [
      'chunks too many',
      (state) =>
        (recordOf(state)['chunks'] = new Array(MAX_SNAPSHOT_CHUNKS + 1).fill(chunkOf(state))),
    ],
    ['chunk non-object', (state) => ((recordOf(state)['chunks'] as unknown[])[0] = 1)],
    ['chunk unknown field', (state) => (chunkOf(state)['extra'] = 1)],
    ['chunk index', (state) => (chunkOf(state)['index'] = 1)],
    ['chunk key', (state) => (chunkOf(state)['key'] = '')],
    ['chunk bytes', (state) => (chunkOf(state)['bytes'] = -1)],
    ['chunk sha256', (state) => (chunkOf(state)['sha256'] = 'xyz')],
    ['bytes', (state) => (recordOf(state)['bytes'] = -1)],
    ['bytes sum', (state) => (recordOf(state)['bytes'] = 4)],
    ['createdAt', (state) => (recordOf(state)['createdAt'] = 'yesterday')],
    ['retentionSeconds', (state) => (recordOf(state)['retentionSeconds'] = -1)],
    ['deletedAt', (state) => (recordOf(state)['deletedAt'] = 'yesterday')],
    [
      'duplicate record',
      (state) => {
        const snapshots = state['snapshots'] as unknown[];
        snapshots.push({ ...recordOf(state) });
      },
    ],
  ];
  withFile((dir) => {
    const file = join(dir, 'storage-snapshots.json');
    writeFileSync(file, JSON.stringify([stateFixture()]));
    assert.throws(() => new SnapshotCatalog({ file }), code('E_SNAPSHOT_STATE_CORRUPT'));
    for (const [label, change] of mutate) {
      const state = stateFixture();
      change(state);
      writeFileSync(file, JSON.stringify(state));
      assert.throws(
        () => new SnapshotCatalog({ file }),
        code('E_SNAPSHOT_STATE_CORRUPT'),
        label,
      );
    }
    // A state with a tombstone still validates and loads.
    const deletedState = stateFixture();
    recordOf(deletedState)['deletedAt'] = '2026-01-01T00:00:00.000Z';
    writeFileSync(file, JSON.stringify(deletedState));
    const loaded = new SnapshotCatalog({ file });
    assert.equal(loaded.active('default', 's1'), null);
    loaded.removeAll(['s1']);
    const empty = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(empty['snapshots'], []);
  });
});

test('snapshot catalog reads legacy schema 1 records and persists codec metadata', () => {
  withFile((dir) => {
    const file = join(dir, 'storage-snapshots.json');
    const legacy = stateFixture();
    delete recordOfState(legacy)['compression'];
    delete recordOfState(legacy)['encryption'];
    delete recordOfState(legacy)['chunking'];
    delete recordOfState(legacy)['parentSnapshotId'];
    delete recordOfState(legacy)['reusedChunks'];
    delete recordOfState(legacy)['lockedUntil'];
    writeFileSync(file, JSON.stringify(legacy));
    const loaded = new SnapshotCatalog({ file });
    const descriptor = loaded.active('default', 's1');
    assert.equal(descriptor?.compression, 'identity');
    assert.equal(descriptor?.encryption, 'none');
    assert.equal(descriptor?.chunking, 'fixed');
    assert.equal(descriptor?.parentSnapshotId, null);
    assert.equal(descriptor?.reusedChunks, 0);
    assert.equal(descriptor?.lockedUntil, null);
    assert.equal(descriptor?.chunks[0]?.iv, undefined);
    loaded.tombstone('default', 's1');
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(written['schema'], 4);
    const record = (written['snapshots'] as Record<string, unknown>[])[0]!;
    assert.equal(record['compression'], 'identity');
    assert.equal(record['encryption'], 'none');
    assert.equal(record['chunking'], 'fixed');
    assert.equal(record['parentSnapshotId'], null);
    assert.equal(record['reusedChunks'], 0);
    assert.equal(record['lockedUntil'], null);

    const encrypted = descriptorFixture({
      compression: 'gzip',
      encryption: 'aes-256-gcm',
      bytes: 12,
      chunks: [
        {
          index: 0,
          key: 'prefix/s1/chunk-0000.json',
          bytes: 12,
          sha256: 'b'.repeat(64),
          iv: Buffer.alloc(12, 1).toString('base64'),
          tag: Buffer.alloc(16, 2).toString('base64'),
        },
      ],
    });
    const encryptedFile = join(dir, 'encrypted.json');
    const catalog = new SnapshotCatalog({ file: encryptedFile });
    catalog.nextSnapshotId();
    catalog.add(encrypted);
    const reloaded = new SnapshotCatalog({ file: encryptedFile });
    const restored = reloaded.active('default', 's1');
    assert.equal(restored?.compression, 'gzip');
    assert.equal(restored?.encryption, 'aes-256-gcm');
    assert.equal(restored?.chunks[0]?.iv, encrypted.chunks[0]?.iv);
    assert.equal(restored?.chunks[0]?.tag, encrypted.chunks[0]?.tag);

    const encryptedState = JSON.parse(readFileSync(encryptedFile, 'utf8')) as Record<string, unknown>;
    const recordOf = (state: Record<string, unknown>): Record<string, unknown> =>
      (state['snapshots'] as Record<string, unknown>[])[0]!;
    const chunkOf = (state: Record<string, unknown>): Record<string, unknown> =>
      (recordOf(state)['chunks'] as Record<string, unknown>[])[0]!;
    const corruptions: Array<[string, (state: Record<string, unknown>) => void]> = [
      ['encrypted chunk missing iv', (state) => delete chunkOf(state)['iv']],
      ['encrypted chunk malformed iv', (state) => (chunkOf(state)['iv'] = 'short')],
      ['encrypted chunk missing tag', (state) => delete chunkOf(state)['tag']],
      ['encrypted chunk malformed tag', (state) => (chunkOf(state)['tag'] = 'short')],
    ];
    for (const [label, change] of corruptions) {
      const state = JSON.parse(JSON.stringify(encryptedState)) as Record<string, unknown>;
      change(state);
      writeFileSync(encryptedFile, JSON.stringify(state));
      assert.throws(
        () => new SnapshotCatalog({ file: encryptedFile }),
        code('E_SNAPSHOT_STATE_CORRUPT'),
        label,
      );
    }
  });
});

test('snapshot catalog rolls back memory when state persistence fails', () => {
  withFile((dir) => {
    const file = join(dir, 'storage-snapshots.json');
    const catalog = new SnapshotCatalog({
      file,
      now: () => '2026-01-01T00:00:00.000Z',
    });
    catalog.add(
      descriptorFixture({
        snapshotId: 's1',
        fencingToken: '1:5',
        chunks: [
          {
            index: 0,
            key: 'prefix/s1/chunk-0000.json',
            bytes: 3,
            sha256: 'a'.repeat(64),
          },
        ],
      }),
    );
    rmSync(dir, { recursive: true, force: true });

    assert.throws(
      () => catalog.tombstone('default', 's1'),
      code('E_SNAPSHOT_STATE_FAILED'),
    );
    assert.equal(catalog.active('default', 's1')?.snapshotId, 's1');

    const fresh = descriptorFixture({
      snapshotId: 's2',
      fencingToken: '2:5',
    });
    assert.throws(() => catalog.add(fresh), code('E_SNAPSHOT_STATE_FAILED'));
    assert.equal(catalog.active('default', 's2'), null);

    assert.throws(
      () => catalog.tombstone('default', 's1'),
      code('E_SNAPSHOT_STATE_FAILED'),
    );
  });

  withFile((dir) => {
    const file = join(dir, 'storage-snapshots.json');
    const catalog = new SnapshotCatalog({
      file,
      now: () => '2026-01-01T00:00:00.000Z',
    });
    catalog.add(descriptorFixture());
    catalog.tombstone('default', 's1');
    rmSync(dir, { recursive: true, force: true });
    assert.throws(() => catalog.removeAll(['s1']), code('E_SNAPSHOT_STATE_FAILED'));
    assert.deepEqual(
      catalog
        .expired(Date.parse('2026-01-01T00:00:00.000Z') + 3_600_000, 'default')
        .map((entry) => entry.snapshotId),
      ['s1'],
    );
  });
});

test('snapshot catalog exposes content addressing and parent chain queries', () => {
  const catalog = new SnapshotCatalog({ now: () => '2026-01-01T00:00:00.000Z' });
  const keyA = `prefix/objects/${'a'.repeat(64)}`;
  const keyB = `prefix/objects/${'b'.repeat(64)}`;
  catalog.nextSnapshotId();
  catalog.add(
    descriptorFixture({
      snapshotId: 's1',
      fencingToken: '1:5',
      chunking: 'cdc',
      parentSnapshotId: null,
      reusedChunks: 0,
      chunks: [{ index: 0, key: keyA, bytes: 3, sha256: 'a'.repeat(64) }],
    }),
  );
  catalog.nextSnapshotId();
  catalog.add(
    descriptorFixture({
      snapshotId: 's2',
      fencingToken: '2:5',
      chunking: 'cdc',
      parentSnapshotId: 's1',
      reusedChunks: 1,
      chunks: [{ index: 0, key: keyA, bytes: 3, sha256: 'a'.repeat(64) }],
    }),
  );
  catalog.nextSnapshotId();
  catalog.add(
    descriptorFixture({
      snapshotId: 's3',
      fencingToken: '3:5',
      table: 'other',
      chunking: 'cdc',
      parentSnapshotId: null,
      reusedChunks: 0,
      chunks: [{ index: 0, key: keyB, bytes: 3, sha256: 'b'.repeat(64) }],
    }),
  );

  assert.equal(catalog.hasObject('aws-s3', keyA), true);
  assert.equal(catalog.hasObject('aws-s3', keyB), true);
  assert.equal(catalog.hasObject('aws-s3', 'prefix/objects/missing'), false);
  assert.equal(catalog.hasObject('other-backend', keyA), false);

  const latest = catalog.latestActive('default', 'orders');
  assert.equal(latest?.snapshotId, 's2');
  assert.equal(latest?.parentSnapshotId, 's1');
  assert.equal(latest?.reusedChunks, 1);
  assert.equal(latest?.chunking, 'cdc');
  assert.equal(catalog.latestActive('default', 'missing'), null);
  assert.equal(catalog.latestActive('other-tenant', 'orders'), null);
  catalog.tombstone('default', 's2');
  assert.equal(catalog.latestActive('default', 'orders')?.snapshotId, 's1');
  assert.equal(catalog.hasObject('aws-s3', keyA), true);
  assert.deepEqual(
    catalog.allDescriptors().map((descriptor) => descriptor.snapshotId),
    ['s1', 's2', 's3'],
  );
});

test('snapshot catalog accepts cdc records beyond the fixed chunk limit and persists chain metadata', () => {
  withFile((dir) => {
    const file = join(dir, 'storage-snapshots.json');
    const chunks = Array.from({ length: MAX_SNAPSHOT_CHUNKS + 1 }, (_, index) => {
      const digest = index.toString(16).padStart(64, '0');
      return { index, key: `prefix/objects/${digest}`, bytes: 3, sha256: digest };
    });
    const state = stateFixture();
    const record = recordOfState(state);
    record['chunking'] = 'cdc';
    record['parentSnapshotId'] = 's9';
    record['reusedChunks'] = 2;
    record['chunks'] = chunks;
    record['bytes'] = chunks.length * 3;
    writeFileSync(file, JSON.stringify(state));
    const catalog = new SnapshotCatalog({ file });
    const descriptor = catalog.active('default', 's1');
    assert.equal(descriptor?.chunking, 'cdc');
    assert.equal(descriptor?.parentSnapshotId, 's9');
    assert.equal(descriptor?.reusedChunks, 2);
    assert.equal(descriptor?.chunks.length, MAX_SNAPSHOT_CHUNKS + 1);

    catalog.tombstone('default', 's1');
    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const persisted = recordOfState(written);
    assert.equal(persisted['chunking'], 'cdc');
    assert.equal(persisted['parentSnapshotId'], 's9');
    assert.equal(persisted['reusedChunks'], 2);
  });
});

test('snapshot catalog lists active snapshots and persists immutability locks', () => {
  withFile((dir) => {
    const file = join(dir, 'storage-snapshots.json');
    const catalog = new SnapshotCatalog({ file });
    catalog.nextSnapshotId();
    catalog.add(descriptorFixture({ snapshotId: 's1', fencingToken: '1:5' }));
    catalog.nextSnapshotId();
    catalog.add(descriptorFixture({ snapshotId: 's2', fencingToken: '2:5', tenant: 'acme' }));
    catalog.nextSnapshotId();
    catalog.add(descriptorFixture({ snapshotId: 's3', fencingToken: '3:5' }));

    assert.deepEqual(
      catalog.list('default').map((descriptor) => descriptor.snapshotId),
      ['s1', 's3'],
    );
    assert.deepEqual(catalog.list('acme').map((descriptor) => descriptor.snapshotId), ['s2']);
    assert.deepEqual(catalog.list('missing'), []);

    const locked = catalog.lock('default', 's1', '2027-01-01T00:00:00.000Z');
    assert.equal(locked?.snapshotId, 's1');
    assert.equal(locked?.lockedUntil, '2027-01-01T00:00:00.000Z');
    assert.equal(catalog.active('default', 's1')?.lockedUntil, '2027-01-01T00:00:00.000Z');
    assert.equal(catalog.lock('default', 's9', '2027-01-01T00:00:00.000Z'), null);
    assert.equal(catalog.lock('default', 's2', '2027-01-01T00:00:00.000Z'), null);
    catalog.tombstone('default', 's3');
    assert.equal(catalog.lock('default', 's3', '2027-01-01T00:00:00.000Z'), null);
    assert.deepEqual(
      catalog.list('default').map((descriptor) => descriptor.snapshotId),
      ['s1'],
    );

    const reloaded = new SnapshotCatalog({ file });
    assert.equal(reloaded.active('default', 's1')?.lockedUntil, '2027-01-01T00:00:00.000Z');
    rmSync(dir, { recursive: true, force: true });
    assert.throws(
      () => reloaded.lock('default', 's1', '2028-01-01T00:00:00.000Z'),
      code('E_SNAPSHOT_STATE_FAILED'),
    );
    assert.equal(reloaded.active('default', 's1')?.lockedUntil, '2027-01-01T00:00:00.000Z');
  });
});
