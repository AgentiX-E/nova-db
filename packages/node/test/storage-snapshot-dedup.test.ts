import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_SNAPSHOT_CHUNKING,
  SNAPSHOT_CDC_MAX_CHUNK_BYTES,
  SNAPSHOT_CDC_MIN_CHUNK_BYTES,
  SNAPSHOT_CHUNKING_VALUES,
  SNAPSHOT_CONTENT_KEY_PREFIX,
  chunkSnapshotDocument,
  isSnapshotChunking,
  parseObjectStoreLocation,
  snapshotChunkReferenceKey,
  snapshotContentKey,
} from '../src/index.ts';

function pseudoRandomBytes(length: number, seed = 0x12345678): Buffer {
  const data = Buffer.alloc(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    data[index] = (state >>> 24) & 0xff;
  }
  return data;
}

test('snapshot chunking values and guards cover the closed set', () => {
  assert.deepEqual(SNAPSHOT_CHUNKING_VALUES, ['fixed', 'cdc']);
  assert.equal(DEFAULT_SNAPSHOT_CHUNKING, 'cdc');
  assert.equal(isSnapshotChunking('fixed'), true);
  assert.equal(isSnapshotChunking('cdc'), true);
  for (const rejected of ['content', 'CDC', '', null, undefined, 7, {}]) {
    assert.equal(isSnapshotChunking(rejected), false);
  }
  assert.ok(SNAPSHOT_CDC_MIN_CHUNK_BYTES < SNAPSHOT_CDC_MAX_CHUNK_BYTES);
  assert.equal(SNAPSHOT_CONTENT_KEY_PREFIX, 'objects');
});

test('content-defined chunking is deterministic, bounded and concatenation preserving', () => {
  const empty = chunkSnapshotDocument(Buffer.alloc(0));
  assert.equal(empty.length, 1);
  assert.equal(empty[0]!.length, 0);

  const small = Buffer.from('short snapshot document');
  const smallChunks = chunkSnapshotDocument(small);
  assert.equal(smallChunks.length, 1);
  assert.deepEqual(smallChunks[0], small);

  const exactMin = Buffer.alloc(SNAPSHOT_CDC_MIN_CHUNK_BYTES, 7);
  const exactChunks = chunkSnapshotDocument(exactMin);
  assert.equal(exactChunks.length, 1);
  assert.equal(exactChunks[0]!.length, SNAPSHOT_CDC_MIN_CHUNK_BYTES);

  for (const length of [20_000, 150_000, 600_000]) {
    const data = pseudoRandomBytes(length, length + 17);
    const chunks = chunkSnapshotDocument(data);
    assert.deepEqual(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))), data);
    assert.ok(chunks.length > 1, `expected multiple chunks for ${length} bytes`);
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]!;
      assert.ok(chunk.length <= SNAPSHOT_CDC_MAX_CHUNK_BYTES);
      if (index < chunks.length - 1) {
        assert.ok(chunk.length >= SNAPSHOT_CDC_MIN_CHUNK_BYTES);
      }
    }
    const repeated = chunkSnapshotDocument(data);
    assert.deepEqual(
      repeated.map((chunk) => chunk.length),
      chunks.map((chunk) => chunk.length),
    );
  }

  const uncompressible = pseudoRandomBytes(260_000, 99);
  const zeroRuns = Buffer.concat([Buffer.alloc(140_000, 0), pseudoRandomBytes(20_000, 5)]);
  for (const data of [uncompressible, zeroRuns]) {
    const chunks = chunkSnapshotDocument(data);
    assert.deepEqual(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))), data);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= SNAPSHOT_CDC_MAX_CHUNK_BYTES);
    }
  }
});

test('content-defined chunking keeps unchanged chunks after a local edit', () => {
  const original = pseudoRandomBytes(300_000, 4242);
  const before = chunkSnapshotDocument(original);
  const edited = Buffer.from(original);
  edited.writeUInt32BE(0xdeadbeef, 120_000);
  const after = chunkSnapshotDocument(edited);
  const known = new Set(before.map((chunk) => chunk.toString('base64')));
  let shared = 0;
  for (const chunk of after) {
    if (known.has(chunk.toString('base64'))) shared += 1;
  }
  assert.ok(shared >= Math.max(2, after.length - 2));
  assert.ok(shared >= Math.floor(before.length * 0.5));
});

test('content-addressed keys derive from the archive prefix and reference identity', () => {
  const digest = 'c'.repeat(64);
  const prefixed = parseObjectStoreLocation('s3://novadb-archive/snapshots?region=us-east-1');
  assert.equal(snapshotContentKey(prefixed, digest), `snapshots/objects/${digest}`);
  const bare = parseObjectStoreLocation('s3://bucket');
  assert.equal(snapshotContentKey(bare, digest), `objects/${digest}`);
  const file = parseObjectStoreLocation('file:///var/lib/novadb/archive');
  assert.equal(snapshotContentKey(file, digest), `var/lib/novadb/archive/objects/${digest}`);

  for (const bad of ['', 'xyz', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)]) {
    assert.throws(
      () => snapshotContentKey(prefixed, bad),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VALIDATION_FAILED' &&
        error.message.includes('sha256'),
    );
  }
  assert.equal(snapshotChunkReferenceKey('aws-s3', 'k'), 'aws-s3\u0000k');
});
