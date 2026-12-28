import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_SNAPSHOT_COMPRESSION,
  DEFAULT_SNAPSHOT_ENCRYPTION,
  SNAPSHOT_AES_IV_BYTES,
  SNAPSHOT_AES_KEY_BYTES,
  SNAPSHOT_AES_TAG_BYTES,
  SNAPSHOT_CODEC_MAX_DOCUMENT_BYTES,
  decodeSnapshotChunk,
  encodeSnapshotChunk,
  isSnapshotCodecIv,
  isSnapshotCodecTag,
  isSnapshotCompression,
  isSnapshotEncryption,
  parseSnapshotCodecOptions,
  type SnapshotChunkDecodeContext,
  type SnapshotCodec,
} from '../src/http/storage-snapshot-codec.ts';

const KEY_BASE64 = Buffer.alloc(SNAPSHOT_AES_KEY_BYTES, 7).toString('base64');
const OTHER_KEY_BASE64 = Buffer.alloc(SNAPSHOT_AES_KEY_BYTES, 9).toString('base64');

function codec(
  compression: 'identity' | 'gzip',
  encryption: 'none' | 'aes-256-gcm',
): SnapshotCodec {
  return parseSnapshotCodecOptions({
    compression,
    encryption,
    ...(encryption === 'aes-256-gcm' ? { encryptionKey: KEY_BASE64 } : {}),
  });
}

function code(expected: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === expected;
}

test('snapshot codec options default to identity compression without encryption', () => {
  for (const input of [undefined, {}]) {
    const parsed = parseSnapshotCodecOptions(input);
    assert.deepEqual(parsed, {
      compression: DEFAULT_SNAPSHOT_COMPRESSION,
      encryption: DEFAULT_SNAPSHOT_ENCRYPTION,
      encryptionKey: null,
    });
    assert.ok(Object.isFrozen(parsed));
  }
  assert.equal(DEFAULT_SNAPSHOT_COMPRESSION, 'identity');
  assert.equal(DEFAULT_SNAPSHOT_ENCRYPTION, 'none');
  const gzipOnly = parseSnapshotCodecOptions({ compression: 'gzip' });
  assert.deepEqual(gzipOnly, { compression: 'gzip', encryption: 'none', encryptionKey: null });
  const encrypted = parseSnapshotCodecOptions({
    compression: 'gzip',
    encryption: 'aes-256-gcm',
    encryptionKey: KEY_BASE64,
  });
  assert.equal(encrypted.compression, 'gzip');
  assert.equal(encrypted.encryption, 'aes-256-gcm');
  assert.ok(encrypted.encryptionKey instanceof Buffer);
  assert.equal(encrypted.encryptionKey.length, SNAPSHOT_AES_KEY_BYTES);
  assert.ok(Object.isFrozen(encrypted));
});

test('snapshot codec options reject malformed values and mismatched keys', () => {
  for (const input of [null, [], 'gzip', 4, true]) {
    assert.throws(() => parseSnapshotCodecOptions(input), ConfigError);
  }
  assert.throws(
    () => parseSnapshotCodecOptions({ unknown: true }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'snapshotCodec.unknown',
  );
  assert.throws(
    () => parseSnapshotCodecOptions({ compression: 'br' }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'snapshotCodec.compression',
  );
  assert.throws(
    () => parseSnapshotCodecOptions({ compression: 1 }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'snapshotCodec.compression',
  );
  assert.throws(
    () => parseSnapshotCodecOptions({ encryption: 'chacha20' }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'snapshotCodec.encryption',
  );
  assert.throws(
    () => parseSnapshotCodecOptions({ encryption: null }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'snapshotCodec.encryption',
  );
  assert.throws(
    () => parseSnapshotCodecOptions({ encryption: 'none', encryptionKey: KEY_BASE64 }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'snapshotCodec.encryptionKey',
  );
  assert.throws(
    () => parseSnapshotCodecOptions({ encryption: 'aes-256-gcm' }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'snapshotCodec.encryptionKey',
  );
  for (const encryptionKey of [
    42,
    '',
    Buffer.alloc(31, 1).toString('base64'),
    Buffer.alloc(33, 1).toString('base64'),
    `${KEY_BASE64.slice(0, 43)}A`,
    ` ${KEY_BASE64}`,
  ]) {
    assert.throws(
      () =>
        parseSnapshotCodecOptions({
          encryption: 'aes-256-gcm',
          encryptionKey,
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'snapshotCodec.encryptionKey',
    );
  }
});

test('snapshot codec value guards accept only documented spellings', () => {
  assert.equal(isSnapshotCompression('identity'), true);
  assert.equal(isSnapshotCompression('gzip'), true);
  assert.equal(isSnapshotCompression('br'), false);
  assert.equal(isSnapshotCompression(1), false);
  assert.equal(isSnapshotEncryption('none'), true);
  assert.equal(isSnapshotEncryption('aes-256-gcm'), true);
  assert.equal(isSnapshotEncryption('aes'), false);
  assert.equal(isSnapshotEncryption(null), false);
  assert.equal(isSnapshotCodecIv(Buffer.alloc(SNAPSHOT_AES_IV_BYTES, 1).toString('base64')), true);
  assert.equal(isSnapshotCodecIv('short'), false);
  assert.equal(isSnapshotCodecIv(3), false);
  assert.equal(
    isSnapshotCodecTag(Buffer.alloc(SNAPSHOT_AES_TAG_BYTES, 1).toString('base64')),
    true,
  );
  assert.equal(isSnapshotCodecTag('short'), false);
  assert.equal(isSnapshotCodecTag(null), false);
});

test('identity chunks round-trip unchanged without codec metadata', () => {
  const plain = Buffer.from('{"entries":[]}', 'utf8');
  const encoded = encodeSnapshotChunk(plain, codec('identity', 'none'), 's1', 0);
  assert.deepEqual(encoded.data, plain);
  assert.equal(encoded.iv, null);
  assert.equal(encoded.tag, null);
  assert.ok(Object.isFrozen(encoded));
  const decoded = decodeSnapshotChunk(encoded.data, {
    snapshotId: 's1',
    index: 0,
    compression: 'identity',
    encryption: 'none',
    encryptionKey: null,
  });
  assert.deepEqual(decoded, plain);
});

test('gzip chunks shrink repetitive documents and reject corrupt payloads', () => {
  const plain = Buffer.from('{"entries":[{"value":{"text":"nova"}}]}'.repeat(400), 'utf8');
  const gzipCodec = codec('gzip', 'none');
  const encoded = encodeSnapshotChunk(plain, gzipCodec, 's1', 1);
  assert.equal(encoded.iv, null);
  assert.equal(encoded.tag, null);
  assert.ok(encoded.data.length < plain.length);
  const context: SnapshotChunkDecodeContext = {
    snapshotId: 's1',
    index: 1,
    compression: 'gzip',
    encryption: 'none',
    encryptionKey: null,
  };
  assert.deepEqual(decodeSnapshotChunk(encoded.data, context), plain);
  assert.throws(
    () => decodeSnapshotChunk(Buffer.from('not gzip', 'utf8'), context),
    code('E_SNAPSHOT_CORRUPT'),
  );
  const oversized = gzipSync(Buffer.alloc(SNAPSHOT_CODEC_MAX_DOCUMENT_BYTES + 1, 0));
  assert.throws(
    () => decodeSnapshotChunk(oversized, context),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_SNAPSHOT_CORRUPT' &&
      error.context?.['chunk'] === 1,
  );
});

test('encrypted chunks use per-chunk IVs and decode only with the same key', () => {
  const plain = Buffer.from('{"entries":[1,2,3]}', 'utf8');
  const encryptedCodec = codec('identity', 'aes-256-gcm');
  const first = encodeSnapshotChunk(plain, encryptedCodec, 's1', 0);
  const second = encodeSnapshotChunk(plain, encryptedCodec, 's1', 0);
  assert.notEqual(first.iv, null);
  assert.notEqual(first.tag, null);
  assert.notEqual(first.iv, second.iv);
  assert.notDeepEqual(first.data, plain);
  assert.ok(isSnapshotCodecIv(first.iv));
  assert.ok(isSnapshotCodecTag(first.tag));
  const context: SnapshotChunkDecodeContext = {
    snapshotId: 's1',
    index: 0,
    compression: 'identity',
    encryption: 'aes-256-gcm',
    iv: first.iv,
    tag: first.tag,
    encryptionKey: Buffer.from(KEY_BASE64, 'base64'),
  };
  assert.deepEqual(decodeSnapshotChunk(first.data, context), plain);
  assert.throws(
    () => decodeSnapshotChunk(first.data, { ...context, encryptionKey: null }),
    code('E_SNAPSHOT_KEY_UNAVAILABLE'),
  );
  assert.throws(
    () =>
      decodeSnapshotChunk(first.data, {
        ...context,
        encryptionKey: Buffer.from(OTHER_KEY_BASE64, 'base64'),
      }),
    code('E_SNAPSHOT_CORRUPT'),
  );
  const tampered = Buffer.from(first.data);
  tampered[0] = (tampered[0] ?? 0) ^ 0xff;
  assert.throws(
    () => decodeSnapshotChunk(tampered, context),
    code('E_SNAPSHOT_CORRUPT'),
  );
});

test('encrypted gzip chunks decode after authentication and reject metadata gaps', () => {
  const plain = Buffer.from('{"table":{"name":"orders"}}'.repeat(200), 'utf8');
  const encryptedCodec = codec('gzip', 'aes-256-gcm');
  const encoded = encodeSnapshotChunk(plain, encryptedCodec, 's9', 3);
  const context: SnapshotChunkDecodeContext = {
    snapshotId: 's9',
    index: 3,
    compression: 'gzip',
    encryption: 'aes-256-gcm',
    iv: encoded.iv,
    tag: encoded.tag,
    encryptionKey: encryptedCodec.encryptionKey,
  };
  assert.deepEqual(decodeSnapshotChunk(encoded.data, context), plain);
  assert.throws(
    () => decodeSnapshotChunk(encoded.data, { ...context, iv: null }),
    code('E_SNAPSHOT_CORRUPT'),
  );
  assert.throws(
    () => decodeSnapshotChunk(encoded.data, { ...context, iv: 'not-an-iv' }),
    code('E_SNAPSHOT_CORRUPT'),
  );
  const missingTag: SnapshotChunkDecodeContext = {
    snapshotId: context.snapshotId,
    index: context.index,
    compression: context.compression,
    encryption: context.encryption,
    iv: context.iv ?? null,
    encryptionKey: context.encryptionKey,
  };
  assert.throws(
    () => decodeSnapshotChunk(encoded.data, missingTag),
    code('E_SNAPSHOT_CORRUPT'),
  );
  assert.throws(
    () => decodeSnapshotChunk(encoded.data, { ...context, tag: 'not-a-tag' }),
    code('E_SNAPSHOT_CORRUPT'),
  );
});

test('encrypted chunks bind snapshot identity and chunk index as additional data', () => {
  const plain = Buffer.from('{"entries":[]}', 'utf8');
  const encryptedCodec = codec('identity', 'aes-256-gcm');
  const encoded = encodeSnapshotChunk(plain, encryptedCodec, 's1', 0);
  const context: SnapshotChunkDecodeContext = {
    snapshotId: 's1',
    index: 0,
    compression: 'identity',
    encryption: 'aes-256-gcm',
    iv: encoded.iv,
    tag: encoded.tag,
    encryptionKey: encryptedCodec.encryptionKey,
  };
  assert.throws(
    () => decodeSnapshotChunk(encoded.data, { ...context, snapshotId: 's2' }),
    code('E_SNAPSHOT_CORRUPT'),
  );
  assert.throws(
    () => decodeSnapshotChunk(encoded.data, { ...context, index: 1 }),
    code('E_SNAPSHOT_CORRUPT'),
  );
});
