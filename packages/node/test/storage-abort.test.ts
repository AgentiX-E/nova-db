import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import {
  STORAGE_ABORT_ERROR_CODE,
  createStorageAbortError,
  isStorageAbortError,
  linkStorageAbort,
  sleepWithStorageAbort,
  throwIfStorageAborted,
  uploadStorageObject,
  type SignalAwareStorageBackend,
} from '../src/index.ts';

test('storage abort helpers create and recognise cancellations', () => {
  const error = createStorageAbortError('upload chunk');
  assert.equal(error.name, 'AbortError');
  assert.equal(error.code, STORAGE_ABORT_ERROR_CODE);
  assert.equal(STORAGE_ABORT_ERROR_CODE, 'ABORT_ERR');
  assert.match(error.message, /^upload chunk aborted$/);
  assert.equal(isStorageAbortError(error), true);

  assert.equal(isStorageAbortError(null), false);
  assert.equal(isStorageAbortError('aborted'), false);
  assert.equal(isStorageAbortError(new Error('plain failure')), false);
  const wrongCode = new Error('looks aborted');
  wrongCode.name = 'AbortError';
  assert.equal(isStorageAbortError(wrongCode), false);
  (wrongCode as Error & { code?: string }).code = 'ABORT_ERR';
  assert.equal(isStorageAbortError(wrongCode), true);

  throwIfStorageAborted(undefined, 'no signal');
  const controller = new AbortController();
  throwIfStorageAborted(controller.signal, 'live signal');
  controller.abort();
  assert.throws(
    () => throwIfStorageAborted(controller.signal, 'cancelled upload'),
    (thrown: unknown) =>
      isStorageAbortError(thrown) && thrown.message === 'cancelled upload aborted',
  );
});

test('linkStorageAbort forwards aborts once and detaches listeners', () => {
  const noopCleanup = linkStorageAbort(undefined, new AbortController());
  assert.equal(typeof noopCleanup, 'function');
  noopCleanup();

  const already = new AbortController();
  already.abort();
  const target = new AbortController();
  const alreadyCleanup = linkStorageAbort(already.signal, target);
  assert.equal(target.signal.aborted, true);
  alreadyCleanup();

  const source = new AbortController();
  const live = new AbortController();
  const cleanup = linkStorageAbort(source.signal, live);
  assert.equal(live.signal.aborted, false);
  source.abort();
  assert.equal(live.signal.aborted, true);
  cleanup();

  const detached = new AbortController();
  const untouched = new AbortController();
  const detach = linkStorageAbort(detached.signal, untouched);
  detach();
  detached.abort();
  assert.equal(untouched.signal.aborted, false);
});

test('sleepWithStorageAbort resolves, rejects on abort and cleans up', async () => {
  await sleepWithStorageAbort(5, undefined, 'plain sleep');

  const controller = new AbortController();
  await sleepWithStorageAbort(5, controller.signal, 'live sleep');
  controller.abort();

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    sleepWithStorageAbort(50, preAborted.signal, 'pre-aborted sleep'),
    (error: unknown) => isStorageAbortError(error) && error.message === 'pre-aborted sleep aborted',
  );

  const interrupt = new AbortController();
  const started = Date.now();
  const pending = sleepWithStorageAbort(5_000, interrupt.signal, 'interrupted sleep');
  setTimeout(() => interrupt.abort(), 10);
  await assert.rejects(
    pending,
    (error: unknown) => isStorageAbortError(error) && error.message === 'interrupted sleep aborted',
  );
  assert.ok(Date.now() - started < 2_000, 'abort should reject without waiting for the full sleep');
});

test('uploadStorageObject forwards signals and stays compatible with two-argument backends', async () => {
  const base = mkdtempSync(join(tmpdir(), 'novadb-storage-abort-'));
  try {
    const source = join(base, 'source.bin');
    writeFileSync(source, 'payload');
    const inner = new InMemoryStorageBackend();
    const seen: Array<AbortSignal | undefined> = [];
    const cancelling: SignalAwareStorageBackend = {
      name: 'recording',
      async upload(sourcePath, destKey, signal) {
        seen.push(signal);
        if (signal?.aborted === true) throw createStorageAbortError('recording upload');
        await inner.upload(sourcePath, destKey);
      },
      download: (sourceKey, destPath) => inner.download(sourceKey, destPath),
      list: (prefix) => inner.list(prefix),
      delete: (key) => inner.delete(key),
      health: () => inner.health(),
      getUsageBytes: () => inner.getUsageBytes(),
    };
    const controller = new AbortController();
    await uploadStorageObject(cancelling, source, 'signalled.bin', controller.signal);
    assert.deepEqual(seen, [controller.signal]);
    controller.abort();
    await assert.rejects(
      uploadStorageObject(cancelling, source, 'cancelled.bin', controller.signal),
      (error: unknown) => isStorageAbortError(error),
    );

    const legacy: IStorageBackend = inner;
    await uploadStorageObject(legacy, source, 'legacy.bin', controller.signal);
    assert.equal((await inner.list('')).some((entry) => entry.key === 'legacy.bin'), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
