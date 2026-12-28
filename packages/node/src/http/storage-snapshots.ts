/**
 * Archive tier snapshot lifecycle: capture, read back, restore and recycle.
 *
 * A snapshot captures one table at the currently applied LSN as a canonical
 * JSON document split into a caller-requested number of byte chunks. Chunks
 * are uploaded through the six-method storage backend selected by the table's
 * archive override or the declared `archive` tier; the descriptor records the
 * chunk keys, sizes, SHA-256 digests, selected backend and a monotonic fencing
 * token. Restore downloads and verifies every chunk, recomputes the row diff
 * against the live table and applies it through the engine write path.
 * Logical deletion only tombstones the descriptor; physical object deletion is
 * a separate recycle pass guarded by the table's `archiveRetentionSeconds`.
 */
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import type {
  BatchMutation,
  ItemKey,
  JsonValue,
  KeySchema,
  StoredItem,
  TableDefinition,
} from '@agentix-e/novadb-specs';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  SNAPSHOT_CODEC_MAX_DOCUMENT_BYTES,
  isSnapshotCodecIv,
  isSnapshotCodecTag,
  isSnapshotCompression,
  isSnapshotEncryption,
  type SnapshotCompression,
  type SnapshotEncryption,
} from './storage-snapshot-codec.ts';
import {
  DEFAULT_SNAPSHOT_CHUNKING,
  SNAPSHOT_CDC_MAX_CHUNKS,
  isSnapshotChunking,
  type SnapshotChunking,
} from './storage-snapshot-dedup.ts';
import {
  isObjectStoreBackendName,
  parseObjectStoreLocation,
  type ObjectStoreLocation,
  type ObjectStoreRegistry,
  type StorageTierBackendPriority,
} from './storage-registry.ts';
import type { StorageTierCatalog } from './storage-tiers.ts';

/** Metadata file written under the data directory. */
export const STORAGE_SNAPSHOTS_FILE = 'storage-snapshots.json';

/** Schema version written to the snapshot metadata document. */
export const STORAGE_SNAPSHOTS_SCHEMA = 4;

/** Schema versions accepted when loading an existing snapshot metadata document. */
export const STORAGE_SNAPSHOTS_READABLE_SCHEMAS = Object.freeze([1, 2, 3, 4] as const);

/** Upper bound on snapshots and tombstones kept in one catalog. */
export const MAX_STORAGE_SNAPSHOTS = 256;

/** Smallest accepted chunk count for one snapshot. */
export const MIN_SNAPSHOT_CHUNKS = 1;

/** Largest accepted chunk count for one snapshot. */
export const MAX_SNAPSHOT_CHUNKS = 64;

/** Upper bound on table rows captured by one snapshot. */
export const MAX_SNAPSHOT_ENTRIES = 100_000;

/** Upper bound on one canonical snapshot document, in bytes (64 MiB). */
export const MAX_SNAPSHOT_DOCUMENT_BYTES = SNAPSHOT_CODEC_MAX_DOCUMENT_BYTES;

/** Default archive retention for tables that declare no lifecycle rule (7 days). */
export const DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS = 604_800;

/** Format version stored inside every snapshot document. */
export const SNAPSHOT_DOCUMENT_FORMAT_VERSION = 1;

/** Snapshot identifiers are sequential `s<number>` values. */
export const SNAPSHOT_ID_PATTERN = /^s[1-9][0-9]{0,11}$/;

const MAX_NAME_LENGTH = 256;
const MAX_KEY_LENGTH = 1024;
const MAX_LOCATION_LENGTH = 2048;

const CREATE_BODY_KEYS = ['table', 'lsn', 'chunks', 'chunking', 'parentSnapshotId'];
const DOCUMENT_KEYS = new Set(['formatVersion', 'table', 'lsn', 'revision', 'entries']);
const DOCUMENT_TABLE_KEYS = new Set(['name', 'key', 'indexes', 'analyticsPolicy', 'createdAtLsn']);
const DOCUMENT_KEY_KEYS = new Set(['partitionKey', 'sortKey']);
const DOCUMENT_ITEM_KEYS = new Set(['key', 'value', 'version', 'lsn']);
const STATE_KEYS = new Set(['schema', 'nextSequence', 'snapshots']);
const RECORD_KEYS = new Set([
  'snapshotId',
  'tenant',
  'table',
  'lsn',
  'revision',
  'location',
  'backendId',
  'fencingToken',
  'compression',
  'encryption',
  'chunking',
  'parentSnapshotId',
  'reusedChunks',
  'lockedUntil',
  'chunks',
  'bytes',
  'createdAt',
  'retentionSeconds',
  'deletedAt',
]);
const CHUNK_KEYS = new Set(['index', 'key', 'bytes', 'sha256', 'iv', 'tag']);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** One stored chunk object referenced by a snapshot descriptor. */
export interface SnapshotChunkRecord {
  readonly index: number;
  readonly key: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly iv?: string;
  readonly tag?: string;
}

/** Public snapshot descriptor echoed by `GET /snapshots/{id}`. */
export interface SnapshotDescriptor {
  readonly snapshotId: string;
  readonly tenant: string;
  readonly table: string;
  readonly lsn: number;
  readonly revision: number;
  readonly location: string;
  readonly backendId: string;
  readonly fencingToken: string;
  readonly compression: SnapshotCompression;
  readonly encryption: SnapshotEncryption;
  readonly chunking: SnapshotChunking;
  readonly parentSnapshotId: string | null;
  readonly reusedChunks: number;
  readonly lockedUntil: string | null;
  readonly chunks: readonly SnapshotChunkRecord[];
  readonly bytes: number;
  readonly createdAt: string;
  readonly retentionSeconds: number;
}

/** Table identity stored inside a snapshot document. */
export interface SnapshotTableSnapshot {
  readonly name: string;
  readonly key: KeySchema;
  readonly indexes: readonly string[];
  readonly analyticsPolicy: Readonly<Record<string, unknown>>;
  readonly createdAtLsn: number;
}

/** Validated snapshot document parsed back from chunk bytes. */
export interface SnapshotDocument {
  readonly formatVersion: number;
  readonly table: SnapshotTableSnapshot;
  readonly lsn: number;
  readonly revision: number;
  readonly entries: readonly StoredItem[];
}

/** Resolved archive target used to store one snapshot's chunks. */
export interface SnapshotTarget {
  readonly parsed: ObjectStoreLocation;
  readonly location: string;
  readonly backendId: string;
  readonly backend: IStorageBackend;
}

/** Parsed `POST /snapshots` request body. */
export interface SnapshotCreateRequest {
  readonly table: string;
  readonly lsn: number;
  readonly chunks: number | null;
  readonly chunking: SnapshotChunking;
  readonly parentSnapshotId: string | null | undefined;
}

/** Options accepted by `SnapshotCatalog`. */
export interface SnapshotCatalogOptions {
  /** Path of the metadata file; omitted keeps the catalog in memory. */
  readonly file?: string | null;
  /** Clock returning an ISO timestamp, injectable for deterministic tests. */
  readonly now?: () => string;
}

interface CatalogEntry {
  descriptor: SnapshotDescriptor;
  deletedAt: string | null;
}

interface ParsedState {
  readonly nextSequence: number;
  readonly entries: readonly CatalogEntry[];
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function stateCorrupt(detail: string): never {
  throw new NovaError('E_SNAPSHOT_STATE_CORRUPT', detail);
}

function documentCorrupt(detail: string): never {
  throw new NovaError('E_SNAPSHOT_CORRUPT', detail);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  what: string,
  fail: (detail: string) => never,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail(`${what}.${key} is not a supported field`);
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Validate the closed `POST /snapshots` request body. */
export function parseSnapshotsCreateBody(body: unknown): SnapshotCreateRequest {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!CREATE_BODY_KEYS.includes(key)) invalid(`body.${key} is not a supported field`);
  }
  const table = body['table'];
  if (!isBoundedString(table, MAX_NAME_LENGTH)) {
    invalid('body.table must be a non-empty string');
  }
  const lsn = body['lsn'];
  if (!isNonNegativeSafeInteger(lsn)) {
    invalid('body.lsn must be a non-negative safe integer');
  }
  const chunkingRaw = body['chunking'];
  if (chunkingRaw !== undefined && !isSnapshotChunking(chunkingRaw)) {
    invalid(`body.chunking must be one of ${['fixed', 'cdc'].join(', ')}`);
  }
  const chunksRaw = body['chunks'];
  const chunking: SnapshotChunking =
    chunkingRaw ?? (chunksRaw === undefined ? DEFAULT_SNAPSHOT_CHUNKING : 'fixed');
  let chunks: number | null = null;
  if (chunking === 'fixed') {
    if (
      typeof chunksRaw !== 'number' ||
      !Number.isSafeInteger(chunksRaw) ||
      chunksRaw < MIN_SNAPSHOT_CHUNKS ||
      chunksRaw > MAX_SNAPSHOT_CHUNKS
    ) {
      invalid(
        `body.chunks must be an integer in [${MIN_SNAPSHOT_CHUNKS}, ${MAX_SNAPSHOT_CHUNKS}]`,
      );
    }
    chunks = chunksRaw;
  } else if (chunksRaw !== undefined) {
    invalid('body.chunks is only accepted with fixed chunking');
  }
  const parentRaw = body['parentSnapshotId'];
  if (parentRaw !== undefined && parentRaw !== null) {
    if (typeof parentRaw !== 'string' || !SNAPSHOT_ID_PATTERN.test(parentRaw)) {
      invalid('body.parentSnapshotId must be a snapshot identifier or null');
    }
  }
  const parentSnapshotId = parentRaw === undefined ? undefined : (parentRaw as string | null);
  return Object.freeze({ table, lsn, chunks, chunking, parentSnapshotId });
}

/** Refuse a snapshot document that exceeds the byte limit. */
export function assertSnapshotDocumentBytes(bytes: number): void {
  if (!isNonNegativeSafeInteger(bytes) || bytes > MAX_SNAPSHOT_DOCUMENT_BYTES) {
    throw new NovaError(
      'E_SNAPSHOT_TOO_LARGE',
      `snapshot document exceeds ${MAX_SNAPSHOT_DOCUMENT_BYTES} bytes`,
    );
  }
}

/**
 * Serialize the table identity, capture LSN, revision and sorted rows into the
 * canonical snapshot document.
 */
export function buildSnapshotDocument(
  definition: TableDefinition,
  entries: readonly StoredItem[],
  lsn: number,
  revision: number,
): string {
  if (entries.length > MAX_SNAPSHOT_ENTRIES) {
    throw new NovaError(
      'E_SNAPSHOT_TOO_LARGE',
      `snapshot entries exceed ${MAX_SNAPSHOT_ENTRIES}`,
    );
  }
  const document = {
    formatVersion: SNAPSHOT_DOCUMENT_FORMAT_VERSION,
    table: {
      name: definition.name,
      key: definition.key,
      indexes: [...definition.indexes],
      analyticsPolicy: { ...definition.analyticsPolicy },
      createdAtLsn: definition.createdAtLsn,
    },
    lsn,
    revision,
    entries: entries.map((entry) => ({
      key: entry.key,
      value: entry.value,
      version: entry.version,
      lsn: entry.lsn,
    })),
  };
  const text = canonicalJson(document);
  assertSnapshotDocumentBytes(Buffer.byteLength(text, 'utf8'));
  return text;
}

/**
 * Split document bytes into at most `chunkCount` balanced chunks. A document
 * shorter than the requested count yields one chunk per byte; an empty
 * document yields one empty chunk.
 */
export function splitSnapshotChunks(
  document: Buffer,
  chunkCount: number,
): readonly Buffer[] {
  if (
    !Number.isSafeInteger(chunkCount) ||
    chunkCount < MIN_SNAPSHOT_CHUNKS ||
    chunkCount > MAX_SNAPSHOT_CHUNKS
  ) {
    invalid(
      `chunkCount must be an integer in [${MIN_SNAPSHOT_CHUNKS}, ${MAX_SNAPSHOT_CHUNKS}]`,
    );
  }
  if (document.length === 0) return Object.freeze([Buffer.alloc(0)]);
  const count = Math.min(chunkCount, document.length);
  const base = Math.floor(document.length / count);
  const extra = document.length % count;
  const chunks: Buffer[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const size = base + (index < extra ? 1 : 0);
    chunks.push(document.subarray(offset, offset + size));
    offset += size;
  }
  return Object.freeze(chunks);
}

/** Build the declarative snapshot location under the tier location prefix. */
export function formatSnapshotLocation(
  parsed: ObjectStoreLocation,
  snapshotId: string,
): string {
  if (!SNAPSHOT_ID_PATTERN.test(snapshotId)) invalid('snapshotId is malformed');
  const path = parsed.prefix.length > 0 ? `${parsed.prefix}/${snapshotId}` : snapshotId;
  const base =
    parsed.scheme === 'file'
      ? `file:///${path}`
      : `${parsed.scheme}://${parsed.bucket}/${path}`;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(parsed.query)) query.append(key, value);
  const encoded = query.toString();
  return encoded.length > 0 ? `${base}?${encoded}` : base;
}

/** Backend object key of one snapshot chunk relative to the backend root. */
export function snapshotChunkKey(
  parsed: ObjectStoreLocation,
  snapshotId: string,
  index: number,
): string {
  const prefix = parsed.prefix.length > 0 ? `${parsed.prefix}/` : '';
  return `${prefix}${snapshotId}/chunk-${String(index).padStart(4, '0')}.json`;
}

function parseDocumentKeySchema(raw: unknown): KeySchema {
  if (!isPlainObject(raw)) documentCorrupt('snapshot table key must be an object');
  rejectUnknownFields(raw, DOCUMENT_KEY_KEYS, 'snapshot table key', documentCorrupt);
  const partitionKey = raw['partitionKey'];
  if (!isBoundedString(partitionKey, MAX_KEY_LENGTH)) {
    documentCorrupt('snapshot table key.partitionKey must be a non-empty string');
  }
  const sortKey = raw['sortKey'];
  if (sortKey === undefined) return Object.freeze({ partitionKey });
  if (!isBoundedString(sortKey, MAX_KEY_LENGTH)) {
    documentCorrupt('snapshot table key.sortKey must be a non-empty string');
  }
  return Object.freeze({ partitionKey, sortKey });
}

function parseDocumentTable(raw: unknown): SnapshotTableSnapshot {
  if (!isPlainObject(raw)) documentCorrupt('snapshot table must be an object');
  rejectUnknownFields(raw, DOCUMENT_TABLE_KEYS, 'snapshot table', documentCorrupt);
  const name = raw['name'];
  if (!isBoundedString(name, MAX_NAME_LENGTH)) {
    documentCorrupt('snapshot table.name must be a non-empty string');
  }
  const key = parseDocumentKeySchema(raw['key']);
  const indexes = raw['indexes'];
  if (!Array.isArray(indexes)) documentCorrupt('snapshot table.indexes must be an array');
  const normalizedIndexes: string[] = [];
  for (const entry of indexes) {
    if (typeof entry !== 'string') {
      documentCorrupt('snapshot table.indexes entries must be strings');
    }
    normalizedIndexes.push(entry);
  }
  const analyticsPolicy = raw['analyticsPolicy'];
  if (!isPlainObject(analyticsPolicy)) {
    documentCorrupt('snapshot table.analyticsPolicy must be an object');
  }
  const createdAtLsn = raw['createdAtLsn'];
  if (!isNonNegativeSafeInteger(createdAtLsn)) {
    documentCorrupt('snapshot table.createdAtLsn must be a non-negative integer');
  }
  return Object.freeze({
    name,
    key,
    indexes: Object.freeze(normalizedIndexes),
    analyticsPolicy: Object.freeze({ ...analyticsPolicy }),
    createdAtLsn,
  });
}

function parseDocumentEntryKey(raw: unknown, schema: KeySchema): ItemKey {
  if (!isPlainObject(raw)) documentCorrupt('snapshot entry key must be an object');
  rejectUnknownFields(raw, DOCUMENT_KEY_KEYS, 'snapshot entry key', documentCorrupt);
  const partitionKey = raw['partitionKey'];
  if (!isBoundedString(partitionKey, MAX_KEY_LENGTH)) {
    documentCorrupt('snapshot entry key.partitionKey must be a non-empty string');
  }
  const sortKey = raw['sortKey'];
  if (schema.sortKey !== undefined) {
    if (!isBoundedString(sortKey, MAX_KEY_LENGTH)) {
      documentCorrupt('snapshot entry key.sortKey must be a non-empty string');
    }
    return Object.freeze({ partitionKey, sortKey });
  }
  if (sortKey !== undefined) {
    documentCorrupt('snapshot entry key.sortKey is not defined for this table');
  }
  return Object.freeze({ partitionKey });
}

function parseDocumentEntries(
  raw: unknown,
  schema: KeySchema,
): readonly StoredItem[] {
  if (!Array.isArray(raw)) documentCorrupt('snapshot document entries must be an array');
  if (raw.length > MAX_SNAPSHOT_ENTRIES) {
    documentCorrupt(`snapshot document entries exceed ${MAX_SNAPSHOT_ENTRIES}`);
  }
  const seen = new Set<string>();
  const entries: StoredItem[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isPlainObject(item)) documentCorrupt(`snapshot entry ${index} must be an object`);
    rejectUnknownFields(item, DOCUMENT_ITEM_KEYS, `snapshot entry ${index}`, documentCorrupt);
    if (!Object.hasOwn(item, 'value')) {
      documentCorrupt(`snapshot entry ${index}.value is required`);
    }
    const key = parseDocumentEntryKey(item['key'], schema);
    const version = item['version'];
    if (!isNonNegativeSafeInteger(version)) {
      documentCorrupt(`snapshot entry ${index}.version must be a non-negative integer`);
    }
    const lsn = item['lsn'];
    if (!isNonNegativeSafeInteger(lsn)) {
      documentCorrupt(`snapshot entry ${index}.lsn must be a non-negative integer`);
    }
    const identity = canonicalJson(key);
    if (seen.has(identity)) documentCorrupt(`snapshot entry ${index} repeats a key`);
    seen.add(identity);
    entries.push(
      Object.freeze({
        key,
        value: item['value'] as JsonValue,
        version,
        lsn,
      }),
    );
  }
  return Object.freeze(entries);
}

/** Parse and strictly validate a snapshot document read back from chunks. */
export function parseSnapshotDocument(text: string): SnapshotDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return documentCorrupt('snapshot document is not valid JSON');
  }
  if (!isPlainObject(raw)) return documentCorrupt('snapshot document must be an object');
  rejectUnknownFields(raw, DOCUMENT_KEYS, 'snapshot document', documentCorrupt);
  if (raw['formatVersion'] !== SNAPSHOT_DOCUMENT_FORMAT_VERSION) {
    documentCorrupt('snapshot document formatVersion is not supported');
  }
  const table = parseDocumentTable(raw['table']);
  const lsn = raw['lsn'];
  if (!isNonNegativeSafeInteger(lsn)) {
    documentCorrupt('snapshot document lsn must be a non-negative integer');
  }
  const revision = raw['revision'];
  if (!isNonNegativeSafeInteger(revision)) {
    documentCorrupt('snapshot document revision must be a non-negative integer');
  }
  const entries = parseDocumentEntries(raw['entries'], table.key);
  return Object.freeze({
    formatVersion: SNAPSHOT_DOCUMENT_FORMAT_VERSION,
    table,
    lsn,
    revision,
    entries,
  });
}

/**
 * Compute the mutations that turn `current` back into the snapshot rows.
 * Entries whose value already equals the live value are left untouched so a
 * repeated restore performs no writes.
 */
export function planSnapshotRestore(
  entries: readonly StoredItem[],
  current: readonly StoredItem[],
): readonly BatchMutation[] {
  const target = new Set<string>();
  const live = new Map<string, StoredItem>();
  for (const entry of entries) target.add(canonicalJson(entry.key));
  for (const item of current) live.set(canonicalJson(item.key), item);
  const mutations: BatchMutation[] = [];
  for (const entry of entries) {
    const existing = live.get(canonicalJson(entry.key));
    if (
      existing !== undefined &&
      canonicalJson(existing.value) === canonicalJson(entry.value)
    ) {
      continue;
    }
    mutations.push({ op: 'PUT', key: entry.key, value: entry.value });
  }
  for (const item of current) {
    if (target.has(canonicalJson(item.key))) continue;
    mutations.push({ op: 'DELETE', key: item.key });
  }
  return Object.freeze(mutations);
}

/** Resolve the archive tier or per-table override for one snapshot. */
export function resolveSnapshotTarget(
  definition: TableDefinition,
  registry: ObjectStoreRegistry,
  tiers: StorageTierCatalog,
): SnapshotTarget {
  const override = definition.archive;
  let location: string;
  let backendPriority: readonly StorageTierBackendPriority[];
  if (override !== undefined) {
    location = override.location;
    backendPriority = override.backendPriority ?? [];
  } else {
    const tier = tiers.tier('archive');
    if (tier === null) {
      throw new NovaError('E_NO_BACKEND', 'archive tier is not declared', { tier: 'archive' });
    }
    location = tier.location;
    backendPriority = tier.backendPriority;
  }
  const target = registry.resolveTarget({ tier: 'archive', location }, backendPriority);
  const selected = target.resolution.selected;
  const echoed = override?.backendId;
  if (echoed !== undefined && echoed !== selected) {
    throw new NovaError(
      'E_STORAGE_EPOCH_FENCED',
      'archive backend echo does not match arbitration',
      { expected: echoed, selected },
    );
  }
  return Object.freeze({
    parsed: parseObjectStoreLocation(location),
    location,
    backendId: selected,
    backend: target.backend,
  });
}

/** Retention seconds applied to a snapshot captured from this table. */
export function snapshotRetentionSeconds(definition: TableDefinition): number {
  const raw = definition.lifecycleRule?.['archiveRetentionSeconds'];
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw;
  return DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS;
}

function parsePersistedChunk(
  raw: unknown,
  position: number,
  path: string,
  encryption: SnapshotEncryption,
): SnapshotChunkRecord {
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  rejectUnknownFields(raw, CHUNK_KEYS, path, stateCorrupt);
  if (raw['index'] !== position) stateCorrupt(`${path}.index must equal ${position}`);
  const key = raw['key'];
  if (!isBoundedString(key, MAX_LOCATION_LENGTH)) {
    stateCorrupt(`${path}.key must be a non-empty string`);
  }
  const bytes = raw['bytes'];
  if (!isNonNegativeSafeInteger(bytes)) {
    stateCorrupt(`${path}.bytes must be a non-negative integer`);
  }
  const digest = raw['sha256'];
  if (!isSha256Hex(digest)) stateCorrupt(`${path}.sha256 must be a hex digest`);
  const iv = raw['iv'];
  const tag = raw['tag'];
  if (encryption === 'aes-256-gcm') {
    if (!isSnapshotCodecIv(iv)) stateCorrupt(`${path}.iv must be a base64 12-byte IV`);
    if (!isSnapshotCodecTag(tag)) {
      stateCorrupt(`${path}.tag must be a base64 16-byte authentication tag`);
    }
    return Object.freeze({ index: position, key, bytes, sha256: digest, iv, tag });
  }
  if (iv !== undefined) stateCorrupt(`${path}.iv requires aes-256-gcm encryption`);
  if (tag !== undefined) stateCorrupt(`${path}.tag requires aes-256-gcm encryption`);
  return Object.freeze({ index: position, key, bytes, sha256: digest });
}

function parsePersistedRecord(raw: unknown, path: string, nextSequence: number): CatalogEntry {
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  rejectUnknownFields(raw, RECORD_KEYS, path, stateCorrupt);
  const snapshotId = raw['snapshotId'];
  if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(snapshotId)) {
    stateCorrupt(`${path}.snapshotId is malformed`);
  }
  const sequence = Number(snapshotId.slice(1));
  if (sequence >= nextSequence) {
    stateCorrupt(`${path}.snapshotId is not below nextSequence`);
  }
  const tenant = raw['tenant'];
  if (!isBoundedString(tenant, MAX_NAME_LENGTH)) {
    stateCorrupt(`${path}.tenant must be a non-empty string`);
  }
  const table = raw['table'];
  if (!isBoundedString(table, MAX_NAME_LENGTH)) {
    stateCorrupt(`${path}.table must be a non-empty string`);
  }
  const lsn = raw['lsn'];
  if (!isNonNegativeSafeInteger(lsn)) {
    stateCorrupt(`${path}.lsn must be a non-negative integer`);
  }
  const revision = raw['revision'];
  if (!isNonNegativeSafeInteger(revision)) {
    stateCorrupt(`${path}.revision must be a non-negative integer`);
  }
  const location = raw['location'];
  if (!isBoundedString(location, MAX_LOCATION_LENGTH)) {
    stateCorrupt(`${path}.location must be a non-empty string`);
  }
  try {
    parseObjectStoreLocation(location, `${path}.location`);
  } catch {
    stateCorrupt(`${path}.location is malformed`);
  }
  const backendId = raw['backendId'];
  if (!isObjectStoreBackendName(backendId)) {
    stateCorrupt(`${path}.backendId is malformed`);
  }
  const fencingToken = raw['fencingToken'];
  if (fencingToken !== `${sequence}:${lsn}`) {
    stateCorrupt(`${path}.fencingToken does not match snapshot sequence and lsn`);
  }
  const chunkingRaw = raw['chunking'];
  if (chunkingRaw !== undefined && !isSnapshotChunking(chunkingRaw)) {
    stateCorrupt(`${path}.chunking is not supported`);
  }
  const chunking: SnapshotChunking = chunkingRaw ?? 'fixed';
  const parentRaw = raw['parentSnapshotId'];
  if (parentRaw !== undefined && parentRaw !== null) {
    if (typeof parentRaw !== 'string' || !SNAPSHOT_ID_PATTERN.test(parentRaw)) {
      stateCorrupt(`${path}.parentSnapshotId is malformed`);
    }
    if (parentRaw === snapshotId) {
      stateCorrupt(`${path}.parentSnapshotId must not reference the snapshot itself`);
    }
  }
  const parentSnapshotId = parentRaw === undefined ? null : (parentRaw as string | null);
  const compressionRaw = raw['compression'];
  if (compressionRaw !== undefined && !isSnapshotCompression(compressionRaw)) {
    stateCorrupt(`${path}.compression is not supported`);
  }
  const compression: SnapshotCompression = compressionRaw ?? 'identity';
  const encryptionRaw = raw['encryption'];
  if (encryptionRaw !== undefined && !isSnapshotEncryption(encryptionRaw)) {
    stateCorrupt(`${path}.encryption is not supported`);
  }
  const encryption: SnapshotEncryption = encryptionRaw ?? 'none';
  const rawChunks = raw['chunks'];
  if (!Array.isArray(rawChunks)) stateCorrupt(`${path}.chunks must be an array`);
  const maxChunks = chunking === 'cdc' ? SNAPSHOT_CDC_MAX_CHUNKS : MAX_SNAPSHOT_CHUNKS;
  if (rawChunks.length === 0 || rawChunks.length > maxChunks) {
    stateCorrupt(`${path}.chunks is out of range`);
  }
  const chunks: SnapshotChunkRecord[] = [];
  let totalBytes = 0;
  for (let index = 0; index < rawChunks.length; index += 1) {
    const chunk = parsePersistedChunk(
      rawChunks[index],
      index,
      `${path}.chunks[${index}]`,
      encryption,
    );
    totalBytes += chunk.bytes;
    chunks.push(chunk);
  }
  const bytes = raw['bytes'];
  if (!isNonNegativeSafeInteger(bytes)) {
    stateCorrupt(`${path}.bytes must be a non-negative integer`);
  }
  if (bytes !== totalBytes) stateCorrupt(`${path}.bytes does not equal the chunk size sum`);
  const reusedRaw = raw['reusedChunks'];
  if (reusedRaw !== undefined) {
    if (
      !isNonNegativeSafeInteger(reusedRaw) ||
      reusedRaw > chunks.length
    ) {
      stateCorrupt(`${path}.reusedChunks must be in [0, ${chunks.length}]`);
    }
  }
  const reusedChunks = reusedRaw === undefined ? 0 : reusedRaw;
  const lockedUntilRaw = raw['lockedUntil'];
  if (
    lockedUntilRaw !== undefined &&
    lockedUntilRaw !== null &&
    !isIsoTimestamp(lockedUntilRaw)
  ) {
    stateCorrupt(`${path}.lockedUntil must be null or an ISO timestamp`);
  }
  const lockedUntil = lockedUntilRaw === undefined ? null : (lockedUntilRaw as string | null);
  const createdAt = raw['createdAt'];
  if (!isIsoTimestamp(createdAt)) stateCorrupt(`${path}.createdAt must be an ISO timestamp`);
  const retentionSeconds = raw['retentionSeconds'];
  if (!isNonNegativeSafeInteger(retentionSeconds)) {
    stateCorrupt(`${path}.retentionSeconds must be a non-negative integer`);
  }
  const deletedAt = raw['deletedAt'];
  if (deletedAt !== null && !isIsoTimestamp(deletedAt)) {
    stateCorrupt(`${path}.deletedAt must be null or an ISO timestamp`);
  }
  const descriptor: SnapshotDescriptor = Object.freeze({
    snapshotId,
    tenant,
    table,
    lsn,
    revision,
    location,
    backendId,
    fencingToken,
    compression,
    encryption,
    chunking,
    parentSnapshotId,
    reusedChunks,
    lockedUntil,
    chunks: Object.freeze(chunks),
    bytes,
    createdAt,
    retentionSeconds,
  });
  return { descriptor, deletedAt: deletedAt === null ? null : (deletedAt as string) };
}

function parseSnapshotStateDocument(raw: unknown): ParsedState {
  if (!isPlainObject(raw)) stateCorrupt('snapshot state must be an object');
  rejectUnknownFields(raw, STATE_KEYS, 'snapshot state', stateCorrupt);
  const schema = raw['schema'];
  if (
    typeof schema !== 'number' ||
    !(STORAGE_SNAPSHOTS_READABLE_SCHEMAS as readonly number[]).includes(schema)
  ) {
    stateCorrupt('snapshot state schema is not supported');
  }
  const nextSequence = raw['nextSequence'];
  if (!isPositiveSafeInteger(nextSequence)) {
    stateCorrupt('snapshot state nextSequence must be a positive integer');
  }
  const snapshots = raw['snapshots'];
  if (!Array.isArray(snapshots)) stateCorrupt('snapshot state snapshots must be an array');
  if (snapshots.length > MAX_STORAGE_SNAPSHOTS) {
    stateCorrupt('snapshot state holds too many records');
  }
  const seen = new Set<string>();
  const entries: CatalogEntry[] = [];
  for (let index = 0; index < snapshots.length; index += 1) {
    const entry = parsePersistedRecord(
      snapshots[index],
      `snapshot state snapshots[${index}]`,
      nextSequence,
    );
    if (seen.has(entry.descriptor.snapshotId)) {
      stateCorrupt(`snapshot state repeats ${entry.descriptor.snapshotId}`);
    }
    seen.add(entry.descriptor.snapshotId);
    entries.push(entry);
  }
  return { nextSequence, entries };
}

/**
 * Persistent catalog of archive snapshots and their logical delete
 * tombstones. Metadata is written atomically with mode `0600`; a malformed
 * state file is refused at construction instead of being silently dropped.
 */
export class SnapshotCatalog {
  readonly #entries = new Map<string, CatalogEntry>();
  readonly #file: string | null;
  readonly #now: () => string;
  #nextSequence = 1;

  constructor(options: SnapshotCatalogOptions = {}) {
    this.#file = options.file ?? null;
    this.#now = options.now ?? (() => new Date().toISOString());
    if (this.#file !== null) this.#load(this.#file);
  }

  /** Current clock reading in ISO form. */
  timestamp(): string {
    return this.#now();
  }

  /** Reserve the next sequential snapshot identifier and fencing sequence. */
  nextSnapshotId(): { readonly snapshotId: string; readonly sequence: number } {
    const sequence = this.#nextSequence;
    this.#nextSequence = sequence + 1;
    return Object.freeze({ snapshotId: `s${sequence}`, sequence });
  }

  /** Record a newly uploaded snapshot descriptor. */
  add(descriptor: SnapshotDescriptor): SnapshotDescriptor {
    if (this.#entries.size >= MAX_STORAGE_SNAPSHOTS) {
      throw new NovaError('E_SNAPSHOT_LIMIT', 'snapshot catalog is full');
    }
    if (this.#entries.has(descriptor.snapshotId)) {
      invalid(`snapshot ${descriptor.snapshotId} already exists`);
    }
    const entry: CatalogEntry = { descriptor, deletedAt: null };
    this.#entries.set(descriptor.snapshotId, entry);
    try {
      this.#persist();
    } catch (error) {
      this.#entries.delete(descriptor.snapshotId);
      throw error;
    }
    return descriptor;
  }

  /** Active descriptor visible to `tenant`, or `null`. */
  active(tenant: string, snapshotId: string): SnapshotDescriptor | null {
    const entry = this.#activeEntry(tenant, snapshotId);
    return entry === null ? null : entry.descriptor;
  }

  /** Every catalog record, including logical tombstones awaiting recycle. */
  allDescriptors(): readonly SnapshotDescriptor[] {
    return Object.freeze([...this.#entries.values()].map((entry) => entry.descriptor));
  }

  /**
   * Whether some catalog record (active or tombstoned) still references the
   * content-addressed object `key` on `backendId`. Used to reuse an existing
   * immutable chunk object instead of uploading it again.
   */
  hasObject(backendId: string, key: string): boolean {
    for (const entry of this.#entries.values()) {
      if (entry.descriptor.backendId !== backendId) continue;
      for (const chunk of entry.descriptor.chunks) {
        if (chunk.key === key) return true;
      }
    }
    return false;
  }

  /** Active descriptors of `tenant`, ordered by snapshot sequence ascending. */
  list(tenant: string): readonly SnapshotDescriptor[] {
    const descriptors: SnapshotDescriptor[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.deletedAt !== null) continue;
      if (entry.descriptor.tenant !== tenant) continue;
      descriptors.push(entry.descriptor);
    }
    descriptors.sort(
      (left, right) => Number(left.snapshotId.slice(1)) - Number(right.snapshotId.slice(1)),
    );
    return Object.freeze(descriptors);
  }

  /**
   * Extend the immutability lock of an active snapshot. Returns the updated
   * descriptor, or `null` when the snapshot is not active for `tenant`.
   */
  lock(tenant: string, snapshotId: string, lockedUntil: string): SnapshotDescriptor | null {
    const entry = this.#activeEntry(tenant, snapshotId);
    if (entry === null) return null;
    const previous = entry.descriptor;
    const updated: SnapshotDescriptor = Object.freeze({ ...previous, lockedUntil });
    entry.descriptor = updated;
    try {
      this.#persist();
    } catch (error) {
      entry.descriptor = previous;
      throw error;
    }
    return updated;
  }

  /** Most recent active descriptor of one tenant table, or `null`. */
  latestActive(tenant: string, table: string): SnapshotDescriptor | null {
    let latest: SnapshotDescriptor | null = null;
    let latestSequence = 0;
    for (const entry of this.#entries.values()) {
      if (entry.deletedAt !== null) continue;
      const descriptor = entry.descriptor;
      if (descriptor.tenant !== tenant || descriptor.table !== table) continue;
      const sequence = Number(descriptor.snapshotId.slice(1));
      if (sequence > latestSequence) {
        latestSequence = sequence;
        latest = descriptor;
      }
    }
    return latest;
  }

  /** Logically delete an active snapshot; returns its descriptor or `null`. */
  tombstone(tenant: string, snapshotId: string): SnapshotDescriptor | null {
    const entry = this.#activeEntry(tenant, snapshotId);
    if (entry === null) return null;
    const previous = entry.deletedAt;
    entry.deletedAt = this.#now();
    try {
      this.#persist();
    } catch (error) {
      entry.deletedAt = previous;
      throw error;
    }
    return entry.descriptor;
  }

  /** Tombstoned descriptors of `tenant` whose retention has elapsed. */
  expired(nowMs: number, tenant: string): readonly SnapshotDescriptor[] {
    const due: SnapshotDescriptor[] = [];
    for (const entry of this.#entries.values()) {
      if (entry.deletedAt === null) continue;
      if (entry.descriptor.tenant !== tenant) continue;
      const deletedMs = Date.parse(entry.deletedAt);
      if (deletedMs + entry.descriptor.retentionSeconds * 1000 > nowMs) continue;
      due.push(entry.descriptor);
    }
    return Object.freeze(due);
  }

  /** Remove logically deleted descriptors after their chunk objects were removed. */
  removeAll(snapshotIds: readonly string[]): void {
    if (snapshotIds.length === 0) return;
    const removed: CatalogEntry[] = [];
    for (const snapshotId of snapshotIds) {
      const entry = this.#entries.get(snapshotId);
      if (entry === undefined) continue;
      this.#entries.delete(snapshotId);
      removed.push(entry);
    }
    try {
      this.#persist();
    } catch (error) {
      for (const entry of removed) {
        this.#entries.set(entry.descriptor.snapshotId, entry);
      }
      throw error;
    }
  }

  #activeEntry(tenant: string, snapshotId: string): CatalogEntry | null {
    if (!SNAPSHOT_ID_PATTERN.test(snapshotId)) return null;
    const entry = this.#entries.get(snapshotId);
    if (entry === undefined) return null;
    if (entry.deletedAt !== null) return null;
    if (entry.descriptor.tenant !== tenant) return null;
    return entry;
  }

  #load(file: string): void {
    if (!existsSync(file)) return;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_STATE_FAILED',
        `snapshot state could not be read: ${describeError(error)}`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return stateCorrupt('snapshot state is not valid JSON');
    }
    const parsed = parseSnapshotStateDocument(raw);
    this.#nextSequence = parsed.nextSequence;
    for (const entry of parsed.entries) {
      this.#entries.set(entry.descriptor.snapshotId, {
        descriptor: entry.descriptor,
        deletedAt: entry.deletedAt,
      });
    }
  }

  #persist(): void {
    if (this.#file === null) return;
    const snapshots = [...this.#entries.values()]
      .map((entry) => ({ ...entry.descriptor, deletedAt: entry.deletedAt }))
      .sort((left, right) => left.snapshotId.localeCompare(right.snapshotId, 'en'));
    const text = canonicalJson({
      schema: STORAGE_SNAPSHOTS_SCHEMA,
      nextSequence: this.#nextSequence,
      snapshots,
    });
    const temporary = `${this.#file}.tmp`;
    try {
      writeFileSync(temporary, text, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.#file);
    } catch (error) {
      throw new NovaError(
        'E_SNAPSHOT_STATE_FAILED',
        `snapshot state could not be persisted: ${describeError(error)}`,
      );
    }
  }
}
