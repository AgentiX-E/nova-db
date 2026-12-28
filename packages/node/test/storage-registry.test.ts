import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileSystemStorageBackend,
  InMemoryStorageBackend,
} from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  MAX_OBJECT_STORE_BACKENDS,
  MAX_OBJECT_STORE_BACKEND_SCHEMES,
  MAX_OBJECT_STORE_LOCATION_LENGTH,
  MAX_OBJECT_STORE_LOCATION_QUERY_KEYS,
  MAX_OBJECT_STORE_PREFIX_LENGTH,
  OBJECT_STORE_BUILTIN_SCHEMES,
  STORAGE_TIER_IDS,
  ObjectStoreRegistry,
  isObjectStoreScheme,
  parseObjectStoreLocation,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';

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

test('object store locations parse built-in and extension schemes into canonical values', () => {
  assert.deepEqual([...STORAGE_TIER_IDS], ['hot', 'warm', 'cold', 'archive']);
  assert.deepEqual([...OBJECT_STORE_BUILTIN_SCHEMES], ['s3', 'gs', 'azure', 'file', 'memory']);
  assert.deepEqual(
    parseObjectStoreLocation('s3://novadb-archive/snapshots?region=us-east-1'),
    {
      scheme: 's3',
      bucket: 'novadb-archive',
      prefix: 'snapshots',
      region: 'us-east-1',
      query: { region: 'us-east-1' },
    },
  );
  assert.deepEqual(parseObjectStoreLocation('S3://bucket'), {
    scheme: 's3',
    bucket: 'bucket',
    prefix: '',
    region: null,
    query: {},
  });
  assert.deepEqual(parseObjectStoreLocation('s3://bucket/'), {
    scheme: 's3',
    bucket: 'bucket',
    prefix: '',
    region: null,
    query: {},
  });
  assert.deepEqual(parseObjectStoreLocation('gs://bucket/a/b'), {
    scheme: 'gs',
    bucket: 'bucket',
    prefix: 'a/b',
    region: null,
    query: {},
  });
  assert.deepEqual(parseObjectStoreLocation('azure://container/prefix/object'), {
    scheme: 'azure',
    bucket: 'container',
    prefix: 'prefix/object',
    region: null,
    query: {},
  });
  assert.deepEqual(parseObjectStoreLocation('memory://cache/a'), {
    scheme: 'memory',
    bucket: 'cache',
    prefix: 'a',
    region: null,
    query: {},
  });
  assert.deepEqual(parseObjectStoreLocation('x-gcs://bucket/path'), {
    scheme: 'x-gcs',
    bucket: 'bucket',
    prefix: 'path',
    region: null,
    query: {},
  });
  assert.deepEqual(parseObjectStoreLocation('X-Lake://bucket/a%20b'), {
    scheme: 'x-lake',
    bucket: 'bucket',
    prefix: 'a b',
    region: null,
    query: {},
  });
  const fileLocation = parseObjectStoreLocation('file:///var/lib/novadb/hot');
  assert.deepEqual(fileLocation, {
    scheme: 'file',
    bucket: null,
    prefix: 'var/lib/novadb/hot',
    region: null,
    query: {},
  });
  assert.equal(Object.isFrozen(fileLocation), true);
  assert.equal(Object.isFrozen(fileLocation.query), true);

  const sortedQuery = parseObjectStoreLocation(
    's3://bucket/prefix?region=us-east-1&encoding=chunked&flag=yes',
  );
  assert.deepEqual(Object.keys(sortedQuery.query), ['encoding', 'flag', 'region']);
  assert.equal(sortedQuery.region, 'us-east-1');
  assert.deepEqual(parseObjectStoreLocation('s3://bucket/p?encoding=chunked'), {
    scheme: 's3',
    bucket: 'bucket',
    prefix: 'p',
    region: null,
    query: { encoding: 'chunked' },
  });

  assert.equal(isObjectStoreScheme('s3'), true);
  assert.equal(isObjectStoreScheme('file'), true);
  assert.equal(isObjectStoreScheme('x-lake'), true);
  assert.equal(isObjectStoreScheme('http'), false);
  assert.equal(isObjectStoreScheme('x-'), false);
  assert.equal(isObjectStoreScheme('X-LAKE'), false);
});

test('object store locations reject malformed input with named codes', () => {
  const malformed = code('E_LOCATION_MALFORMED');
  const unknownScheme = code('E_SCHEME_UNKNOWN');
  const bucketRequired = code('E_BUCKET_REQUIRED');
  for (const value of [null, 42, {}, '']) {
    assert.throws(() => parseObjectStoreLocation(value), malformed);
  }
  assert.throws(
    () => parseObjectStoreLocation(`s3://bucket/${'a'.repeat(MAX_OBJECT_STORE_LOCATION_LENGTH)}`),
    malformed,
  );
  assert.throws(() => parseObjectStoreLocation('s3://bucket/x\u0000y'), malformed);
  assert.throws(() => parseObjectStoreLocation('s3:/bucket/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('://bucket/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('1s3://bucket/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('x_bad://bucket/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('http://bucket/x'), unknownScheme);
  assert.throws(() => parseObjectStoreLocation('x-://bucket/x'), unknownScheme);
  assert.throws(() => parseObjectStoreLocation('s3://bucket/x#fragment'), malformed);
  assert.throws(() => parseObjectStoreLocation('s3:///path'), bucketRequired);
  assert.throws(() => parseObjectStoreLocation('s3://'), bucketRequired);
  assert.throws(() => parseObjectStoreLocation('memory:///path'), bucketRequired);
  assert.throws(() => parseObjectStoreLocation('s3://bad bucket/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('s3://-bad/x'), malformed);
  assert.throws(
    () => parseObjectStoreLocation(`s3://${'b'.repeat(256)}/x`),
    malformed,
  );
  assert.throws(() => parseObjectStoreLocation('s3://bucket?'), malformed);
  assert.throws(() => parseObjectStoreLocation('s3://bucket/p?region=a&region=b'), malformed);
  assert.throws(() => parseObjectStoreLocation('s3://bucket/p?bad%20key=1'), malformed);
  assert.throws(() => parseObjectStoreLocation('s3://bucket/p?x=a%00b'), malformed);
  const manyKeys = Array.from(
    { length: MAX_OBJECT_STORE_LOCATION_QUERY_KEYS + 1 },
    (_value, index) => `k${index}=1`,
  ).join('&');
  assert.throws(() => parseObjectStoreLocation(`s3://bucket/p?${manyKeys}`), malformed);

  assert.throws(() => parseObjectStoreLocation('file://host/path'), malformed);
  assert.throws(() => parseObjectStoreLocation('file://'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var/'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var//x'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var/./x'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var/../x'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var/%2e%2e/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var/%2F/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var/%5C/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var/%ZZ/x'), malformed);
  assert.throws(() => parseObjectStoreLocation('file:///var/x%00'), malformed);
  assert.throws(
    () => parseObjectStoreLocation(`s3://bucket/${'a'.repeat(MAX_OBJECT_STORE_PREFIX_LENGTH + 1)}`),
    malformed,
  );
  assert.throws(
    () => {
      try {
        parseObjectStoreLocation('s3:/bad', 'archive.location');
      } catch (error) {
        assert.equal(
          (error as NovaError).detail?.includes('archive.location'),
          true,
        );
        throw error;
      }
    },
    malformed,
  );
});

test('object store registry validates registrations, lists sorted descriptors and freezes', () => {
  const invalid = code('E_VALIDATION_FAILED');
  const duplicate = code('E_DUPLICATE_BACKEND');
  const frozen = code('E_REGISTRY_FROZEN');
  const unknownScheme = code('E_SCHEME_UNKNOWN');

  const empty = new ObjectStoreRegistry();
  assert.equal(empty.frozen, false);
  assert.deepEqual(empty.list(), []);
  assert.equal(empty.backend('missing'), null);
  assert.throws(() => new ObjectStoreRegistry(null as never), invalid);

  const backend = new InMemoryStorageBackend();
  const good = registration({ backend });
  const badCases: readonly unknown[] = [
    null,
    [],
    'backend',
    registration({ name: '' }),
    registration({ name: 'bad name' }),
    registration({ name: 5 as never }),
    registration({ name: 'a'.repeat(129) }),
    registration({ package: '' }),
    registration({ package: '@scope/with space' }),
    registration({ package: 5 as never }),
    registration({ schemes: null as never }),
    registration({ schemes: [] }),
    registration({ schemes: 's3' as never }),
    registration({ schemes: [5 as never] }),
    registration({ schemes: ['http'] }),
    registration({ schemes: ['s3', 'S3'] }),
    registration({ schemes: ['s3', 'file', 'gs', 'azure', 'memory', 's3'] }),
    registration({
      schemes: Array.from({ length: MAX_OBJECT_STORE_BACKEND_SCHEMES + 1 }, (_v, i) => `x-${i}`),
    }),
    registration({ priority: -1 }),
    registration({ priority: 1.5 }),
    registration({ priority: '1' as never }),
    registration({ configEpoch: 1.5 }),
    registration({ globalEpoch: -1 }),
    registration({ backend: null as never }),
    registration({ backend: { name: 'broken' } as never }),
    registration({ backend: { upload() {} } as never }),
    registration({
      backend: {
        name: 'partial',
        upload() {},
        download() {},
        list() {},
        delete() {},
        health() {},
        getUsageBytes: 'no' as never,
      } as never,
    }),
  ];
  for (const candidate of badCases) {
    assert.throws(() => new ObjectStoreRegistry([candidate as never]), (error: unknown) => {
      return (
        (error instanceof NovaError && error.code === 'E_VALIDATION_FAILED') ||
        (error instanceof NovaError && error.code === 'E_SCHEME_UNKNOWN')
      );
    });
  }
  assert.throws(() => new ObjectStoreRegistry([registration({ schemes: ['http'] })]), unknownScheme);

  const registry = new ObjectStoreRegistry([
    registration({ name: 'zeta-fs', schemes: ['file', 'memory'], backend, package: 'pkg-z' }),
    registration({ name: 'alpha-s3', package: 'pkg-a' }),
  ]);
  assert.equal(registry.frozen, false);
  const listed = registry.list();
  assert.deepEqual(
    listed.map((entry) => entry.name),
    ['alpha-s3', 'zeta-fs'],
  );
  assert.deepEqual(listed[1], {
    name: 'zeta-fs',
    package: 'pkg-z',
    schemes: ['file', 'memory'],
    priority: 100,
    configEpoch: 1,
    globalEpoch: 1,
    backendName: 'in-memory',
  });
  assert.equal(Object.isFrozen(listed), true);
  assert.equal(Object.isFrozen(listed[1]), true);
  assert.equal(Object.isFrozen(listed[1]!.schemes), true);
  assert.equal(registry.backend('zeta-fs'), backend);
  const prefixOrdered = new ObjectStoreRegistry([
    registration({ name: 'prefix', backend }),
    registration({ name: 'pre', backend }),
  ]);
  assert.deepEqual(
    prefixOrdered.list().map((entry) => entry.name),
    ['pre', 'prefix'],
  );
  assert.throws(() => registry.register(registration({ name: 'alpha-s3' })), duplicate);
  assert.equal(registry.frozen, false);
  registry.freeze();
  assert.equal(registry.frozen, true);
  registry.freeze();
  assert.throws(() => registry.register(registration({ name: 'new-backend' })), frozen);
  assert.throws(
    () => new ObjectStoreRegistry(Array.from({ length: MAX_OBJECT_STORE_BACKENDS }, () => good)),
    duplicate,
  );

  const full = new ObjectStoreRegistry();
  for (let index = 0; index < MAX_OBJECT_STORE_BACKENDS; index += 1) {
    full.register(registration({ name: `backend-${String(index).padStart(2, '0')}` }));
  }
  assert.equal(full.list().length, MAX_OBJECT_STORE_BACKENDS);
  assert.throws(() => full.register(registration({ name: 'backend-overflow' })), invalid);
});

test('object store registry resolves priorities, epochs and breaks exact ties', () => {
  const invalid = code('E_VALIDATION_FAILED');
  const malformed = code('E_LOCATION_MALFORMED');
  const unknownScheme = code('E_SCHEME_UNKNOWN');
  const noBackend = code('E_NO_BACKEND');
  const tieBroken = code('E_TIE_BROKEN');
  const frozen = code('E_REGISTRY_FROZEN');

  const byPriority = new ObjectStoreRegistry([
    registration({ name: 'alpha', priority: 10 }),
    registration({ name: 'beta', priority: 20 }),
  ]);
  const priority = byPriority.resolve({ tier: 'archive', location: 's3://bucket/prefix' });
  assert.deepEqual(
    {
      selected: priority.selected,
      reason: priority.reason,
      candidates: priority.candidates.map((entry) => entry.name),
    },
    { selected: 'beta', reason: 'priority', candidates: ['beta', 'alpha'] },
  );
  assert.equal(byPriority.frozen, true);
  assert.equal(Object.isFrozen(priority), true);
  assert.equal(Object.isFrozen(priority.candidates), true);
  assert.throws(() => byPriority.register(registration({ name: 'late' })), frozen);

  const byConfigEpoch = new ObjectStoreRegistry([
    registration({ name: 'alpha', configEpoch: 2 }),
    registration({ name: 'beta', configEpoch: 1 }),
  ]);
  assert.equal(
    byConfigEpoch.resolve({ tier: 'warm', location: 's3://bucket/prefix' }).reason,
    'configEpoch',
  );
  assert.equal(
    byConfigEpoch.resolve({ tier: 'warm', location: 's3://bucket/prefix' }).selected,
    'alpha',
  );

  const byGlobalEpoch = new ObjectStoreRegistry([
    registration({ name: 'alpha', globalEpoch: 2 }),
    registration({ name: 'beta', globalEpoch: 1 }),
  ]);
  assert.deepEqual(
    {
      selected: byGlobalEpoch.resolve({ tier: 'cold', location: 's3://bucket/prefix' }).selected,
      reason: byGlobalEpoch.resolve({ tier: 'cold', location: 's3://bucket/prefix' }).reason,
    },
    { selected: 'alpha', reason: 'globalEpoch' },
  );

  const tied = new ObjectStoreRegistry([
    registration({ name: 'alpha' }),
    registration({ name: 'beta' }),
  ]);
  assert.throws(
    () => tied.resolve({ tier: 'archive', location: 's3://bucket/prefix' }),
    (error: unknown) =>
      tieBroken(error) &&
      (error as NovaError).context?.scheme === 's3' &&
      (Array.isArray((error as NovaError).context?.candidates)
        ? ((error as NovaError).context?.candidates as string[]).length === 2
        : false),
  );

  const lowerTie = new ObjectStoreRegistry([
    registration({ name: 'gamma', priority: 30 }),
    registration({ name: 'beta', priority: 10 }),
    registration({ name: 'alpha', priority: 10 }),
  ]);
  const lower = lowerTie.resolve({ tier: 'hot', location: 's3://bucket/prefix' });
  assert.equal(lower.selected, 'gamma');
  assert.equal(lower.reason, 'priority');
  assert.deepEqual(
    lower.candidates.map((entry) => entry.name),
    ['gamma', 'alpha', 'beta'],
  );

  const frozenOnFailure = new ObjectStoreRegistry([registration({ name: 'alpha' })]);
  assert.throws(
    () => frozenOnFailure.resolve({ tier: 'bogus' as never, location: 's3://bucket/x' }),
    invalid,
  );
  assert.throws(() => frozenOnFailure.register(registration({ name: 'late' })), frozen);

  const empty = new ObjectStoreRegistry();
  assert.throws(() => empty.resolve(null as never), invalid);
  assert.throws(
    () => empty.resolve({ tier: 'hot', location: 's3://bucket/x' }),
    (error: unknown) =>
      noBackend(error) &&
      (error as NovaError).context?.tier === 'hot' &&
      (error as NovaError).context?.scheme === 's3',
  );
  const edge = new ObjectStoreRegistry([registration({ name: 'only-s3' })]);
  assert.throws(
    () => edge.resolve({ tier: 5 as never, location: 's3://bucket/x' }),
    invalid,
  );
  assert.throws(
    () => edge.resolve({ tier: 'hot', location: 5 as never }),
    malformed,
  );
  assert.throws(
    () => edge.resolve({ tier: 'hot', location: 'gs://bucket/x' }),
    noBackend,
  );
  assert.throws(
    () => edge.resolve({ tier: 'hot', location: 'http://bucket/x' }),
    unknownScheme,
  );
  assert.throws(
    () => edge.resolve({ tier: 'hot', location: 'file:///tmp/x' }),
    noBackend,
  );
  assert.throws(
    () => edge.resolve({ tier: 'hot', location: 'x-lake://bucket/x' }),
    noBackend,
  );
});

test('object store registry round-trips bytes through a registered filesystem backend', async () => {
  const work = mkdtempSync(join(tmpdir(), 'novadb-storage-registry-'));
  try {
    const bucket = join(work, 'bucket');
    mkdirSync(bucket);
    const backend = new FileSystemStorageBackend({ root: bucket });
    const registry = new ObjectStoreRegistry([
      registration({
        name: 'local-fs',
        package: '@agentix-e/novadb-node',
        schemes: ['file', 'x-local'],
        backend,
      }),
    ]);
    const file = registry.resolve({ tier: 'hot', location: 'file:///var/lib/novadb/hot' });
    assert.equal(file.selected, 'local-fs');
    assert.equal(file.reason, 'only-candidate');
    assert.equal(file.candidates.length, 1);
    const local = registry.backend(file.selected);
    assert.notEqual(local, null);
    const source = join(work, 'source.bin');
    const restored = join(work, 'restored.bin');
    writeFileSync(source, 'novadb-object-store');
    await local!.upload(source, 'snapshots/object.bin');
    const listed = await local!.list('snapshots/');
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.key, 'snapshots/object.bin');
    await local!.download('snapshots/object.bin', restored);
    assert.equal(readFileSync(restored, 'utf8'), 'novadb-object-store');
    assert.equal((await local!.health()).ok, true);
    assert.equal((await local!.getUsageBytes()) > 0, true);
    await local!.delete('snapshots/object.bin');
    assert.equal((await local!.list('snapshots/')).length, 0);

    const custom = registry.resolve({ tier: 'warm', location: 'x-local://bucket/a' });
    assert.equal(custom.selected, 'local-fs');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('HTTP storage control routes list backends, resolve locations and map errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-storage-http-'));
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
      priority: 10,
    }),
    registration({ name: 'tie-a', priority: 1, schemes: ['memory'] }),
    registration({ name: 'tie-b', priority: 1, schemes: ['memory'] }),
  ]);
  assert.throws(
    () =>
      createNovaServer(
        parseUserConfig({
          dataDir: root,
          listen: { host: '127.0.0.1', port: 0 },
          storage: { fsync: false },
        }),
        { objectStoreRegistry: {} as never },
      ),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'objectStoreRegistry',
  );
  const server = createNovaServer(
    parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    }),
    { objectStoreRegistry: registry },
  );
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  try {
    const capabilitiesResponse = await fetch(`${base}/capabilities`);
    assert.equal(capabilitiesResponse.status, 200);
    const capabilities = (await capabilitiesResponse.json()) as {
      results: { capabilities: string[] };
    };
    assert.equal(capabilities.results.capabilities.includes('storage'), true);

    const backendsResponse = await fetch(`${base}/admin/storage/backends`);
    assert.equal(backendsResponse.status, 200);
    const backends = (await backendsResponse.json()) as {
      results: { backends: { name: string; priority: number; backendName: string }[] };
      applied: number;
    };
    assert.equal(backends.applied, 0);
    assert.deepEqual(
      backends.results.backends.map((entry) => [entry.name, entry.priority]),
      [
        ['aws-s3', 100],
        ['gcs-s3', 50],
        ['local-fs', 10],
        ['tie-a', 1],
        ['tie-b', 1],
      ],
    );
    assert.equal(backends.results.backends[0]!.backendName, 'in-memory');
    assert.equal(registry.frozen, false);
    assert.equal(
      JSON.stringify(backends).includes('"upload"'),
      false,
    );

    const resolveResponse = await fetch(`${base}/admin/storage/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tier: 'archive',
        location: 's3://novadb-archive/snapshots?region=us-east-1',
      }),
    });
    assert.equal(resolveResponse.status, 200);
    const resolution = (await resolveResponse.json()) as {
      results: { selected: string; reason: string; candidates: { name: string }[] };
      applied: number;
    };
    assert.equal(resolution.results.selected, 'aws-s3');
    assert.equal(resolution.results.reason, 'priority');
    assert.deepEqual(
      resolution.results.candidates.map((entry) => entry.name),
      ['aws-s3', 'gcs-s3'],
    );
    assert.equal(registry.frozen, true);

    const custom = await fetch(`${base}/admin/storage/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'hot', location: 'file:///var/lib/novadb/hot' }),
    });
    assert.equal(custom.status, 200);
    assert.equal(
      ((await custom.json()) as { results: { selected: string; reason: string } }).results.selected,
      'local-fs',
    );

    const tie = await fetch(`${base}/admin/storage/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'warm', location: 'memory://cache/prefix' }),
    });
    assert.equal(tie.status, 409);
    const tieBody = (await tie.json()) as { code: string; engineWriteDelta: number };
    assert.equal(tieBody.code, 'E_TIE_BROKEN');
    assert.equal(tieBody.engineWriteDelta, 0);

    const noBackend = await fetch(`${base}/admin/storage/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'cold', location: 'gs://bucket/prefix' }),
    });
    assert.equal(noBackend.status, 503);
    assert.equal(((await noBackend.json()) as { code: string }).code, 'E_NO_BACKEND');

    const malformed = await fetch(`${base}/admin/storage/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'archive', location: 's3://bucket/../prefix' }),
    });
    assert.equal(malformed.status, 400);
    assert.equal(((await malformed.json()) as { code: string }).code, 'E_LOCATION_MALFORMED');

    const unknownScheme = await fetch(`${base}/admin/storage/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'archive', location: 'http://bucket/prefix' }),
    });
    assert.equal(unknownScheme.status, 400);
    assert.equal(((await unknownScheme.json()) as { code: string }).code, 'E_SCHEME_UNKNOWN');

    const unknownField = await fetch(`${base}/admin/storage/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'hot', location: 's3://bucket/x', extra: true }),
    });
    assert.equal(unknownField.status, 400);
    assert.equal(((await unknownField.json()) as { code: string }).code, 'E_VALIDATION_FAILED');

    const missingBody = await fetch(`${base}/admin/storage/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missingBody.status, 400);
    assert.equal(((await missingBody.json()) as { code: string }).code, 'E_VALIDATION_FAILED');

    const badQuery = await fetch(`${base}/admin/storage/backends?x=1`);
    assert.equal(badQuery.status, 400);
    const methodNotAllowed = await fetch(`${base}/admin/storage/resolve`);
    assert.equal(methodNotAllowed.status, 405);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
