import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { ConfigError, NovaError } from '../src/errors.ts';
import { createStorageAbortError } from '../src/http/storage-abort.ts';
import { ObjectStoreRegistry } from '../src/http/storage-registry.ts';
import {
  DEFAULT_UPLOAD_SESSION_TTL_MS,
  MAX_STORAGE_UPLOADS,
  MAX_UPLOAD_PARTS,
  MAX_UPLOAD_PART_BYTES,
  MAX_UPLOAD_SESSION_TTL_MS,
  MAX_UPLOAD_TOTAL_BYTES,
  MIN_UPLOAD_SESSION_TTL_MS,
  STORAGE_UPLOADS_FILE,
  STORAGE_UPLOADS_SCHEMA,
  UPLOAD_PART_CHECKSUM_HEADER,
  UploadCatalog,
  abortUploadSession,
  completeUploadSession,
  createUploadSession,
  describeUploadSession,
  formatUploadEtag,
  getUploadSession,
  listUploadSessions,
  parseStorageUploadsOptions,
  parseUploadCreateBody,
  parseUploadPartChecksum,
  parseUploadPartMediaType,
  parseUploadPartNumber,
  recycleUploadSessions,
  storeUploadPart,
  uploadStagingKey,
  uploadStagingPrefix,
  type UploadPartRecord,
  type UploadSession,
} from '../src/http/storage-uploads.ts';

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

function digest(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function expectSyncError(fn: () => unknown, code: string, status?: number): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

async function expectAsyncError(
  promise: Promise<unknown>,
  code: string,
  status?: number,
): Promise<NovaError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

class FaultyBackend implements IStorageBackend {
  readonly name = 'faulty-upload';
  readonly inner: InMemoryStorageBackend;
  failUploadKey: string | null = null;
  failDownloadKey: string | null = null;
  failDeleteKey: string | null = null;
  failList = false;
  throwString = false;
  uploadCalls = 0;
  deleteCalls = 0;
  onUpload:
    | ((key: string, signal: AbortSignal | undefined) => Promise<void> | void)
    | null = null;

  constructor(inner: InMemoryStorageBackend) {
    this.inner = inner;
  }

  async upload(sourcePath: string, destKey: string, signal?: AbortSignal): Promise<void> {
    this.uploadCalls += 1;
    if (this.onUpload !== null) await this.onUpload(destKey, signal);
    if (this.throwString) throw 'simulated string failure';
    if (this.failUploadKey !== null && destKey === this.failUploadKey) {
      throw new Error('simulated upload failure');
    }
    await this.inner.upload(sourcePath, destKey);
  }

  async download(sourceKey: string, destPath: string): Promise<void> {
    if (this.failDownloadKey !== null && sourceKey === this.failDownloadKey) {
      throw new Error('simulated download failure');
    }
    await this.inner.download(sourceKey, destPath);
  }

  async list(prefix: string): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    if (this.failList) throw new Error('simulated list failure');
    return this.inner.list(prefix);
  }

  async delete(key: string): Promise<void> {
    this.deleteCalls += 1;
    if (this.failDeleteKey !== null && key === this.failDeleteKey) {
      throw new Error('simulated delete failure');
    }
    await this.inner.delete(key);
  }

  health(): Promise<{ ok: boolean; message?: string }> {
    return this.inner.health();
  }

  getUsageBytes(): Promise<number> {
    return this.inner.getUsageBytes();
  }
}

function registryFor(backend: IStorageBackend, name = 'uploads-mem'): ObjectStoreRegistry {
  return new ObjectStoreRegistry([
    {
      name,
      package: '@agentix-e/novadb-node',
      schemes: ['memory'],
      priority: 0,
      configEpoch: 0,
      globalEpoch: 0,
      backend,
    },
  ]);
}

function sessionRecord(overrides: Partial<UploadSession> = {}): UploadSession {
  return Object.freeze({
    uploadId: 'u1',
    tenant: 'acme',
    backendId: 'uploads-mem',
    key: 'objects/sample.bin',
    partCount: null,
    bytes: null,
    sha256: null,
    ifMatch: null,
    ifNoneMatch: false,
    createdAt: '2026-12-29T00:00:00.000Z',
    expiresAt: '2026-12-30T00:00:00.000Z',
    parts: Object.freeze([]),
    ...overrides,
  });
}

function partRecord(partNumber: number, data: Buffer | string): UploadPartRecord {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Object.freeze({
    partNumber,
    key: uploadStagingKey('u1', partNumber),
    bytes: buffer.length,
    sha256: digest(buffer),
  });
}

async function downloadText(backend: IStorageBackend, key: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-upload-read-'));
  try {
    const path = join(dir, 'out.bin');
    await backend.download(key, path);
    return readFileSync(path, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('parseUploadCreateBody validates the closed request matrix', () => {
  assert.deepEqual(parseUploadCreateBody({ backendId: 'b1', key: 'objects/a.bin' }), {
    backendId: 'b1',
    key: 'objects/a.bin',
    partCount: null,
    bytes: null,
    sha256: null,
    ifMatch: null,
    ifNoneMatch: false,
  });
  const full = parseUploadCreateBody({
    backendId: 'b1',
    key: 'objects/a.bin',
    partCount: 3,
    bytes: 10,
    sha256: HEX_A,
    ifMatch: `"${HEX_B}"`,
    ifNoneMatch: false,
  });
  assert.equal(full.partCount, 3);
  assert.equal(full.bytes, 10);
  assert.equal(full.sha256, HEX_A);
  assert.equal(full.ifMatch, `"${HEX_B}"`);
  assert.equal(full.ifNoneMatch, false);
  assert.equal(
    parseUploadCreateBody({ backendId: 'b1', key: 'k', partCount: null, bytes: null, sha256: null, ifMatch: null })
      .partCount,
    null,
  );
  assert.equal(parseUploadCreateBody({ backendId: 'b1', key: 'k', ifNoneMatch: true }).ifNoneMatch, true);
  const invalidBodies: unknown[] = [
    null,
    'body',
    [],
    { backendId: 'b1', key: 'k', extra: true },
    { key: 'k' },
    { backendId: '', key: 'k' },
    { backendId: 'x'.repeat(129), key: 'k' },
    { backendId: 7, key: 'k' },
    { backendId: 'b1' },
    { backendId: 'b1', key: '' },
    { backendId: 'b1', key: '/absolute' },
    { backendId: 'b1', key: 'a//b' },
    { backendId: 'b1', key: 'a/../b' },
    { backendId: 'b1', key: 'a/./b' },
    { backendId: 'b1', key: 'a\\b' },
    { backendId: 'b1', key: 'a\u0001b' },
    { backendId: 'b1', key: `${'k'.repeat(1025)}` },
    { backendId: 'b1', key: 'k', partCount: 0 },
    { backendId: 'b1', key: 'k', partCount: MAX_UPLOAD_PARTS + 1 },
    { backendId: 'b1', key: 'k', partCount: 1.5 },
    { backendId: 'b1', key: 'k', partCount: '2' },
    { backendId: 'b1', key: 'k', bytes: 0 },
    { backendId: 'b1', key: 'k', bytes: MAX_UPLOAD_TOTAL_BYTES + 1 },
    { backendId: 'b1', key: 'k', bytes: 2.5 },
    { backendId: 'b1', key: 'k', bytes: '2' },
    { backendId: 'b1', key: 'k', sha256: HEX_A.toUpperCase() },
    { backendId: 'b1', key: 'k', sha256: HEX_A.slice(0, 63) },
    { backendId: 'b1', key: 'k', sha256: 5 },
    { backendId: 'b1', key: 'k', ifMatch: HEX_A },
    { backendId: 'b1', key: 'k', ifMatch: '"xyz"' },
    { backendId: 'b1', key: 'k', ifNoneMatch: 'yes' },
    { backendId: 'b1', key: 'k', ifMatch: `"${HEX_A}"`, ifNoneMatch: true },
  ];
  for (const body of invalidBodies) {
    expectSyncError(() => parseUploadCreateBody(body), 'E_VALIDATION_FAILED', 400);
  }
});

test('part number, checksum and media type guards reject malformed input', () => {
  assert.equal(parseUploadPartNumber('1'), 1);
  assert.equal(parseUploadPartNumber('1000'), 1000);
  for (const value of ['0', '01', '1001', '-1', 'abc', '1.0', 1, undefined, null]) {
    expectSyncError(() => parseUploadPartNumber(value), 'E_VALIDATION_FAILED', 400);
  }
  assert.equal(parseUploadPartChecksum(HEX_A), HEX_A);
  for (const value of [HEX_A.toUpperCase(), HEX_A.slice(0, 63), `${HEX_A}0`, undefined, 4, [HEX_A]]) {
    const error = expectSyncError(() => parseUploadPartChecksum(value), 'E_VALIDATION_FAILED', 400);
    assert.match(error.message, new RegExp(UPLOAD_PART_CHECKSUM_HEADER));
  }
  parseUploadPartMediaType('application/octet-stream');
  parseUploadPartMediaType('Application/Octet-Stream; charset=binary');
  for (const value of [undefined, '', 'application/json', 'text/plain']) {
    expectSyncError(() => parseUploadPartMediaType(value), 'E_UPLOAD_UNSUPPORTED_MEDIA', 415);
  }
});

test('parseStorageUploadsOptions resolves the default and validates bounds', () => {
  assert.deepEqual(parseStorageUploadsOptions(undefined), {
    sessionTtlMs: DEFAULT_UPLOAD_SESSION_TTL_MS,
  });
  assert.deepEqual(parseStorageUploadsOptions({}), { sessionTtlMs: DEFAULT_UPLOAD_SESSION_TTL_MS });
  assert.deepEqual(parseStorageUploadsOptions({ sessionTtlMs: MIN_UPLOAD_SESSION_TTL_MS }), {
    sessionTtlMs: MIN_UPLOAD_SESSION_TTL_MS,
  });
  assert.deepEqual(parseStorageUploadsOptions({ sessionTtlMs: MAX_UPLOAD_SESSION_TTL_MS }), {
    sessionTtlMs: MAX_UPLOAD_SESSION_TTL_MS,
  });
  for (const value of [null, 'x', [], { extra: 1 }]) {
    let caught: unknown;
    try {
      parseStorageUploadsOptions(value);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ConfigError);
    assert.equal(caught.path, 'storageUploads');
  }
  for (const ttl of [MIN_UPLOAD_SESSION_TTL_MS - 1, MAX_UPLOAD_SESSION_TTL_MS + 1, 1.5, '1000', null]) {
    let caught: unknown;
    try {
      parseStorageUploadsOptions({ sessionTtlMs: ttl });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ConfigError);
    assert.equal(caught.path, 'storageUploads.sessionTtlMs');
  }
});

test('staging keys, ETags and session views describe parts deterministically', () => {
  assert.equal(formatUploadEtag(HEX_A), `"${HEX_A}"`);
  assert.equal(uploadStagingPrefix('u7'), 'multipart-uploads/u7');
  assert.equal(uploadStagingKey('u7', 3), 'multipart-uploads/u7/part-00003');
  assert.equal(uploadStagingKey('u7', 1000), 'multipart-uploads/u7/part-01000');

  const parts = [partRecord(3, 'ccc'), partRecord(1, 'a')];
  const declared = describeUploadSession(sessionRecord({ partCount: 3, parts }));
  assert.deepEqual(
    declared.parts.map((part) => part.partNumber),
    [1, 3],
  );
  assert.deepEqual(declared.missingParts, [2]);
  assert.equal(declared.receivedParts, 2);
  assert.equal(declared.receivedBytes, 4);
  assert.equal(declared.ready, false);
  assert.equal(declared.parts[0]!.etag, `"${digest('a')}"`);

  const complete = describeUploadSession(
    sessionRecord({ partCount: 2, parts: [partRecord(1, 'aa'), partRecord(2, 'bbb')] }),
  );
  assert.deepEqual(complete.missingParts, []);
  assert.equal(complete.ready, true);
  assert.equal(complete.receivedBytes, 5);

  const empty = describeUploadSession(sessionRecord());
  assert.deepEqual(empty.missingParts, []);
  assert.equal(empty.ready, false);
  assert.equal(empty.receivedBytes, 0);

  const undeclared = describeUploadSession(sessionRecord({ parts: [partRecord(1, 'a'), partRecord(2, 'bb')] }));
  assert.deepEqual(undeclared.missingParts, []);
  assert.equal(undeclared.ready, true);

  const gap = describeUploadSession(sessionRecord({ parts: [partRecord(2, 'bb')] }));
  assert.deepEqual(gap.missingParts, [1]);
  assert.equal(gap.ready, false);
});

test('UploadCatalog tracks identities, parts, expiry and snapshots to disk', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-upload-catalog-'));
  try {
    const file = join(root, STORAGE_UPLOADS_FILE);
    let clock = 1_000;
    const catalog = new UploadCatalog({ file, nowMs: () => clock });
    assert.equal(catalog.nowMs(), 1_000);
    assert.deepEqual(catalog.nextUploadId(), { uploadId: 'u1', sequence: 1 });
    assert.deepEqual(catalog.nextUploadId(), { uploadId: 'u2', sequence: 2 });
    catalog.add(sessionRecord({ uploadId: 'u1' }));
    catalog.add(sessionRecord({ uploadId: 'u2', tenant: 'beta', expiresAt: '2027-01-01T00:00:00.000Z' }));
    expectSyncError(() => catalog.add(sessionRecord({ uploadId: 'u1' })), 'E_VALIDATION_FAILED', 400);
    assert.equal(catalog.get('acme', 'u1')?.uploadId, 'u1');
    assert.equal(catalog.get('beta', 'u1'), null);
    assert.equal(catalog.get('acme', 'x1'), null);
    assert.equal(catalog.get('acme', 'u99'), null);
    assert.deepEqual(
      catalog.list('acme').map((session) => session.uploadId),
      ['u1'],
    );
    assert.deepEqual(
      catalog.list('beta').map((session) => session.uploadId),
      ['u2'],
    );
    const part1 = partRecord(1, 'one');
    const updated = catalog.recordPart('acme', 'u1', part1);
    assert.ok(updated !== null);
    assert.equal(updated.parts.length, 1);
    const replaced = catalog.recordPart('acme', 'u1', partRecord(1, 'two'));
    assert.ok(replaced !== null);
    assert.equal(replaced.parts.length, 1);
    assert.equal(replaced.parts[0]!.sha256, digest('two'));
    const added = catalog.recordPart('acme', 'u1', partRecord(2, 'three'));
    assert.ok(added !== null);
    assert.deepEqual(
      added.parts.map((part) => part.partNumber),
      [1, 2],
    );
    assert.equal(catalog.recordPart('acme', 'missing', part1), null);
    assert.equal(catalog.recordPart('beta', 'u1', part1), null);

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['schema'], STORAGE_UPLOADS_SCHEMA);
    assert.equal(persisted['nextSequence'], 3);
    assert.equal(statSync(file).mode & 0o777, 0o600);

    const reloaded = new UploadCatalog({ file, nowMs: () => clock });
    assert.deepEqual(reloaded.nextUploadId(), { uploadId: 'u3', sequence: 3 });
    assert.equal(reloaded.get('acme', 'u1')?.parts.length, 2);
    assert.equal(reloaded.get('beta', 'u2')?.tenant, 'beta');

    clock = Date.parse('2026-12-30T00:00:00.000Z');
    assert.deepEqual(
      catalog.expired(clock, 'acme').map((session) => session.uploadId),
      ['u1'],
    );
    assert.deepEqual(catalog.expired(clock, 'beta'), []);
    catalog.removeAll([]);
    assert.ok(catalog.remove('acme', 'u1') !== null);
    assert.equal(catalog.get('acme', 'u1'), null);
    assert.equal(catalog.remove('acme', 'u1'), null);
    assert.equal(catalog.remove('acme', 'missing'), null);
    catalog.removeAll(['u2', 'u404']);
    assert.deepEqual(catalog.list('beta'), []);

    const memory = new UploadCatalog();
    assert.equal(memory.nowMs() > 0, true);
    memory.add(sessionRecord({ uploadId: 'u1' }));
    memory.recordPart('acme', 'u1', part1);
    assert.equal(memory.remove('acme', 'u1')?.uploadId, 'u1');
    memory.removeAll([]);
    for (let index = 1; index <= MAX_STORAGE_UPLOADS; index += 1) {
      memory.add(sessionRecord({ uploadId: `u${index}` }));
    }
    expectSyncError(
      () => memory.add(sessionRecord({ uploadId: `u${MAX_STORAGE_UPLOADS + 1}` })),
      'E_UPLOAD_LIMIT',
      409,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('UploadCatalog distinguishes corrupt state and rolls back failed writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-upload-corrupt-'));
  try {
    const file = join(root, STORAGE_UPLOADS_FILE);
    const baseRecord = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      uploadId: 'u1',
      tenant: 'acme',
      backendId: 'mem',
      key: 'objects/a.bin',
      partCount: null,
      bytes: null,
      sha256: null,
      ifMatch: null,
      ifNoneMatch: false,
      createdAt: '2026-12-29T00:00:00.000Z',
      expiresAt: '2026-12-30T00:00:00.000Z',
      parts: [],
      ...overrides,
    });
    const basePart = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      partNumber: 1,
      key: uploadStagingKey('u1', 1),
      bytes: 3,
      sha256: HEX_A,
      ...overrides,
    });
    const validDoc = (): Record<string, unknown> => ({
      schema: 1,
      nextSequence: 2,
      uploads: [baseRecord()],
    });
    const expectCorrupt = (doc: unknown): void => {
      writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc));
      expectSyncError(() => new UploadCatalog({ file }), 'E_UPLOAD_STATE_CORRUPT', 500);
    };
    expectCorrupt('not json');
    expectCorrupt(null);
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [], extra: true });
    expectCorrupt({ schema: 2, nextSequence: 2, uploads: [] });
    expectCorrupt({ schema: '1', nextSequence: 2, uploads: [] });
    expectCorrupt({ schema: 1, nextSequence: 0, uploads: [] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: {} });
    expectCorrupt({
      schema: 1,
      nextSequence: 2,
      uploads: Array.from({ length: MAX_STORAGE_UPLOADS + 1 }, () => baseRecord()),
    });
    const tooMany = [
      ...Array.from({ length: MAX_STORAGE_UPLOADS + 1 }, () => null),
    ];
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: tooMany });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: ['x'] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ extra: 1 })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ uploadId: 'x1' })] });
    expectCorrupt({ schema: 1, nextSequence: 1, uploads: [baseRecord()] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ tenant: '' })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ tenant: 't'.repeat(65) })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ backendId: '' })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ key: '../escape' })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ partCount: 0 })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ partCount: 1001 })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ partCount: 1.5 })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ bytes: 0 })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ bytes: MAX_UPLOAD_TOTAL_BYTES + 1 })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ bytes: '10' })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ sha256: 'xyz' })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ ifMatch: HEX_A })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ ifNoneMatch: 'no' })] });
    expectCorrupt({
      schema: 1,
      nextSequence: 2,
      uploads: [baseRecord({ ifMatch: `"${HEX_A}"`, ifNoneMatch: true })],
    });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ createdAt: 'soon' })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ expiresAt: 'soon' })] });
    expectCorrupt({
      schema: 1,
      nextSequence: 2,
      uploads: [baseRecord({ expiresAt: '2026-12-29T00:00:00.000Z' })],
    });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: {} })] });
    expectCorrupt({
      schema: 1,
      nextSequence: 2,
      uploads: [baseRecord({ parts: Array.from({ length: MAX_UPLOAD_PARTS + 1 }, () => null) })],
    });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: ['x'] })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: [basePart({ extra: 1 })] })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: [basePart({ partNumber: 0 })] })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: [basePart({ partNumber: 1.5 })] })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: [basePart({ key: 'elsewhere' })] })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: [basePart({ bytes: 0 })] })] });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: [basePart({ bytes: '3' })] })] });
    expectCorrupt({
      schema: 1,
      nextSequence: 2,
      uploads: [baseRecord({ parts: [basePart({ bytes: MAX_UPLOAD_PART_BYTES + 1 })] })],
    });
    expectCorrupt({ schema: 1, nextSequence: 2, uploads: [baseRecord({ parts: [basePart({ sha256: 'zz' })] })] });
    expectCorrupt({
      schema: 1,
      nextSequence: 2,
      uploads: [baseRecord({ parts: [basePart(), basePart()] })],
    });
    expectCorrupt({
      schema: 1,
      nextSequence: 2,
      uploads: [baseRecord({ partCount: 1, parts: [basePart({ partNumber: 2, key: uploadStagingKey('u1', 2) })] })],
    });
    expectCorrupt({ schema: 1, nextSequence: 3, uploads: [baseRecord(), baseRecord()] });
    writeFileSync(
      file,
      JSON.stringify({
        schema: 1,
        nextSequence: 2,
        uploads: [
          baseRecord({
            partCount: 2,
            bytes: 8,
            sha256: HEX_A,
            ifMatch: `"${HEX_B}"`,
            parts: [basePart({ partNumber: 2, key: uploadStagingKey('u1', 2), bytes: 4, sha256: HEX_B })],
          }),
        ],
      }),
    );
    const rich = new UploadCatalog({ file });
    const richSession = rich.get('acme', 'u1');
    assert.equal(richSession?.partCount, 2);
    assert.equal(richSession?.bytes, 8);
    assert.equal(richSession?.sha256, HEX_A);
    assert.equal(richSession?.ifMatch, `"${HEX_B}"`);
    assert.equal(richSession?.parts[0]?.partNumber, 2);
    writeFileSync(file, JSON.stringify(validDoc()));
    const loaded = new UploadCatalog({ file });
    assert.equal(loaded.get('acme', 'u1')?.uploadId, 'u1');

    const directoryAsFile = mkdtempSync(join(tmpdir(), 'novadb-upload-dir-'));
    try {
      expectSyncError(() => new UploadCatalog({ file: directoryAsFile }), 'E_UPLOAD_STATE_FAILED', 500);
    } finally {
      rmSync(directoryAsFile, { recursive: true, force: true });
    }

    const broken = join(root, 'missing-dir', 'state.json');
    const brokenCatalog = new UploadCatalog({ file: broken });
    expectSyncError(
      () => brokenCatalog.add(sessionRecord({ uploadId: 'u1' })),
      'E_UPLOAD_STATE_FAILED',
      500,
    );
    assert.equal(brokenCatalog.get('acme', 'u1'), null);

    const rollbackDir = mkdtempSync(join(tmpdir(), 'novadb-upload-rollback-'));
    try {
      const rollbackFile = join(rollbackDir, STORAGE_UPLOADS_FILE);
      const rollback = new UploadCatalog({ file: rollbackFile });
      rollback.add(sessionRecord({ uploadId: 'u1' }));
      const part = partRecord(1, 'abc');
      rmSync(rollbackDir, { recursive: true, force: true });
      expectSyncError(() => rollback.recordPart('acme', 'u1', part), 'E_UPLOAD_STATE_FAILED', 500);
      assert.equal(rollback.get('acme', 'u1')?.parts.length, 0);
      expectSyncError(() => rollback.remove('acme', 'u1'), 'E_UPLOAD_STATE_FAILED', 500);
      assert.equal(rollback.get('acme', 'u1')?.uploadId, 'u1');
      expectSyncError(() => rollback.removeAll(['u1']), 'E_UPLOAD_STATE_FAILED', 500);
      assert.equal(rollback.get('acme', 'u1')?.uploadId, 'u1');
    } finally {
      rmSync(rollbackDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('UploadCatalog serializes exclusive tasks per scope and survives rejections', async () => {
  const catalog = new UploadCatalog();
  const order: string[] = [];
  const first = catalog.runExclusive('scope', async () => {
    order.push('first-start');
    await new Promise((resolve) => setTimeout(resolve, 10));
    order.push('first-end');
    return 1;
  });
  const second = catalog.runExclusive('scope', async () => {
    order.push('second-start');
    order.push('second-end');
    return 2;
  });
  const other = catalog.runExclusive('other', async () => {
    order.push('other-start');
    order.push('other-end');
    return 3;
  });
  assert.deepEqual(await Promise.all([first, second, other]), [1, 2, 3]);
  assert.equal(order[0], 'first-start');
  assert.ok(order.indexOf('first-end') < order.indexOf('second-start'));
  assert.ok(order.indexOf('other-start') < order.indexOf('first-end'));

  const failed = catalog.runExclusive('boom', async () => {
    throw new Error('task failed');
  });
  const after = catalog.runExclusive('boom', async () => 'recovered');
  await assert.rejects(failed, /task failed/);
  assert.equal(await after, 'recovered');
  assert.equal(await catalog.runExclusive('boom', async () => 'free'), 'free');
});

test('createUploadSession validates the backend and records lifetime metadata', async () => {
  const backend = new InMemoryStorageBackend();
  const registry = registryFor(backend);
  let clock = 1_700_000_000_000;
  const catalog = new UploadCatalog({ nowMs: () => clock });
  const view = createUploadSession(
    catalog,
    registry,
    'acme',
    { backendId: 'uploads-mem', key: 'objects/a.bin', partCount: 2 },
    5_000,
  );
  assert.equal(view.uploadId, 'u1');
  assert.equal(view.createdAt, new Date(clock).toISOString());
  assert.equal(view.expiresAt, new Date(clock + 5_000).toISOString());
  assert.deepEqual(view.missingParts, [1, 2]);
  assert.equal(view.ready, false);
  assert.equal(view.receivedParts, 0);

  assert.equal(getUploadSession(catalog, 'acme', 'u1').uploadId, 'u1');
  assert.deepEqual(
    listUploadSessions(catalog, 'acme').map((session) => session.uploadId),
    ['u1'],
  );
  assert.deepEqual(listUploadSessions(catalog, 'beta'), []);
  expectSyncError(
    () => getUploadSession(catalog, 'beta', 'u1'),
    'E_NOT_FOUND',
    404,
  );
  expectSyncError(
    () => getUploadSession(catalog, 'acme', 'bad'),
    'E_NOT_FOUND',
    404,
  );
  expectSyncError(
    () => createUploadSession(catalog, registry, 'acme', { backendId: 'ghost', key: 'objects/a' }, 5_000),
    'E_UPLOAD_BACKEND_UNAVAILABLE',
    503,
  );
  expectSyncError(
    () => createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: '' }, 5_000),
    'E_VALIDATION_FAILED',
    400,
  );
  clock += 5_000;
  expectSyncError(() => getUploadSession(catalog, 'acme', 'u1'), 'E_UPLOAD_EXPIRED', 410);
  assert.equal(listUploadSessions(catalog, 'acme').length, 1);

  const fullCatalog = new UploadCatalog();
  for (let index = 1; index <= MAX_STORAGE_UPLOADS; index += 1) {
    fullCatalog.add(sessionRecord({ uploadId: `u${index}` }));
  }
  expectSyncError(
    () =>
      createUploadSession(
        fullCatalog,
        registry,
        'acme',
        { backendId: 'uploads-mem', key: 'objects/a.bin' },
        5_000,
      ),
    'E_UPLOAD_LIMIT',
    409,
  );
});

test('storeUploadPart verifies checksums, dedupes retries and enforces bounds', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new FaultyBackend(inner);
  const registry = registryFor(backend);
  let clock = 1_000_000;
  const catalog = new UploadCatalog({ nowMs: () => clock });
  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/target', partCount: 3 }, 60_000);
  const body = Buffer.from('hello');
  const outcome = await storeUploadPart(
    catalog,
    registry,
    'acme',
    'u1',
    '1',
    body,
    digest(body),
  );
  assert.equal(outcome.stored, true);
  assert.equal(outcome.part.partNumber, 1);
  assert.equal(outcome.view.receivedParts, 1);
  assert.deepEqual(outcome.view.missingParts, [2, 3]);
  assert.equal(await downloadText(backend, uploadStagingKey('u1', 1)), 'hello');

  const uploadsAfterFirst = backend.uploadCalls;
  const duplicate = await storeUploadPart(
    catalog,
    registry,
    'acme',
    'u1',
    '1',
    body,
    digest(body),
  );
  assert.equal(duplicate.stored, false);
  assert.equal(backend.uploadCalls, uploadsAfterFirst);
  const replacement = await storeUploadPart(
    catalog,
    registry,
    'acme',
    'u1',
    '1',
    Buffer.from('world'),
    digest('world'),
  );
  assert.equal(replacement.stored, true);
  assert.equal(replacement.view.parts[0]!.sha256, digest('world'));

  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '0', body, digest(body)),
    'E_VALIDATION_FAILED',
    400,
  );
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '4', body, digest(body)),
    'E_VALIDATION_FAILED',
    400,
  );
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', body, undefined),
    'E_VALIDATION_FAILED',
    400,
  );
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', { not: 'buffer' }, digest(body)),
    'E_VALIDATION_FAILED',
    400,
  );
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', Buffer.alloc(0), digest('')),
    'E_VALIDATION_FAILED',
    400,
  );
  const mismatch = await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', body, HEX_A),
    'E_UPLOAD_CHECKSUM_MISMATCH',
    409,
  );
  assert.equal(mismatch.context?.['actual'], digest(body));
  assert.equal(catalog.get('acme', 'u1')?.parts.length, 1);

  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', Buffer.from('toolarge'), digest('toolarge'), {
      maxPartBytes: 4,
    }),
    'E_UPLOAD_TOO_LARGE',
    413,
  );
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', Buffer.from('abc'), digest('abc'), {
      maxTotalBytes: 6,
    }),
    'E_UPLOAD_TOO_LARGE',
    413,
  );
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u404', '1', body, digest(body)),
    'E_NOT_FOUND',
    404,
  );

  const emptyRegistry = new ObjectStoreRegistry();
  await expectAsyncError(
    storeUploadPart(catalog, emptyRegistry, 'acme', 'u1', '2', body, digest(body)),
    'E_UPLOAD_BACKEND_UNAVAILABLE',
    503,
  );

  backend.failUploadKey = uploadStagingKey('u1', 2);
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', body, digest(body)),
    'E_UPLOAD_WRITE_FAILED',
    502,
  );
  backend.failUploadKey = null;
  backend.throwString = true;
  const rawFailure = await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', body, digest(body)),
    'E_UPLOAD_WRITE_FAILED',
    502,
  );
  assert.match(rawFailure.message, /simulated string failure/);
  backend.throwString = false;

  backend.onUpload = async () => {
    catalog.remove('acme', 'u1');
    backend.onUpload = null;
  };
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '2', body, digest(body)),
    'E_NOT_FOUND',
    404,
  );

  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/declared', bytes: 3 }, 60_000);
  await storeUploadPart(catalog, registry, 'acme', 'u2', '1', Buffer.from('ab'), digest('ab'));
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u2', '2', Buffer.from('cd'), digest('cd')),
    'E_UPLOAD_TOO_LARGE',
    413,
  );
  clock += 60_000;
  await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u2', '1', Buffer.from('ab'), digest('ab')),
    'E_UPLOAD_EXPIRED',
    410,
  );
});

test('completeUploadSession assembles verified parts and enforces preconditions', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new FaultyBackend(inner);
  const registry = registryFor(backend);
  let clock = 5_000_000;
  const catalog = new UploadCatalog({ nowMs: () => clock });
  const part1 = Buffer.from('alpha');
  const part2 = Buffer.from('beta');
  const whole = Buffer.concat([part1, part2]);
  const create = (key: string, extra: Record<string, unknown> = {}): void => {
    createUploadSession(
      catalog,
      registry,
      'acme',
      { backendId: 'uploads-mem', key, partCount: 2, bytes: whole.length, sha256: digest(whole), ifNoneMatch: true, ...extra },
      60_000,
    );
  };

  create('objects/target.bin');
  await storeUploadPart(catalog, registry, 'acme', 'u1', '2', part2, digest(part2));
  assert.deepEqual(
    catalog.get('acme', 'u1')?.parts.map((part) => part.partNumber),
    [2],
  );
  await storeUploadPart(catalog, registry, 'acme', 'u1', '1', part1, digest(part1));
  const completed = await completeUploadSession(catalog, registry, 'acme', 'u1');
  assert.equal(completed.uploadId, 'u1');
  assert.equal(completed.key, 'objects/target.bin');
  assert.equal(completed.bytes, whole.length);
  assert.equal(completed.sha256, digest(whole));
  assert.equal(completed.etag, formatUploadEtag(digest(whole)));
  assert.equal(completed.parts, 2);
  assert.equal(completed.stagedDeleted, true);
  assert.equal(await downloadText(backend, 'objects/target.bin'), 'alphabeta');
  assert.deepEqual(await backend.list('multipart-uploads/u1'), []);
  assert.equal(catalog.get('acme', 'u1'), null);

  create('objects/target.bin', { ifNoneMatch: false, ifMatch: formatUploadEtag(digest(whole)) });
  await storeUploadPart(catalog, registry, 'acme', 'u2', '1', Buffer.from('new'), digest('new'));
  await storeUploadPart(catalog, registry, 'acme', 'u2', '2', Buffer.from('er'), digest('er'));
  createUploadSession(
    catalog,
    registry,
    'acme',
    {
      backendId: 'uploads-mem',
      key: 'objects/target.bin',
      partCount: 2,
      ifMatch: formatUploadEtag(digest(whole)),
    },
    60_000,
  );
  await storeUploadPart(catalog, registry, 'acme', 'u3', '1', Buffer.from('up'), digest('up'));
  await storeUploadPart(catalog, registry, 'acme', 'u3', '2', Buffer.from('d2'), digest('d2'));
  const updated = await completeUploadSession(catalog, registry, 'acme', 'u3');
  assert.equal(updated.etag, formatUploadEtag(digest('upd2')));
  assert.equal(await downloadText(backend, 'objects/target.bin'), 'upd2');

  createUploadSession(
    catalog,
    registry,
    'acme',
    { backendId: 'uploads-mem', key: 'objects/target.bin', partCount: 1, ifMatch: formatUploadEtag(digest(whole)) },
    60_000,
  );
  await storeUploadPart(catalog, registry, 'acme', 'u4', '1', Buffer.from('x'), digest('x'));
  const stale = await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', 'u4'),
    'E_PRECONDITION_FAILED',
    412,
  );
  assert.equal(stale.context?.['currentEtag'], formatUploadEtag(digest('upd2')));
  assert.equal(await downloadText(backend, 'objects/target.bin'), 'upd2');
  assert.equal(catalog.get('acme', 'u4')?.parts.length, 1);

  createUploadSession(
    catalog,
    registry,
    'acme',
    { backendId: 'uploads-mem', key: 'objects/absent.bin', partCount: 1, ifMatch: formatUploadEtag(digest('x')) },
    60_000,
  );
  await storeUploadPart(catalog, registry, 'acme', 'u5', '1', Buffer.from('x'), digest('x'));
  const missingTarget = await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', 'u5'),
    'E_PRECONDITION_FAILED',
    412,
  );
  assert.equal(missingTarget.context?.['currentEtag'], null);

  createUploadSession(
    catalog,
    registry,
    'acme',
    { backendId: 'uploads-mem', key: 'objects/target.bin', partCount: 1, ifNoneMatch: true },
    60_000,
  );
  await storeUploadPart(catalog, registry, 'acme', 'u6', '1', Buffer.from('y'), digest('y'));
  const exists = await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', 'u6'),
    'E_PRECONDITION_FAILED',
    412,
  );
  assert.equal(exists.context?.['currentEtag'], formatUploadEtag(digest('upd2')));
  assert.equal(await downloadText(backend, 'objects/target.bin'), 'upd2');

  createUploadSession(
    catalog,
    registry,
    'acme',
    { backendId: 'uploads-mem', key: 'objects/race.bin', partCount: 1, ifNoneMatch: true },
    60_000,
  );
  createUploadSession(
    catalog,
    registry,
    'acme',
    { backendId: 'uploads-mem', key: 'objects/race.bin', partCount: 1, ifNoneMatch: true },
    60_000,
  );
  await storeUploadPart(catalog, registry, 'acme', 'u7', '1', Buffer.from('r1'), digest('r1'));
  await storeUploadPart(catalog, registry, 'acme', 'u8', '1', Buffer.from('r2'), digest('r2'));
  const outcomes = await Promise.allSettled([
    completeUploadSession(catalog, registry, 'acme', 'u7'),
    completeUploadSession(catalog, registry, 'acme', 'u8'),
  ]);
  const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
  const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  const failure = (rejected[0] as PromiseRejectedResult).reason as unknown;
  assert.ok(failure instanceof NovaError);
  assert.equal(failure.code, 'E_PRECONDITION_FAILED');
  const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof completeUploadSession>>>).value;
  assert.equal(await downloadText(backend, 'objects/race.bin'), winner.sha256 === digest('r1') ? 'r1' : 'r2');
});

test('completeUploadSession rejects incomplete, corrupt, missing and failing inputs', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new FaultyBackend(inner);
  const registry = registryFor(backend);
  const catalog = new UploadCatalog({ nowMs: () => 10_000_000 });
  const body = Buffer.from('payload');
  const start = (key: string, extra: Record<string, unknown> = {}): string => {
    const view = createUploadSession(
      catalog,
      registry,
      'acme',
      { backendId: 'uploads-mem', key, partCount: 1, ...extra },
      60_000,
    );
    return view.uploadId;
  };

  const emptyId = start('objects/empty.bin', { partCount: null });
  const empty = await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', emptyId),
    'E_UPLOAD_INCOMPLETE',
    409,
  );
  assert.deepEqual(empty.context?.['missingParts'], [1]);
  const partialId = start('objects/partial.bin', { partCount: 3 });
  await storeUploadPart(catalog, registry, 'acme', partialId, '1', body, digest(body));
  const partial = await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', partialId),
    'E_UPLOAD_INCOMPLETE',
    409,
  );
  assert.deepEqual(partial.context?.['missingParts'], [2, 3]);
  const gapId = start('objects/gap.bin', { partCount: null });
  await storeUploadPart(catalog, registry, 'acme', gapId, '2', body, digest(body));
  const gap = await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', gapId),
    'E_UPLOAD_INCOMPLETE',
    409,
  );
  assert.deepEqual(gap.context?.['missingParts'], [1]);

  const tamperedId = start('objects/tampered.bin');
  await storeUploadPart(catalog, registry, 'acme', tamperedId, '1', body, digest(body));
  const dir = mkdtempSync(join(tmpdir(), 'novadb-upload-tamper-'));
  try {
    const replacement = join(dir, 'replacement.bin');
    writeFileSync(replacement, Buffer.from('PAYLOAD'));
    await inner.upload(replacement, uploadStagingKey(tamperedId, 1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', tamperedId),
    'E_UPLOAD_CHECKSUM_MISMATCH',
    409,
  );
  const shortDir = mkdtempSync(join(tmpdir(), 'novadb-upload-short-'));
  try {
    const replacement = join(shortDir, 'short.bin');
    writeFileSync(replacement, Buffer.from('PAY'));
    await inner.upload(replacement, uploadStagingKey(tamperedId, 1));
  } finally {
    rmSync(shortDir, { recursive: true, force: true });
  }
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', tamperedId),
    'E_UPLOAD_CHECKSUM_MISMATCH',
    409,
  );

  const missingId = start('objects/missing-staged.bin');
  await storeUploadPart(catalog, registry, 'acme', missingId, '1', body, digest(body));
  await inner.delete(uploadStagingKey(missingId, 1));
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', missingId),
    'E_UPLOAD_READ_FAILED',
    502,
  );

  const bytesId = start('objects/bytes.bin', { partCount: 1, bytes: 20 });
  await storeUploadPart(catalog, registry, 'acme', bytesId, '1', body, digest(body));
  const byteMismatch = await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', bytesId),
    'E_UPLOAD_CHECKSUM_MISMATCH',
    409,
  );
  assert.equal(byteMismatch.context?.['expectedBytes'], 20);
  assert.equal(byteMismatch.context?.['actualBytes'], body.length);

  const shaId = start('objects/sha.bin', { partCount: 1, sha256: HEX_A });
  await storeUploadPart(catalog, registry, 'acme', shaId, '1', body, digest(body));
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', shaId),
    'E_UPLOAD_CHECKSUM_MISMATCH',
    409,
  );

  const downloadId = start('objects/download-fail.bin');
  await storeUploadPart(catalog, registry, 'acme', downloadId, '1', body, digest(body));
  backend.failDownloadKey = uploadStagingKey(downloadId, 1);
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', downloadId),
    'E_UPLOAD_READ_FAILED',
    502,
  );
  backend.failDownloadKey = null;

  const listId = start('objects/list-fail.bin');
  await storeUploadPart(catalog, registry, 'acme', listId, '1', body, digest(body));
  backend.failList = true;
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', listId),
    'E_UPLOAD_READ_FAILED',
    502,
  );
  backend.failList = false;

  const seedDir = mkdtempSync(join(tmpdir(), 'novadb-upload-seed-'));
  try {
    const seedPath = join(seedDir, 'seed.bin');
    writeFileSync(seedPath, 'existing');
    await inner.upload(seedPath, 'objects/existing.bin');
  } finally {
    rmSync(seedDir, { recursive: true, force: true });
  }
  const existingId = start('objects/existing.bin', { partCount: 1, ifMatch: formatUploadEtag(digest('existing')) });
  await storeUploadPart(catalog, registry, 'acme', existingId, '1', body, digest(body));
  backend.failDownloadKey = 'objects/existing.bin';
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', existingId),
    'E_UPLOAD_READ_FAILED',
    502,
  );
  backend.failDownloadKey = null;

  const writeFailId = start('objects/write-fail.bin');
  await storeUploadPart(catalog, registry, 'acme', writeFailId, '1', body, digest(body));
  backend.failUploadKey = 'objects/write-fail.bin';
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', writeFailId),
    'E_UPLOAD_WRITE_FAILED',
    502,
  );
  backend.failUploadKey = null;
  assert.equal(catalog.get('acme', writeFailId)?.parts.length, 1);

  const deleteFailId = start('objects/delete-fail.bin');
  await storeUploadPart(catalog, registry, 'acme', deleteFailId, '1', body, digest(body));
  backend.failDeleteKey = uploadStagingKey(deleteFailId, 1);
  const tolerated = await completeUploadSession(catalog, registry, 'acme', deleteFailId);
  assert.equal(tolerated.stagedDeleted, false);
  backend.failDeleteKey = null;

  await expectAsyncError(
    completeUploadSession(catalog, new ObjectStoreRegistry(), 'acme', writeFailId),
    'E_UPLOAD_BACKEND_UNAVAILABLE',
    503,
  );
  await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', 'u999'),
    'E_NOT_FOUND',
    404,
  );

  let clock = 10_000_000;
  const expiring = new UploadCatalog({ nowMs: () => clock });
  createUploadSession(expiring, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/exp.bin' }, 1_000);
  clock += 1_001;
  await expectAsyncError(
    completeUploadSession(expiring, registry, 'acme', 'u1'),
    'E_UPLOAD_EXPIRED',
    410,
  );
});

test('abortUploadSession and recycleUploadSessions clean staging and report failures', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new FaultyBackend(inner);
  const registry = registryFor(backend);
  let clock = 20_000_000;
  const catalog = new UploadCatalog({ nowMs: () => clock });
  const body = Buffer.from('abcd');

  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/a.bin' }, 1_000);
  await storeUploadPart(catalog, registry, 'acme', 'u1', '1', body, digest(body));
  const aborted = await abortUploadSession(catalog, registry, 'acme', 'u1');
  assert.deepEqual(aborted, { uploadId: 'u1', aborted: true, removedParts: 1 });
  assert.deepEqual(await backend.list('multipart-uploads/u1'), []);
  assert.equal(catalog.get('acme', 'u1'), null);
  await expectAsyncError(abortUploadSession(catalog, registry, 'acme', 'u1'), 'E_NOT_FOUND', 404);
  await expectAsyncError(abortUploadSession(catalog, registry, 'beta', 'u1'), 'E_NOT_FOUND', 404);

  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/empty.bin' }, 1_000);
  const emptyAbort = await abortUploadSession(catalog, registry, 'acme', 'u2');
  assert.equal(emptyAbort.removedParts, 0);

  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/fail.bin' }, 1_000);
  await storeUploadPart(catalog, registry, 'acme', 'u3', '1', body, digest(body));
  backend.failDeleteKey = uploadStagingKey('u3', 1);
  const cleanup = await expectAsyncError(
    abortUploadSession(catalog, registry, 'acme', 'u3'),
    'E_UPLOAD_CLEANUP_FAILED',
    502,
  );
  assert.deepEqual(cleanup.context?.['failedKeys'], [uploadStagingKey('u3', 1)]);
  assert.ok(catalog.get('acme', 'u3') !== null);
  await expectAsyncError(
    abortUploadSession(catalog, new ObjectStoreRegistry(), 'acme', 'u3'),
    'E_UPLOAD_BACKEND_UNAVAILABLE',
    503,
  );
  backend.failDeleteKey = null;
  const retriedAbort = await abortUploadSession(catalog, registry, 'acme', 'u3');
  assert.equal(retriedAbort.removedParts, 1);

  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/r1.bin' }, 1_000);
  await storeUploadPart(catalog, registry, 'acme', 'u4', '1', body, digest(body));
  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/r2.bin' }, 1_000);
  createUploadSession(catalog, registry, 'beta', { backendId: 'uploads-mem', key: 'objects/r3.bin' }, 1_000);
  await storeUploadPart(catalog, registry, 'beta', 'u6', '1', body, digest(body));
  const beforeExpiry = await recycleUploadSessions(catalog, registry, 'acme');
  assert.deepEqual(beforeExpiry, { recycled: [], failed: [] });
  clock += 1_001;
  const expiredAbort = await abortUploadSession(catalog, registry, 'acme', 'u5');
  assert.equal(expiredAbort.aborted, true);
  const recycled = await recycleUploadSessions(catalog, registry, 'acme');
  assert.deepEqual(recycled.recycled, ['u4']);
  assert.deepEqual(recycled.failed, []);
  assert.deepEqual(await backend.list('multipart-uploads/u4'), []);
  assert.equal(catalog.get('acme', 'u4'), null);
  assert.ok(catalog.get('beta', 'u6') !== null);
  assert.equal((await backend.list('multipart-uploads/u6')).length, 1);

  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/r4.bin' }, 1_000);
  await storeUploadPart(catalog, registry, 'acme', 'u7', '1', body, digest(body));
  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/r5.bin' }, 1_000);
  await storeUploadPart(catalog, registry, 'acme', 'u8', '1', body, digest(body));
  clock += 1_001;
  backend.failDeleteKey = uploadStagingKey('u7', 1);
  const failedRecycle = await recycleUploadSessions(catalog, registry, 'acme');
  assert.deepEqual(failedRecycle.recycled, ['u8']);
  assert.equal(failedRecycle.failed.length, 1);
  assert.equal(failedRecycle.failed[0]!.uploadId, 'u7');
  assert.equal(failedRecycle.failed[0]!.code, 'E_UPLOAD_CLEANUP_FAILED');
  assert.ok(catalog.get('acme', 'u7') !== null);
  backend.failDeleteKey = null;
  const retriedRecycle = await recycleUploadSessions(catalog, registry, 'acme');
  assert.deepEqual(retriedRecycle.recycled, ['u7']);
  assert.deepEqual(retriedRecycle.failed, []);

  createUploadSession(catalog, registry, 'acme', { backendId: 'uploads-mem', key: 'objects/r6.bin' }, 1_000);
  clock += 1_001;
  const missingBackend = await recycleUploadSessions(catalog, new ObjectStoreRegistry(), 'acme');
  assert.deepEqual(missingBackend.recycled, []);
  assert.equal(missingBackend.failed.length, 1);
  assert.equal(missingBackend.failed[0]!.code, 'E_UPLOAD_BACKEND_UNAVAILABLE');
  assert.ok(catalog.get('acme', 'u9') !== null);
});

test('storeUploadPart and completeUploadSession honour cancellation signals', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new FaultyBackend(inner);
  const registry = registryFor(backend);
  const catalog = new UploadCatalog({ nowMs: () => 7_000_000 });
  const body = Buffer.from('cancel-body');

  createUploadSession(
    catalog,
    registry,
    'acme',
    { backendId: 'uploads-mem', key: 'objects/cancel-part.bin', partCount: 1 },
    60_000,
  );
  const pre = new AbortController();
  pre.abort();
  const preAborted = await expectAsyncError(
    storeUploadPart(catalog, registry, 'acme', 'u1', '1', body, digest(body), undefined, pre.signal),
    'E_UPLOAD_WRITE_FAILED',
    502,
  );
  assert.match(preAborted.message, /upload part 1 cancelled/);
  assert.equal(backend.uploadCalls, 0);
  assert.deepEqual(catalog.get('acme', 'u1')?.parts, []);

  let notifyStarted!: () => void;
  const uploadStarted = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  backend.onUpload = (_key, signal) => {
    notifyStarted();
    return new Promise<void>((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => reject(createStorageAbortError('faulty part upload')),
        { once: true },
      );
    });
  };
  const inFlight = new AbortController();
  const pending = storeUploadPart(
    catalog,
    registry,
    'acme',
    'u1',
    '1',
    body,
    digest(body),
    undefined,
    inFlight.signal,
  );
  await uploadStarted;
  inFlight.abort();
  const interrupted = await expectAsyncError(pending, 'E_UPLOAD_WRITE_FAILED', 502);
  assert.match(interrupted.message, /upload part 1 cancelled/);
  assert.deepEqual(catalog.get('acme', 'u1')?.parts, []);
  backend.onUpload = null;

  createUploadSession(
    catalog,
    registry,
    'acme',
    { backendId: 'uploads-mem', key: 'objects/cancel-complete.bin', partCount: 1 },
    60_000,
  );
  await storeUploadPart(catalog, registry, 'acme', 'u2', '1', body, digest(body));
  const preComplete = new AbortController();
  preComplete.abort();
  const preCompleteError = await expectAsyncError(
    completeUploadSession(catalog, registry, 'acme', 'u2', preComplete.signal),
    'E_UPLOAD_WRITE_FAILED',
    502,
  );
  assert.match(preCompleteError.message, /upload u2 cancelled before completion/);
  assert.equal(catalog.get('acme', 'u2')?.parts.length, 1);

  let notifyComplete!: () => void;
  const completeStarted = new Promise<void>((resolve) => {
    notifyComplete = resolve;
  });
  backend.onUpload = (_key, signal) => {
    notifyComplete();
    return new Promise<void>((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => reject(createStorageAbortError('faulty final write')),
        { once: true },
      );
    });
  };
  const completeAbort = new AbortController();
  const pendingComplete = completeUploadSession(catalog, registry, 'acme', 'u2', completeAbort.signal);
  await completeStarted;
  completeAbort.abort();
  const completeError = await expectAsyncError(pendingComplete, 'E_UPLOAD_WRITE_FAILED', 502);
  assert.match(completeError.message, /upload u2 cancelled during final write/);
  backend.onUpload = null;
  assert.equal(catalog.get('acme', 'u2')?.parts.length, 1);
  assert.deepEqual(await inner.list('objects/cancel-complete.bin'), []);
});
