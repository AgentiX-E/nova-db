/**
 * Snapshot content addressing: content-defined chunking (CDC) and
 * content-addressed chunk object keys.
 *
 * Fixed-size chunking shifts every downstream boundary when bytes near the
 * start of the document change, so a small row edit invalidates every chunk
 * of a new snapshot. The content-defined chunker below cuts at data-defined
 * boundaries derived from a gear rolling hash, which keeps boundaries stable
 * after an edit and lets unchanged chunks be reused across snapshots. Chunk
 * objects are stored under a key derived from the SHA-256 of their stored
 * bytes, so identical stored content maps to one immutable object regardless
 * of which snapshot produced it.
 */
import { NovaError } from '../errors.ts';
import type { ObjectStoreLocation } from './storage-registry.ts';

/** Accepted snapshot chunking strategies. */
export const SNAPSHOT_CHUNKING_VALUES = Object.freeze(['fixed', 'cdc'] as const);

/** Chunking strategy used when `POST /snapshots` omits it and `chunks`. */
export const DEFAULT_SNAPSHOT_CHUNKING = 'cdc';

/** Path segment under the archive prefix holding content-addressed objects. */
export const SNAPSHOT_CONTENT_KEY_PREFIX = 'objects';

/** Smallest content-defined chunk in bytes. */
export const SNAPSHOT_CDC_MIN_CHUNK_BYTES = 4_096;

/** Largest content-defined chunk in bytes. */
export const SNAPSHOT_CDC_MAX_CHUNK_BYTES = 65_536;

/** Rolling-hash mask; `2^14` gives an average cut every 16 KiB. */
export const SNAPSHOT_CDC_MASK = 0x3fff;

/** Upper bound on chunks produced for one 64 MiB document. */
export const SNAPSHOT_CDC_MAX_CHUNKS = 16_384;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Chunking strategy recorded by a snapshot descriptor. */
export type SnapshotChunking = (typeof SNAPSHOT_CHUNKING_VALUES)[number];

function buildGearTable(): Uint32Array {
  const table = new Uint32Array(256);
  let state = 0x9e3779b9;
  for (let index = 0; index < 256; index += 1) {
    state = (state ^ (state << 13)) >>> 0;
    state = (state ^ (state >>> 17)) >>> 0;
    state = (state ^ (state << 5)) >>> 0;
    table[index] = state;
  }
  return table;
}

const GEAR_TABLE = buildGearTable();

/** Whether `value` is an accepted snapshot chunking strategy. */
export function isSnapshotChunking(value: unknown): value is SnapshotChunking {
  return (
    typeof value === 'string' && (SNAPSHOT_CHUNKING_VALUES as readonly string[]).includes(value)
  );
}

/**
 * Split a snapshot document at deterministic content-defined boundaries.
 * Every chunk is at most `SNAPSHOT_CDC_MAX_CHUNK_BYTES`; all chunks except
 * the last are at least `SNAPSHOT_CDC_MIN_CHUNK_BYTES` and end where the gear
 * rolling hash matched `SNAPSHOT_CDC_MASK`. Concatenating the result yields
 * the original document; an empty document yields one empty chunk.
 */
export function chunkSnapshotDocument(document: Buffer): readonly Buffer[] {
  if (document.length === 0) return Object.freeze([Buffer.alloc(0)]);
  const chunks: Buffer[] = [];
  let start = 0;
  while (start < document.length) {
    const remaining = document.length - start;
    if (remaining <= SNAPSHOT_CDC_MIN_CHUNK_BYTES) {
      chunks.push(document.subarray(start));
      break;
    }
    const limit = Math.min(start + SNAPSHOT_CDC_MAX_CHUNK_BYTES, document.length);
    let hash = 0;
    let end = limit;
    for (let index = start; index < limit; index += 1) {
      hash = (((hash << 1) >>> 0) + GEAR_TABLE[document[index]!]!) >>> 0;
      const size = index + 1 - start;
      if (size >= SNAPSHOT_CDC_MIN_CHUNK_BYTES && (hash & SNAPSHOT_CDC_MASK) === 0) {
        end = index + 1;
        break;
      }
    }
    chunks.push(document.subarray(start, end));
    start = end;
  }
  return Object.freeze(chunks);
}

/**
 * Content-addressed object key for one snapshot chunk. Identical stored bytes
 * always map to the same key under the archive prefix.
 */
export function snapshotContentKey(parsed: ObjectStoreLocation, sha256: string): string {
  if (!SHA256_PATTERN.test(sha256)) {
    throw new NovaError('E_VALIDATION_FAILED', 'chunk sha256 must be a lowercase hex digest');
  }
  const prefix = parsed.prefix.length > 0 ? `${parsed.prefix}/` : '';
  return `${prefix}${SNAPSHOT_CONTENT_KEY_PREFIX}/${sha256}`;
}

/** Identity of one stored chunk object for cross-snapshot reference counting. */
export function snapshotChunkReferenceKey(backendId: string, key: string): string {
  return `${backendId}\u0000${key}`;
}
