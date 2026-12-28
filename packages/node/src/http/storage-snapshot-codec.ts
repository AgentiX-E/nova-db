/**
 * Snapshot chunk codec: optional gzip compression and application-layer
 * AES-256-GCM encryption for archive snapshot chunks.
 *
 * Encoding is applied per chunk, in the order compress then encrypt. The
 * descriptor records the chunked codec choice and, for encrypted chunks, the
 * per-chunk IV and authentication tag; the encryption key itself never leaves
 * the server configuration. Every encrypted chunk binds its snapshot id and
 * chunk index as additional authenticated data so chunks cannot be swapped
 * between snapshots or positions.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ConfigError, NovaError } from '../errors.ts';

/** Accepted snapshot chunk compression algorithms. */
export const SNAPSHOT_COMPRESSION_VALUES = Object.freeze(['identity', 'gzip'] as const);

/** Accepted snapshot chunk encryption schemes. */
export const SNAPSHOT_ENCRYPTION_VALUES = Object.freeze(['none', 'aes-256-gcm'] as const);

/** Compression applied to snapshot chunks unless configured otherwise. */
export const DEFAULT_SNAPSHOT_COMPRESSION = 'identity';

/** Encryption applied to snapshot chunks unless configured otherwise. */
export const DEFAULT_SNAPSHOT_ENCRYPTION = 'none';

/** Required AES-256-GCM key length in bytes. */
export const SNAPSHOT_AES_KEY_BYTES = 32;

/** Required AES-256-GCM initialization vector length in bytes. */
export const SNAPSHOT_AES_IV_BYTES = 12;

/** Required AES-256-GCM authentication tag length in bytes. */
export const SNAPSHOT_AES_TAG_BYTES = 16;

/** Compression level used for gzip snapshot chunks. */
export const SNAPSHOT_GZIP_LEVEL = 6;

/** Upper bound on one decoded snapshot document, in bytes (64 MiB). */
export const SNAPSHOT_CODEC_MAX_DOCUMENT_BYTES = 67_108_864;

/** Canonical base64 encoding of a 32-byte AES key. */
export const SNAPSHOT_CODEC_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

/** Canonical base64 encoding of a 12-byte AES-GCM IV. */
export const SNAPSHOT_CODEC_IV_PATTERN = /^[A-Za-z0-9+/]{16}$/;

/** Canonical base64 encoding of a 16-byte AES-GCM authentication tag. */
export const SNAPSHOT_CODEC_TAG_PATTERN = /^[A-Za-z0-9+/]{22}==$/;

const CODEC_OPTION_KEYS = new Set(['compression', 'encryption', 'encryptionKey']);

/** Compression algorithm used for snapshot chunks. */
export type SnapshotCompression = (typeof SNAPSHOT_COMPRESSION_VALUES)[number];

/** Encryption scheme used for snapshot chunks. */
export type SnapshotEncryption = (typeof SNAPSHOT_ENCRYPTION_VALUES)[number];

/** Caller-provided snapshot chunk codec configuration. */
export interface SnapshotCodecOptions {
  readonly compression?: SnapshotCompression;
  readonly encryption?: SnapshotEncryption;
  readonly encryptionKey?: string;
}

/** Validated snapshot chunk codec with the decoded key retained in memory only. */
export type SnapshotCodec =
  | {
      readonly compression: SnapshotCompression;
      readonly encryption: 'none';
      readonly encryptionKey: null;
    }
  | {
      readonly compression: SnapshotCompression;
      readonly encryption: 'aes-256-gcm';
      readonly encryptionKey: Buffer;
    };

/** Output of encoding one snapshot chunk for storage. */
export interface EncodedSnapshotChunk {
  readonly data: Buffer;
  readonly iv: string | null;
  readonly tag: string | null;
}

/** Inputs needed to decode one stored snapshot chunk. */
export interface SnapshotChunkDecodeContext {
  readonly snapshotId: string;
  readonly index: number;
  readonly compression: SnapshotCompression;
  readonly encryption: SnapshotEncryption;
  readonly iv?: string | null;
  readonly tag?: string | null;
  readonly encryptionKey: Buffer | null;
}

/** Whether `value` is an accepted snapshot compression name. */
export function isSnapshotCompression(value: unknown): value is SnapshotCompression {
  return typeof value === 'string' && (SNAPSHOT_COMPRESSION_VALUES as readonly string[]).includes(value);
}

/** Whether `value` is an accepted snapshot encryption name. */
export function isSnapshotEncryption(value: unknown): value is SnapshotEncryption {
  return typeof value === 'string' && (SNAPSHOT_ENCRYPTION_VALUES as readonly string[]).includes(value);
}

/** Whether `value` is a canonical base64 IV. */
export function isSnapshotCodecIv(value: unknown): value is string {
  return typeof value === 'string' && SNAPSHOT_CODEC_IV_PATTERN.test(value);
}

/** Whether `value` is a canonical base64 authentication tag. */
export function isSnapshotCodecTag(value: unknown): value is string {
  return typeof value === 'string' && SNAPSHOT_CODEC_TAG_PATTERN.test(value);
}

/**
 * Validate caller-supplied snapshot codec options. Missing options resolve to
 * identity compression without encryption; supplying a key without enabling
 * encryption or enabling encryption without a key is rejected.
 */
export function parseSnapshotCodecOptions(value: unknown): SnapshotCodec {
  if (value === undefined) {
    return Object.freeze({
      compression: DEFAULT_SNAPSHOT_COMPRESSION,
      encryption: DEFAULT_SNAPSHOT_ENCRYPTION,
      encryptionKey: null,
    });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError('snapshotCodec', 'must be an object');
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!CODEC_OPTION_KEYS.has(key)) {
      throw new ConfigError(`snapshotCodec.${key}`, 'is not a supported field');
    }
  }
  const compressionRaw = raw['compression'];
  let compression: SnapshotCompression = DEFAULT_SNAPSHOT_COMPRESSION;
  if (compressionRaw !== undefined) {
    if (!isSnapshotCompression(compressionRaw)) {
      throw new ConfigError(
        'snapshotCodec.compression',
        `must be one of ${SNAPSHOT_COMPRESSION_VALUES.join(', ')}`,
      );
    }
    compression = compressionRaw;
  }
  const encryptionRaw = raw['encryption'];
  let encryption: SnapshotEncryption = DEFAULT_SNAPSHOT_ENCRYPTION;
  if (encryptionRaw !== undefined) {
    if (!isSnapshotEncryption(encryptionRaw)) {
      throw new ConfigError(
        'snapshotCodec.encryption',
        `must be one of ${SNAPSHOT_ENCRYPTION_VALUES.join(', ')}`,
      );
    }
    encryption = encryptionRaw;
  }
  const keyRaw = raw['encryptionKey'];
  if (encryption === 'none') {
    if (keyRaw !== undefined) {
      throw new ConfigError(
        'snapshotCodec.encryptionKey',
        'is only accepted when snapshotCodec.encryption is aes-256-gcm',
      );
    }
    return Object.freeze({ compression, encryption, encryptionKey: null });
  }
  if (typeof keyRaw !== 'string' || !SNAPSHOT_CODEC_KEY_PATTERN.test(keyRaw)) {
    throw new ConfigError(
      'snapshotCodec.encryptionKey',
      `must be a canonical base64-encoded ${SNAPSHOT_AES_KEY_BYTES}-byte key`,
    );
  }
  return Object.freeze({
    compression,
    encryption,
    encryptionKey: Buffer.from(keyRaw, 'base64'),
  });
}

function chunkAad(snapshotId: string, index: number): Buffer {
  return Buffer.from(`${snapshotId}:${index}`, 'utf8');
}

/** Compress and optionally encrypt one plaintext snapshot chunk for storage. */
export function encodeSnapshotChunk(
  plain: Buffer,
  codec: SnapshotCodec,
  snapshotId: string,
  index: number,
): EncodedSnapshotChunk {
  const compressed =
    codec.compression === 'gzip'
      ? gzipSync(plain, { level: SNAPSHOT_GZIP_LEVEL })
      : plain;
  if (codec.encryption === 'none') {
    return Object.freeze({ data: compressed, iv: null, tag: null });
  }
  const iv = randomBytes(SNAPSHOT_AES_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', codec.encryptionKey, iv);
  cipher.setAAD(chunkAad(snapshotId, index));
  const data = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Object.freeze({
    data,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
  });
}

/**
 * Authenticate, decrypt and decompress one stored snapshot chunk. Missing keys
 * answer `E_SNAPSHOT_KEY_UNAVAILABLE`; malformed metadata, authentication
 * failures and decompression failures answer `E_SNAPSHOT_CORRUPT`.
 */
export function decodeSnapshotChunk(
  encoded: Buffer,
  context: SnapshotChunkDecodeContext,
): Buffer {
  const details = { snapshotId: context.snapshotId, chunk: context.index };
  let payload = encoded;
  if (context.encryption === 'aes-256-gcm') {
    if (context.encryptionKey === null) {
      throw new NovaError(
        'E_SNAPSHOT_KEY_UNAVAILABLE',
        `snapshot chunk ${context.index} is encrypted and no encryption key is configured`,
        details,
      );
    }
    if (!isSnapshotCodecIv(context.iv) || !isSnapshotCodecTag(context.tag)) {
      throw new NovaError(
        'E_SNAPSHOT_CORRUPT',
        `snapshot chunk ${context.index} is missing valid encryption metadata`,
        details,
      );
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      context.encryptionKey,
      Buffer.from(context.iv, 'base64'),
    );
    decipher.setAAD(chunkAad(context.snapshotId, context.index));
    decipher.setAuthTag(Buffer.from(context.tag, 'base64'));
    try {
      payload = Buffer.concat([decipher.update(encoded), decipher.final()]);
    } catch {
      throw new NovaError(
        'E_SNAPSHOT_CORRUPT',
        `snapshot chunk ${context.index} failed authentication`,
        details,
      );
    }
  }
  if (context.compression === 'gzip') {
    try {
      return gunzipSync(payload, { maxOutputLength: SNAPSHOT_CODEC_MAX_DOCUMENT_BYTES });
    } catch {
      throw new NovaError(
        'E_SNAPSHOT_CORRUPT',
        `snapshot chunk ${context.index} could not be decompressed`,
        details,
      );
    }
  }
  return payload;
}
