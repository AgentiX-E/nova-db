import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import {
  BUILTIN_FILE_BACKEND_NAME,
  BUILTIN_MEMORY_BACKEND_NAME,
  BUILTIN_OBJECT_STORE_CONFIG_EPOCH,
  BUILTIN_OBJECT_STORE_GLOBAL_EPOCH,
  BUILTIN_OBJECT_STORE_PACKAGE,
  BUILTIN_OBJECT_STORE_PRIORITY,
  FILE_OBJECT_STORE_PARTIAL_SUFFIX,
  MAX_OBJECT_STORE_KEY_LENGTH,
  ObjectStoreRegistry,
  createBuiltinObjectStoreRegistrations,
  createDefaultObjectStoreRegistry,
  isStorageAbortError,
} from '../src/index.ts';
import { FileObjectStoreBackend } from '../src/http/storage-backends.ts';

function code(expected: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === expected;
}

test('file object store validates keys, prefixes and roots', async () => {
  const base = mkdtempSync(join(tmpdir(), 'novadb-fs-backend-validation-'));
  try {
    const backend = new FileObjectStoreBackend({ root: join(base, 'bucket') });
    const control = `a${String.fromCharCode(1)}b`;
    const invalidKeys = [
      '',
      '/abs',
      'a/../b',
      'a/./b',
      'a//b',
      'a\\b',
      control,
      'a/b/',
      'x'.repeat(MAX_OBJECT_STORE_KEY_LENGTH + 1),
    ];
    for (const key of invalidKeys) {
      await assert.rejects(backend.delete(key), code('E_VALIDATION_FAILED'));
    }
    await assert.rejects(backend.delete(42 as never), code('E_VALIDATION_FAILED'));
    await assert.rejects(backend.upload('source', 'bad/../key'), code('E_VALIDATION_FAILED'));
    await assert.rejects(backend.download('/abs', join(base, 'dest')), code('E_VALIDATION_FAILED'));

    const invalidPrefixes = [
      '/',
      '/abs/',
      'a/../b',
      'a//b',
      'a\\b',
      control,
      'x'.repeat(MAX_OBJECT_STORE_KEY_LENGTH + 1),
    ];
    for (const prefix of invalidPrefixes) {
      await assert.rejects(backend.list(prefix), code('E_VALIDATION_FAILED'));
    }
    await assert.rejects(backend.list(42 as never), code('E_VALIDATION_FAILED'));

    assert.throws(() => new FileObjectStoreBackend({ root: '' }), code('E_VALIDATION_FAILED'));
    assert.throws(
      () => new FileObjectStoreBackend({ root: 'bad\\root' }),
      code('E_VALIDATION_FAILED'),
    );
    assert.throws(
      () => new FileObjectStoreBackend({ root: `bad${String.fromCharCode(1)}root` }),
      code('E_VALIDATION_FAILED'),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('file object store round-trips objects with scoped listing and usage', async () => {
  const base = mkdtempSync(join(tmpdir(), 'novadb-fs-backend-'));
  try {
    const root = join(base, 'bucket');
    const sources = join(base, 'sources');
    const downloads = join(base, 'downloads');
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, 'a.bin'), 'alpha');
    writeFileSync(join(sources, 'b.bin'), 'bravo!');
    const backend = new FileObjectStoreBackend({ root });
    assert.equal(backend.name, 'filesystem');

    const missingHealth = await backend.health();
    assert.equal(missingHealth.ok, false);
    assert.equal(typeof missingHealth.message, 'string');
    assert.equal(await backend.getUsageBytes(), 0);

    await backend.upload(join(sources, 'a.bin'), 'objects/a.txt');
    await backend.upload(join(sources, 'b.bin'), 'objects/sub/b.txt');
    writeFileSync(join(root, 'other.txt'), 'zz');
    writeFileSync(
      join(root, 'objects', `ghost${FILE_OBJECT_STORE_PARTIAL_SUFFIX}`),
      'partial-bytes',
    );
    symlinkSync(join(root, 'other.txt'), join(root, 'objects', 'link.txt'));

    const listed = await backend.list('objects/');
    assert.deepEqual(
      listed.map((entry) => entry.key),
      ['objects/a.txt', 'objects/sub/b.txt'],
    );
    assert.deepEqual(
      listed.map((entry) => entry.size),
      [5, 6],
    );
    for (const entry of listed) assert.match(entry.lastModified, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(
      (await backend.list('objects')).map((entry) => entry.key),
      ['objects/a.txt', 'objects/sub/b.txt'],
    );
    assert.deepEqual(
      (await backend.list('objects/a')).map((entry) => entry.key),
      ['objects/a.txt'],
    );
    assert.deepEqual(
      (await backend.list('')).map((entry) => entry.key),
      ['objects/a.txt', 'objects/sub/b.txt', 'other.txt'],
    );
    assert.deepEqual(await backend.list('missing/'), []);

    const destination = join(downloads, 'nested', 'out.txt');
    await backend.download('objects/a.txt', destination);
    assert.equal(readFileSync(destination, 'utf8'), 'alpha');

    await assert.rejects(backend.upload(join(sources, 'missing.bin'), 'objects/missing.txt'));
    assert.equal(existsSync(join(root, 'objects', 'missing.txt.partial')), false);
    await assert.rejects(
      backend.download('objects/missing.txt', join(downloads, 'missing.txt')),
    );
    assert.equal(existsSync(join(downloads, 'missing.txt.partial')), false);

    assert.equal(await backend.getUsageBytes(), 13);

    await backend.delete('objects/a.txt');
    await backend.delete('objects/a.txt');
    assert.equal(existsSync(join(root, 'objects', 'a.txt')), false);
    assert.equal(await backend.getUsageBytes(), 8);
    assert.deepEqual(await backend.health(), { ok: true });

    const absolute = new FileObjectStoreBackend();
    const absoluteDir = join(base, 'abs-target');
    const absoluteSource = join(sources, 'b.bin');
    const absoluteKey = join(absoluteDir, 'file.txt').slice(1);
    await absolute.upload(absoluteSource, absoluteKey);
    assert.equal(readFileSync(join(absoluteDir, 'file.txt'), 'utf8'), 'bravo!');
    await absolute.delete(absoluteKey);
    assert.equal(existsSync(join(absoluteDir, 'file.txt')), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('builtin registrations cover memory and file and leave other schemes fail closed', async () => {
  const base = mkdtempSync(join(tmpdir(), 'novadb-builtin-backends-'));
  try {
    const registrations = createBuiltinObjectStoreRegistrations();
    assert.equal(registrations.length, 2);
    const memory = registrations.find((entry) => entry.name === BUILTIN_MEMORY_BACKEND_NAME);
    const file = registrations.find((entry) => entry.name === BUILTIN_FILE_BACKEND_NAME);
    assert.ok(memory !== undefined);
    assert.ok(file !== undefined);
    assert.equal(memory.package, BUILTIN_OBJECT_STORE_PACKAGE);
    assert.equal(file.package, BUILTIN_OBJECT_STORE_PACKAGE);
    assert.deepEqual(memory.schemes, ['memory']);
    assert.deepEqual(file.schemes, ['file']);
    assert.equal(memory.priority, BUILTIN_OBJECT_STORE_PRIORITY);
    assert.equal(memory.configEpoch, BUILTIN_OBJECT_STORE_CONFIG_EPOCH);
    assert.equal(memory.globalEpoch, BUILTIN_OBJECT_STORE_GLOBAL_EPOCH);
    assert.equal(file.priority, BUILTIN_OBJECT_STORE_PRIORITY);
    assert.equal(file.configEpoch, BUILTIN_OBJECT_STORE_CONFIG_EPOCH);
    assert.equal(file.globalEpoch, BUILTIN_OBJECT_STORE_GLOBAL_EPOCH);
    assert.equal(memory.backend.name, 'in-memory');
    assert.equal(file.backend.name, 'filesystem');

    const scopedRoot = join(base, 'scoped');
    const scopedFile = createBuiltinObjectStoreRegistrations({ fileRoot: scopedRoot }).find(
      (entry) => entry.name === BUILTIN_FILE_BACKEND_NAME,
    );
    assert.ok(scopedFile !== undefined);
    const source = join(base, 'source.txt');
    writeFileSync(source, 'scoped');
    await scopedFile.backend.upload(source, 'tier/s1/chunk-0000.json');
    assert.equal(
      readFileSync(join(scopedRoot, 'tier', 's1', 'chunk-0000.json'), 'utf8'),
      'scoped',
    );

    const registry = createDefaultObjectStoreRegistry({ fileRoot: scopedRoot });
    assert.deepEqual(
      registry.list().map((entry) => entry.name),
      [BUILTIN_FILE_BACKEND_NAME, BUILTIN_MEMORY_BACKEND_NAME],
    );
    assert.equal(registry.list()[0]!.backendName, 'filesystem');
    assert.equal(registry.list()[1]!.backendName, 'in-memory');
    const resolvedFile = registry.resolve({
      tier: 'archive',
      location: 'file:///var/lib/novadb/archive',
    });
    assert.equal(resolvedFile.selected, BUILTIN_FILE_BACKEND_NAME);
    assert.equal(resolvedFile.reason, 'only-candidate');
    assert.equal(
      registry.resolve({ tier: 'hot', location: 'memory://cache/prefix' }).selected,
      BUILTIN_MEMORY_BACKEND_NAME,
    );
    const target = registry.resolveTarget({
      tier: 'archive',
      location: 'file:///var/lib/novadb/archive',
    });
    assert.equal(target.backend.name, 'filesystem');
    assert.throws(
      () => registry.resolve({ tier: 'cold', location: 's3://bucket/prefix' }),
      code('E_NO_BACKEND'),
    );
    assert.throws(
      () => registry.resolve({ tier: 'cold', location: 'gs://bucket/prefix' }),
      code('E_NO_BACKEND'),
    );

    const custom = new ObjectStoreRegistry([
      ...createBuiltinObjectStoreRegistrations({ fileRoot: scopedRoot }),
      {
        name: 'enterprise-file',
        package: '@enterprise/novadb-ext-fs',
        schemes: ['file'],
        priority: 10,
        configEpoch: 0,
        globalEpoch: 0,
        backend: new FileObjectStoreBackend({ root: join(base, 'custom') }),
      },
    ]);
    const picked = custom.resolve({ tier: 'archive', location: 'file:///x' });
    assert.equal(picked.selected, 'enterprise-file');
    assert.equal(picked.reason, 'priority');
    assert.deepEqual(
      picked.candidates.map((entry) => entry.name),
      ['enterprise-file', BUILTIN_FILE_BACKEND_NAME],
    );

    const plain = createDefaultObjectStoreRegistry();
    assert.deepEqual(
      plain.list().map((entry) => entry.name),
      [BUILTIN_FILE_BACKEND_NAME, BUILTIN_MEMORY_BACKEND_NAME],
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('file object store cancels uploads with AbortSignal and removes staged partials', async () => {
  const base = mkdtempSync(join(tmpdir(), 'novadb-fs-backend-abort-'));
  try {
    const root = join(base, 'bucket');
    const sources = join(base, 'sources');
    mkdirSync(sources, { recursive: true });
    const source = join(sources, 'payload.bin');
    writeFileSync(source, 'cancellable-bytes');
    const backend = new FileObjectStoreBackend({ root });

    const live = new AbortController();
    await backend.upload(source, 'objects/live.bin', live.signal);
    assert.equal(readFileSync(join(root, 'objects', 'live.bin'), 'utf8'), 'cancellable-bytes');

    const pre = new AbortController();
    pre.abort();
    await assert.rejects(
      backend.upload(source, 'objects/pre.bin', pre.signal),
      (error: unknown) =>
        isStorageAbortError(error) && error.message === 'file upload objects/pre.bin aborted',
    );
    assert.equal(existsSync(join(root, 'objects', 'pre.bin')), false);

    const mid = new AbortController();
    const pending = backend.upload(source, 'objects/mid.bin', mid.signal);
    mid.abort();
    await assert.rejects(pending, (error: unknown) => isStorageAbortError(error));
    assert.equal(existsSync(join(root, 'objects', 'mid.bin')), false);
    assert.equal(
      existsSync(join(root, 'objects', `mid.bin${FILE_OBJECT_STORE_PARTIAL_SUFFIX}`)),
      false,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
