import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA,
  ExtensionReleaseFreezeWindowStore,
  MAX_EXTENSION_RELEASE_FREEZE_WINDOWS,
  cloneExtensionReleaseFreezeWindowRecord,
  parseExtensionReleaseFreezeWindowCreateBody,
  parseExtensionReleaseFreezeWindowToggleBody,
  type ExtensionReleaseFreezeWindowRecord,
} from '../src/http/release-freeze-windows.ts';

function assertValidationError(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    if (!(error instanceof NovaError)) return false;
    if (error.code !== 'E_VALIDATION_FAILED') return false;
    return pattern === undefined || pattern.test(error.message);
  });
}

test('managed freeze window body parsers validate their closed shapes', () => {
  assertValidationError(() => parseExtensionReleaseFreezeWindowCreateBody(null));
  assertValidationError(() => parseExtensionReleaseFreezeWindowCreateBody([]));
  assertValidationError(() => parseExtensionReleaseFreezeWindowCreateBody('window'));
  assertValidationError(
    () =>
      parseExtensionReleaseFreezeWindowCreateBody({
        id: 'ok',
        window: { startAt: 1, endAt: 2 },
        extra: true,
      }),
    /body\.extra is not a supported field/,
  );
  for (const id of ['', 'bad id', 5, '-leading', 'a/b', 'x'.repeat(65)]) {
    assertValidationError(
      () =>
        parseExtensionReleaseFreezeWindowCreateBody({
          id,
          window: { startAt: 1, endAt: 2 },
        }),
      /body\.id must match/,
    );
  }
  for (const label of ['', 'x'.repeat(129), 5, null]) {
    assertValidationError(
      () =>
        parseExtensionReleaseFreezeWindowCreateBody({
          id: 'ok',
          window: { startAt: 1, endAt: 2 },
          label,
        }),
      /body\.label must be a non-empty string/,
    );
  }
  for (const createdBy of ['', 'x'.repeat(65), 5, null]) {
    assertValidationError(
      () =>
        parseExtensionReleaseFreezeWindowCreateBody({
          id: 'ok',
          window: { startAt: 1, endAt: 2 },
          createdBy,
        }),
      /body\.createdBy must be a non-empty string/,
    );
  }
  for (const window of [null, [], { days: [1], startMinute: 5, endMinute: 5 }, { startAt: 2, endAt: 1 }]) {
    assertValidationError(
      () => parseExtensionReleaseFreezeWindowCreateBody({ id: 'ok', window }),
      /body\.window/,
    );
  }
  assert.deepEqual(
    parseExtensionReleaseFreezeWindowCreateBody({
      id: 'minimal',
      window: { startAt: 1, endAt: 2 },
    }),
    { id: 'minimal', window: { startAt: 1, endAt: 2 } },
  );
  assert.deepEqual(
    parseExtensionReleaseFreezeWindowCreateBody({
      id: 'full',
      label: 'Month end',
      createdBy: 'ops',
      window: { days: [0, 6], startMinute: 0, endMinute: 1440, slots: ['ai'] },
    }),
    {
      id: 'full',
      label: 'Month end',
      createdBy: 'ops',
      window: { days: [0, 6], startMinute: 0, endMinute: 1440, slots: ['ai'] },
    },
  );

  assertValidationError(() => parseExtensionReleaseFreezeWindowToggleBody(null));
  assertValidationError(() => parseExtensionReleaseFreezeWindowToggleBody([]));
  assertValidationError(
    () => parseExtensionReleaseFreezeWindowToggleBody({ enabled: true, extra: 1 }),
    /body\.extra is not a supported field/,
  );
  for (const enabled of ['yes', 1, null, undefined]) {
    assertValidationError(
      () => parseExtensionReleaseFreezeWindowToggleBody({ enabled }),
      /body\.enabled must be a boolean/,
    );
  }
  for (const updatedBy of ['', 'x'.repeat(65), 5, null]) {
    assertValidationError(
      () => parseExtensionReleaseFreezeWindowToggleBody({ enabled: false, updatedBy }),
      /body\.updatedBy must be a non-empty string/,
    );
  }
  assert.deepEqual(parseExtensionReleaseFreezeWindowToggleBody({ enabled: false }), {
    enabled: false,
  });
  assert.deepEqual(
    parseExtensionReleaseFreezeWindowToggleBody({ enabled: true, updatedBy: 'sre' }),
    { enabled: true, updatedBy: 'sre' },
  );
});

test('managed freeze window records deep-clone their window and optional fields', () => {
  const minimal: ExtensionReleaseFreezeWindowRecord = {
    id: 'minimal',
    window: { days: [1], startMinute: 0, endMinute: 60 },
    enabled: true,
    createdAt: 10,
  };
  const minimalCopy = cloneExtensionReleaseFreezeWindowRecord(minimal);
  assert.deepEqual(minimalCopy, minimal);
  assert.notEqual(minimalCopy, minimal);
  assert.notEqual(minimalCopy.window, minimal.window);
  assert.notEqual(
    (minimalCopy.window as { readonly days: readonly number[] }).days,
    (minimal.window as { readonly days: readonly number[] }).days,
  );
  assert.equal(Object.keys(minimalCopy).includes('label'), false);

  const full: ExtensionReleaseFreezeWindowRecord = {
    id: 'full',
    window: { startAt: 100, endAt: 200, slots: ['ai'] },
    enabled: false,
    createdAt: 50,
    label: 'Window',
    createdBy: 'ops',
    updatedAt: 60,
    updatedBy: 'sre',
  };
  const fullCopy = cloneExtensionReleaseFreezeWindowRecord(full);
  assert.deepEqual(fullCopy, full);
  assert.notEqual(fullCopy.window, full.window);
  assert.notEqual(
    (fullCopy.window as { readonly slots: readonly string[] }).slots,
    (full.window as { readonly slots: readonly string[] }).slots,
  );
});

test('managed freeze window store validates its options and lock budgets', () => {
  for (const options of [null, [], 'store']) {
    assert.throws(
      () => new ExtensionReleaseFreezeWindowStore(options as never),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleaseFreezeWindows.file',
    );
  }
  for (const file of ['', 5, false]) {
    assert.throws(
      () => new ExtensionReleaseFreezeWindowStore({ file: file as unknown as string }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleaseFreezeWindows.file',
    );
  }
  assert.throws(
    () =>
      new ExtensionReleaseFreezeWindowStore({
        file: '/tmp/windows.json',
        lockTimeoutMs: 0,
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleaseFreezeWindows.lockTimeoutMs',
  );
  assert.throws(
    () =>
      new ExtensionReleaseFreezeWindowStore({
        file: '/tmp/windows.json',
        lockStaleMs: 600_001,
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleaseFreezeWindows.lockStaleMs',
  );
  const store = new ExtensionReleaseFreezeWindowStore({
    file: '/tmp/windows.json',
    lockTimeoutMs: 50,
    lockStaleMs: 100,
  });
  assert.equal(store instanceof ExtensionReleaseFreezeWindowStore, true);
});

test('managed freeze window store reads tolerantly and skips malformed records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-freeze-store-'));
  const file = join(dir, 'freeze-windows.json');
  const store = new ExtensionReleaseFreezeWindowStore({ file });
  const manifest = '/srv/releases.json';
  try {
    assert.deepEqual(store.read(manifest), []);
    for (const raw of [
      '{',
      '[]',
      'null',
      '"text"',
      JSON.stringify({ schema: 2, manifest, windows: [] }),
      JSON.stringify({ schema: EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA, manifest: '/other', windows: [] }),
      JSON.stringify({ schema: EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA, manifest, windows: {} }),
    ]) {
      writeFileSync(file, raw, 'utf8');
      assert.deepEqual(store.read(manifest), []);
    }

    const base = {
      id: 'valid',
      window: { days: [1], startMinute: 0, endMinute: 60 },
      enabled: true,
      createdAt: 10,
    };
    const invalid: unknown[] = [
      null,
      'record',
      [],
      { ...base, extra: true },
      { ...base, id: '' },
      { ...base, id: 'bad id' },
      { ...base, id: 5 },
      { ...base, enabled: 'yes' },
      { ...base, createdAt: -1 },
      { ...base, createdAt: 1.5 },
      { ...base, label: '' },
      { ...base, label: 5 },
      { ...base, label: 'x'.repeat(129) },
      { ...base, createdBy: '' },
      { ...base, createdBy: 5 },
      { ...base, createdBy: 'x'.repeat(65) },
      { ...base, updatedAt: -1 },
      { ...base, updatedAt: 1.5 },
      { ...base, updatedAt: 5 },
      { ...base, updatedBy: 'sre' },
      { ...base, updatedAt: 20, updatedBy: '' },
      { ...base, updatedAt: 20, updatedBy: 5 },
      { ...base, updatedAt: 20, updatedBy: 'x'.repeat(65) },
      { ...base, window: null },
      { ...base, window: [] },
      { ...base, window: { days: [1], startMinute: 5, endMinute: 5 } },
      { ...base, window: { startAt: 5, endAt: 5 } },
    ];
    const full: ExtensionReleaseFreezeWindowRecord = {
      id: 'full',
      window: { startAt: 100, endAt: 200, slots: ['ai'] },
      enabled: false,
      createdAt: 50,
      label: 'Window',
      createdBy: 'ops',
      updatedAt: 60,
      updatedBy: 'sre',
    };
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA,
        manifest,
        windows: [...invalid, base, { ...base }, full, { ...full, id: 'full' }],
      }),
      'utf8',
    );
    const kept = store.read(manifest);
    assert.deepEqual(kept, [base, full]);

    const many = Array.from({ length: MAX_EXTENSION_RELEASE_FREEZE_WINDOWS + 3 }, (_, index) => ({
      id: `w${index}`,
      window: { startAt: index, endAt: index + 1 },
      enabled: true,
      createdAt: index,
    }));
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA,
        manifest,
        windows: many,
      }),
      'utf8',
    );
    const retained = store.read(manifest);
    assert.equal(retained.length, MAX_EXTENSION_RELEASE_FREEZE_WINDOWS);
    assert.equal(retained[0]?.id, 'w3');
    assert.equal(retained.at(-1)?.id, `w${MAX_EXTENSION_RELEASE_FREEZE_WINDOWS + 2}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('managed freeze window store updates atomically and reports write failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-freeze-write-'));
  const file = join(dir, 'freeze-windows.json');
  const manifest = '/srv/releases.json';
  const store = new ExtensionReleaseFreezeWindowStore({ file });
  const first: ExtensionReleaseFreezeWindowRecord = {
    id: 'first',
    window: { startAt: 100, endAt: 200 },
    enabled: true,
    createdAt: 100,
  };
  const second: ExtensionReleaseFreezeWindowRecord = {
    id: 'second',
    window: { days: [0], startMinute: 0, endMinute: 60 },
    enabled: false,
    createdAt: 200,
    updatedAt: 250,
    updatedBy: 'sre',
  };
  try {
    const inserted = store.update(manifest, (windows) => {
      assert.deepEqual(windows, []);
      return { windows: [first], result: 'inserted' };
    });
    assert.equal(inserted, 'inserted');
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      manifest: string;
      windows: ExtensionReleaseFreezeWindowRecord[];
    };
    assert.equal(onDisk.schema, EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA);
    assert.equal(onDisk.manifest, manifest);
    assert.deepEqual(onDisk.windows, [first]);

    const kept = store.update(manifest, (windows) => {
      assert.deepEqual(windows, [first]);
      return { windows: null, result: 'kept' };
    });
    assert.equal(kept, 'kept');

    const appended = store.update(manifest, (windows) => ({
      windows: [...windows, second],
      result: windows.length,
    }));
    assert.equal(appended, 1);
    assert.deepEqual(store.read(manifest), [first, second]);

    const one = store.read(manifest);
    const two = store.read(manifest);
    assert.notEqual(one[0], two[0]);
    assert.notEqual(one[0]?.window, two[0]?.window);

    const blocker = join(dir, 'blocker.txt');
    writeFileSync(blocker, 'occupied', 'utf8');
    const unusableParent = new ExtensionReleaseFreezeWindowStore({
      file: join(blocker, 'freeze-windows.json'),
    });
    assert.equal(unusableParent.write(manifest, [first]), false);
    assert.throws(
      () => unusableParent.update(manifest, () => ({ windows: [first], result: null })),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_RELEASE_STORE_FAILED' &&
        error.retryable,
    );

    const targetDir = join(dir, 'target-dir');
    mkdirSync(targetDir);
    const directoryTarget = new ExtensionReleaseFreezeWindowStore({ file: targetDir });
    assert.equal(directoryTarget.write(manifest, [first]), false);
    assert.throws(
      () => directoryTarget.update(manifest, () => ({ windows: [first], result: null })),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_RELEASE_STORE_FAILED' &&
        /could not be written/.test(error.message) &&
        error.context?.['file'] === targetDir &&
        error.context?.['manifest'] === manifest,
    );
    assert.equal(
      readdirSync(dir).some((name) => name.endsWith('.tmp')),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
