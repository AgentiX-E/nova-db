/**
 * Multipart resumable object uploads with checksum verification and ETag
 * conditional writes.
 *
 * An upload session reserves one target backend key and accepts ordered byte
 * parts. Each part is verified against the caller supplied SHA-256 checksum
 * and stored as a staging object under `multipart-uploads/<uploadId>/`, so the
 * session survives process restarts and clients can resume by reading the
 * status view for `missingParts` and uploading only what is absent. Completing
 * a session downloads every staged part again, re-verifies its size and
 * checksum, assembles the parts in part-number order, checks the optional
 * whole-object byte length and SHA-256, enforces optional `If-Match` (ETag
 * equality) or `If-None-Match` (create-only) preconditions against the current
 * target content, uploads the assembled object under the target key and
 * removes the staging objects. Every conditional check plus upload runs under
 * an in-process per-key lock so concurrent completions on one process observe
 * each other instead of both passing the check.
 *
 * ETags are strong ETags of the stored bytes: `"<lowercase sha256 hex>"`.
 * Conditional checks compute the current target ETag by downloading and
 * hashing the existing object, so they work with every six-method storage
 * backend without backend-specific metadata; the cost is proportional to the
 * current object size. Cross-process atomic conditional writes still depend on
 * backend support and are not claimed here.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { canonicalJson, isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  isStorageAbortError,
  throwIfStorageAborted,
  uploadStorageObject,
} from './storage-abort.ts';
import type { ObjectStoreRegistry } from './storage-registry.ts';

/** Metadata file written under the data directory. */
export const STORAGE_UPLOADS_FILE = 'storage-uploads.json';

/** Schema version written to the upload metadata document. */
export const STORAGE_UPLOADS_SCHEMA = 1;

/** Schema versions accepted when loading an existing upload metadata document. */
export const STORAGE_UPLOADS_READABLE_SCHEMAS = Object.freeze([1] as const);

/** Upper bound on upload sessions kept in one catalog. */
export const MAX_STORAGE_UPLOADS = 64;

/** Smallest declared part count of one upload session. */
export const MIN_UPLOAD_PARTS = 1;

/** Largest accepted part number and declared part count. */
export const MAX_UPLOAD_PARTS = 1000;

/** Largest accepted single part body, in bytes (8 MiB). */
export const MAX_UPLOAD_PART_BYTES = 8 * 1024 * 1024;

/** Largest accepted assembled object, in bytes (64 MiB). */
export const MAX_UPLOAD_TOTAL_BYTES = 64 * 1024 * 1024;

/** Default upload session lifetime, in milliseconds (24 hours). */
export const DEFAULT_UPLOAD_SESSION_TTL_MS = 86_400_000;

/** Shortest configurable upload session lifetime, in milliseconds. */
export const MIN_UPLOAD_SESSION_TTL_MS = 1000;

/** Longest configurable upload session lifetime, in milliseconds (7 days). */
export const MAX_UPLOAD_SESSION_TTL_MS = 604_800_000;

/** Upload session identifiers are sequential `u<number>` values. */
export const UPLOAD_ID_PATTERN = /^u[1-9][0-9]{0,11}$/;

/** Key prefix under which staged parts are stored on the backend. */
export const UPLOAD_STAGING_PREFIX = 'multipart-uploads';

/** Header carrying the required lowercase SHA-256 hex digest of a part body. */
export const UPLOAD_PART_CHECKSUM_HEADER = 'x-nova-part-sha256';

/** The only media type accepted for part bodies. */
export const UPLOAD_PART_MEDIA_TYPE = 'application/octet-stream';

/** Closed key set of a `POST /admin/storage/uploads` request body. */
export const UPLOAD_CREATE_BODY_KEYS = Object.freeze([
  'backendId',
  'key',
  'partCount',
  'bytes',
  'sha256',
  'ifMatch',
  'ifNoneMatch',
] as const);

const UPLOAD_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UPLOAD_ETAG_PATTERN = /^"[0-9a-f]{64}"$/;
const UPLOAD_PART_NUMBER_PATTERN = /^[1-9][0-9]{0,3}$/;
const UNSAFE_KEY_CHARACTERS = /[\\\u0000-\u001f\u007f]/;
const MAX_BACKEND_ID_LENGTH = 128;
const MAX_UPLOAD_KEY_LENGTH = 1024;
const MAX_TENANT_LENGTH = 64;
const STATE_KEYS = new Set(['schema', 'nextSequence', 'uploads']);
const RECORD_KEYS = new Set([
  'uploadId',
  'tenant',
  'backendId',
  'key',
  'partCount',
  'bytes',
  'sha256',
  'ifMatch',
  'ifNoneMatch',
  'createdAt',
  'expiresAt',
  'parts',
]);
const PART_KEYS = new Set(['partNumber', 'key', 'bytes', 'sha256']);

/** Validated `POST /admin/storage/uploads` request body. */
export interface UploadCreateRequest {
  readonly backendId: string;
  readonly key: string;
  readonly partCount: number | null;
  readonly bytes: number | null;
  readonly sha256: string | null;
  readonly ifMatch: string | null;
  readonly ifNoneMatch: boolean;
}

/** One staged part recorded in an upload session. */
export interface UploadPartRecord {
  readonly partNumber: number;
  readonly key: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** Persisted upload session record. */
export interface UploadSession {
  readonly uploadId: string;
  readonly tenant: string;
  readonly backendId: string;
  readonly key: string;
  readonly partCount: number | null;
  readonly bytes: number | null;
  readonly sha256: string | null;
  readonly ifMatch: string | null;
  readonly ifNoneMatch: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly parts: readonly UploadPartRecord[];
}

/** One part entry of an upload status view. */
export interface UploadPartView {
  readonly partNumber: number;
  readonly bytes: number;
  readonly sha256: string;
  readonly etag: string;
}

/** Public status view of an upload session (staging keys are internal). */
export interface UploadSessionView {
  readonly uploadId: string;
  readonly backendId: string;
  readonly key: string;
  readonly partCount: number | null;
  readonly bytes: number | null;
  readonly sha256: string | null;
  readonly ifMatch: string | null;
  readonly ifNoneMatch: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly parts: readonly UploadPartView[];
  readonly missingParts: readonly number[];
  readonly receivedParts: number;
  readonly receivedBytes: number;
  readonly ready: boolean;
}

/** Outcome of one part upload. */
export interface UploadPartOutcome {
  readonly stored: boolean;
  readonly part: UploadPartRecord;
  readonly view: UploadSessionView;
}

/** Outcome of completing an upload session. */
export interface UploadCompleteResult {
  readonly uploadId: string;
  readonly backendId: string;
  readonly key: string;
  readonly etag: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly parts: number;
  readonly stagedDeleted: boolean;
}

/** Outcome of aborting an upload session. */
export interface UploadAbortResult {
  readonly uploadId: string;
  readonly aborted: true;
  readonly removedParts: number;
}

/** One failed session cleanup inside a recycle pass. */
export interface UploadRecycleFailure {
  readonly uploadId: string;
  readonly code: string;
  readonly message: string;
}

/** Outcome of one recycle pass over expired sessions of a tenant. */
export interface UploadRecycleResult {
  readonly recycled: readonly string[];
  readonly failed: readonly UploadRecycleFailure[];
}

/** Runtime bounds overriding the default byte limits (used by tests and future config). */
export interface UploadSizeLimits {
  readonly maxPartBytes?: number;
  readonly maxTotalBytes?: number;
}

/** Server option block controlling upload session lifetimes. */
export interface StorageUploadsOptions {
  /** Session lifetime in milliseconds; defaults to 24 hours. */
  readonly sessionTtlMs?: number;
}

/** Resolved server upload options. */
export interface ResolvedStorageUploadsOptions {
  readonly sessionTtlMs: number;
}

/** Options accepted by `UploadCatalog`. */
export interface UploadCatalogOptions {
  /** Path of the metadata file; omitted keeps the catalog in memory. */
  readonly file?: string | null;
  /** Clock returning epoch milliseconds, injectable for deterministic tests. */
  readonly nowMs?: () => number;
}

interface ParsedState {
  readonly nextSequence: number;
  readonly uploads: readonly UploadSession[];
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function stateCorrupt(detail: string): never {
  throw new NovaError('E_UPLOAD_STATE_CORRUPT', detail);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isUploadSha256(value: unknown): value is string {
  return typeof value === 'string' && UPLOAD_SHA256_PATTERN.test(value);
}

function isUploadEtag(value: unknown): value is string {
  return typeof value === 'string' && UPLOAD_ETAG_PATTERN.test(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isValidUploadKey(value: unknown): value is string {
  if (!isBoundedString(value, MAX_UPLOAD_KEY_LENGTH)) return false;
  if (UNSAFE_KEY_CHARACTERS.test(value)) return false;
  if (value.startsWith('/')) return false;
  for (const segment of value.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') return false;
  }
  return true;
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

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Format the strong ETag for stored bytes with the given SHA-256 digest. */
export function formatUploadEtag(digest: string): string {
  return `"${digest}"`;
}

/** Prefix under which all staged parts of one session live. */
export function uploadStagingPrefix(uploadId: string): string {
  return `${UPLOAD_STAGING_PREFIX}/${uploadId}`;
}

/** Staging object key of one part of one session. */
export function uploadStagingKey(uploadId: string, partNumber: number): string {
  return `${uploadStagingPrefix(uploadId)}/part-${String(partNumber).padStart(5, '0')}`;
}

/** Validate the closed `POST /admin/storage/uploads` request body. */
export function parseUploadCreateBody(body: unknown): UploadCreateRequest {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!(UPLOAD_CREATE_BODY_KEYS as readonly string[]).includes(key)) {
      invalid(`body.${key} is not a supported field`);
    }
  }
  const backendId = body['backendId'];
  if (!isBoundedString(backendId, MAX_BACKEND_ID_LENGTH)) {
    invalid(`body.backendId must be a non-empty string of at most ${MAX_BACKEND_ID_LENGTH} characters`);
  }
  const key = body['key'];
  if (!isValidUploadKey(key)) {
    invalid('body.key must be a relative POSIX object key with valid segments');
  }
  const partCountRaw = body['partCount'];
  let partCount: number | null = null;
  if (partCountRaw !== undefined && partCountRaw !== null) {
    if (
      typeof partCountRaw !== 'number' ||
      !Number.isSafeInteger(partCountRaw) ||
      partCountRaw < MIN_UPLOAD_PARTS ||
      partCountRaw > MAX_UPLOAD_PARTS
    ) {
      invalid(`body.partCount must be an integer in [${MIN_UPLOAD_PARTS}, ${MAX_UPLOAD_PARTS}]`);
    }
    partCount = partCountRaw;
  }
  const bytesRaw = body['bytes'];
  let bytes: number | null = null;
  if (bytesRaw !== undefined && bytesRaw !== null) {
    if (
      !isPositiveSafeInteger(bytesRaw) ||
      bytesRaw > MAX_UPLOAD_TOTAL_BYTES
    ) {
      invalid(`body.bytes must be an integer in [1, ${MAX_UPLOAD_TOTAL_BYTES}]`);
    }
    bytes = bytesRaw;
  }
  const sha256Raw = body['sha256'];
  let digest: string | null = null;
  if (sha256Raw !== undefined && sha256Raw !== null) {
    if (!isUploadSha256(sha256Raw)) {
      invalid('body.sha256 must be a lowercase SHA-256 hex digest');
    }
    digest = sha256Raw;
  }
  const ifMatchRaw = body['ifMatch'];
  let ifMatch: string | null = null;
  if (ifMatchRaw !== undefined && ifMatchRaw !== null) {
    if (!isUploadEtag(ifMatchRaw)) {
      invalid('body.ifMatch must be a quoted lowercase SHA-256 ETag');
    }
    ifMatch = ifMatchRaw;
  }
  const ifNoneMatchRaw = body['ifNoneMatch'];
  let ifNoneMatch = false;
  if (ifNoneMatchRaw !== undefined) {
    if (typeof ifNoneMatchRaw !== 'boolean') invalid('body.ifNoneMatch must be a boolean');
    ifNoneMatch = ifNoneMatchRaw;
  }
  if (ifMatch !== null && ifNoneMatch) {
    invalid('body.ifMatch and body.ifNoneMatch are mutually exclusive');
  }
  return Object.freeze({ backendId, key, partCount, bytes, sha256: digest, ifMatch, ifNoneMatch });
}

/** Parse a canonical positive part number in `[1, MAX_UPLOAD_PARTS]`. */
export function parseUploadPartNumber(value: unknown): number {
  if (typeof value !== 'string' || !UPLOAD_PART_NUMBER_PATTERN.test(value)) {
    invalid(`part number must be an integer in [${MIN_UPLOAD_PARTS}, ${MAX_UPLOAD_PARTS}]`);
  }
  const partNumber = Number(value);
  if (partNumber > MAX_UPLOAD_PARTS) {
    invalid(`part number must be an integer in [${MIN_UPLOAD_PARTS}, ${MAX_UPLOAD_PARTS}]`);
  }
  return partNumber;
}

/** Parse the required per-part SHA-256 checksum header. */
export function parseUploadPartChecksum(value: unknown): string {
  if (!isUploadSha256(value)) {
    invalid(`${UPLOAD_PART_CHECKSUM_HEADER} header must be a lowercase SHA-256 hex digest`);
  }
  return value;
}

/** Require the raw part upload media type. */
export function parseUploadPartMediaType(value: string | undefined): void {
  const mediaType = value === undefined ? '' : value.split(';')[0]!.trim().toLowerCase();
  if (mediaType !== UPLOAD_PART_MEDIA_TYPE) {
    throw new NovaError(
      'E_UPLOAD_UNSUPPORTED_MEDIA',
      `multipart upload parts require content-type ${UPLOAD_PART_MEDIA_TYPE}`,
    );
  }
}

/** Validate and resolve the server upload options block. */
export function parseStorageUploadsOptions(value: unknown): ResolvedStorageUploadsOptions {
  if (value === undefined) {
    return Object.freeze({ sessionTtlMs: DEFAULT_UPLOAD_SESSION_TTL_MS });
  }
  if (!isPlainObject(value)) throw new ConfigError('storageUploads', 'must be an object');
  for (const key of Object.keys(value)) {
    if (key !== 'sessionTtlMs') {
      throw new ConfigError('storageUploads', `option ${key} is not supported`);
    }
  }
  const ttl = value['sessionTtlMs'];
  if (ttl === undefined) {
    return Object.freeze({ sessionTtlMs: DEFAULT_UPLOAD_SESSION_TTL_MS });
  }
  if (
    typeof ttl !== 'number' ||
    !Number.isSafeInteger(ttl) ||
    ttl < MIN_UPLOAD_SESSION_TTL_MS ||
    ttl > MAX_UPLOAD_SESSION_TTL_MS
  ) {
    throw new ConfigError(
      'storageUploads.sessionTtlMs',
      `must be an integer in [${MIN_UPLOAD_SESSION_TTL_MS}, ${MAX_UPLOAD_SESSION_TTL_MS}]`,
    );
  }
  return Object.freeze({ sessionTtlMs: ttl });
}

/** Build the public status view of one session. */
export function describeUploadSession(session: UploadSession): UploadSessionView {
  const parts = [...session.parts]
    .sort((left, right) => left.partNumber - right.partNumber)
    .map((part) =>
      Object.freeze({
        partNumber: part.partNumber,
        bytes: part.bytes,
        sha256: part.sha256,
        etag: formatUploadEtag(part.sha256),
      }),
    );
  let receivedBytes = 0;
  const present = new Set<number>();
  for (const part of parts) {
    receivedBytes += part.bytes;
    present.add(part.partNumber);
  }
  const last = parts[parts.length - 1];
  const limit = session.partCount ?? (last === undefined ? 0 : last.partNumber);
  const missingParts: number[] = [];
  for (let partNumber = 1; partNumber <= limit; partNumber += 1) {
    if (!present.has(partNumber)) missingParts.push(partNumber);
  }
  return Object.freeze({
    uploadId: session.uploadId,
    backendId: session.backendId,
    key: session.key,
    partCount: session.partCount,
    bytes: session.bytes,
    sha256: session.sha256,
    ifMatch: session.ifMatch,
    ifNoneMatch: session.ifNoneMatch,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    parts: Object.freeze(parts),
    missingParts: Object.freeze(missingParts),
    receivedParts: parts.length,
    receivedBytes,
    ready: parts.length > 0 && missingParts.length === 0,
  });
}

function parsePersistedPart(
  raw: unknown,
  path: string,
  uploadId: string,
): UploadPartRecord {
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  rejectUnknownFields(raw, PART_KEYS, path, stateCorrupt);
  const partNumber = raw['partNumber'];
  if (
    typeof partNumber !== 'number' ||
    !Number.isSafeInteger(partNumber) ||
    partNumber < MIN_UPLOAD_PARTS ||
    partNumber > MAX_UPLOAD_PARTS
  ) {
    stateCorrupt(`${path}.partNumber is out of range`);
  }
  const key = raw['key'];
  if (key !== uploadStagingKey(uploadId, partNumber)) {
    stateCorrupt(`${path}.key does not match the staging key`);
  }
  const bytes = raw['bytes'];
  if (
    typeof bytes !== 'number' ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > MAX_UPLOAD_PART_BYTES
  ) {
    stateCorrupt(`${path}.bytes is out of range`);
  }
  const digest = raw['sha256'];
  if (!isUploadSha256(digest)) stateCorrupt(`${path}.sha256 must be a hex digest`);
  return Object.freeze({ partNumber, key, bytes, sha256: digest });
}

function parsePersistedSession(
  raw: unknown,
  path: string,
  nextSequence: number,
): UploadSession {
  if (!isPlainObject(raw)) stateCorrupt(`${path} must be an object`);
  rejectUnknownFields(raw, RECORD_KEYS, path, stateCorrupt);
  const uploadId = raw['uploadId'];
  if (typeof uploadId !== 'string' || !UPLOAD_ID_PATTERN.test(uploadId)) {
    stateCorrupt(`${path}.uploadId is malformed`);
  }
  if (Number(uploadId.slice(1)) >= nextSequence) {
    stateCorrupt(`${path}.uploadId is not below nextSequence`);
  }
  const tenant = raw['tenant'];
  if (!isBoundedString(tenant, MAX_TENANT_LENGTH)) {
    stateCorrupt(`${path}.tenant must be a non-empty string`);
  }
  const backendId = raw['backendId'];
  if (!isBoundedString(backendId, MAX_BACKEND_ID_LENGTH)) {
    stateCorrupt(`${path}.backendId must be a non-empty string`);
  }
  const key = raw['key'];
  if (!isValidUploadKey(key)) stateCorrupt(`${path}.key is malformed`);
  const partCountRaw = raw['partCount'];
  let partCount: number | null = null;
  if (partCountRaw !== null) {
    if (
      typeof partCountRaw !== 'number' ||
      !Number.isSafeInteger(partCountRaw) ||
      partCountRaw < MIN_UPLOAD_PARTS ||
      partCountRaw > MAX_UPLOAD_PARTS
    ) {
      stateCorrupt(`${path}.partCount is out of range`);
    }
    partCount = partCountRaw;
  }
  const bytesRaw = raw['bytes'];
  let bytes: number | null = null;
  if (bytesRaw !== null) {
    if (
      typeof bytesRaw !== 'number' ||
      !Number.isSafeInteger(bytesRaw) ||
      bytesRaw < 1 ||
      bytesRaw > MAX_UPLOAD_TOTAL_BYTES
    ) {
      stateCorrupt(`${path}.bytes is out of range`);
    }
    bytes = bytesRaw;
  }
  const sha256Raw = raw['sha256'];
  let digest: string | null = null;
  if (sha256Raw !== null) {
    if (!isUploadSha256(sha256Raw)) stateCorrupt(`${path}.sha256 must be a hex digest`);
    digest = sha256Raw;
  }
  const ifMatchRaw = raw['ifMatch'];
  let ifMatch: string | null = null;
  if (ifMatchRaw !== null) {
    if (!isUploadEtag(ifMatchRaw)) stateCorrupt(`${path}.ifMatch must be a quoted ETag`);
    ifMatch = ifMatchRaw;
  }
  const ifNoneMatch = raw['ifNoneMatch'];
  if (typeof ifNoneMatch !== 'boolean') stateCorrupt(`${path}.ifNoneMatch must be a boolean`);
  if (ifNoneMatch && ifMatch !== null) {
    stateCorrupt(`${path} combines ifMatch with ifNoneMatch`);
  }
  const createdAt = raw['createdAt'];
  if (!isIsoTimestamp(createdAt)) stateCorrupt(`${path}.createdAt must be an ISO timestamp`);
  const expiresAt = raw['expiresAt'];
  if (!isIsoTimestamp(expiresAt)) stateCorrupt(`${path}.expiresAt must be an ISO timestamp`);
  if (Date.parse(expiresAt) <= Date.parse(createdAt)) {
    stateCorrupt(`${path}.expiresAt must be later than createdAt`);
  }
  const rawParts = raw['parts'];
  if (!Array.isArray(rawParts)) stateCorrupt(`${path}.parts must be an array`);
  if (rawParts.length > MAX_UPLOAD_PARTS) stateCorrupt(`${path}.parts holds too many entries`);
  const seen = new Set<number>();
  const parts: UploadPartRecord[] = [];
  for (let index = 0; index < rawParts.length; index += 1) {
    const part = parsePersistedPart(rawParts[index], `${path}.parts[${index}]`, uploadId);
    if (seen.has(part.partNumber)) stateCorrupt(`${path}.parts repeats part ${part.partNumber}`);
    if (partCount !== null && part.partNumber > partCount) {
      stateCorrupt(`${path}.parts holds part ${part.partNumber} above partCount`);
    }
    seen.add(part.partNumber);
    parts.push(part);
  }
  return Object.freeze({
    uploadId,
    tenant,
    backendId,
    key,
    partCount,
    bytes,
    sha256: digest,
    ifMatch,
    ifNoneMatch,
    createdAt,
    expiresAt,
    parts: Object.freeze(parts),
  });
}

function parseUploadStateDocument(raw: unknown): ParsedState {
  if (!isPlainObject(raw)) stateCorrupt('upload state must be an object');
  rejectUnknownFields(raw, STATE_KEYS, 'upload state', stateCorrupt);
  const schema = raw['schema'];
  if (
    typeof schema !== 'number' ||
    !(STORAGE_UPLOADS_READABLE_SCHEMAS as readonly number[]).includes(schema)
  ) {
    stateCorrupt('upload state schema is not supported');
  }
  const nextSequence = raw['nextSequence'];
  if (!isPositiveSafeInteger(nextSequence)) {
    stateCorrupt('upload state nextSequence must be a positive integer');
  }
  const uploads = raw['uploads'];
  if (!Array.isArray(uploads)) stateCorrupt('upload state uploads must be an array');
  if (uploads.length > MAX_STORAGE_UPLOADS) stateCorrupt('upload state holds too many sessions');
  const seen = new Set<string>();
  const parsed: UploadSession[] = [];
  for (let index = 0; index < uploads.length; index += 1) {
    const session = parsePersistedSession(uploads[index], `upload state uploads[${index}]`, nextSequence);
    if (seen.has(session.uploadId)) stateCorrupt(`upload state repeats ${session.uploadId}`);
    seen.add(session.uploadId);
    parsed.push(session);
  }
  return { nextSequence, uploads: parsed };
}

/**
 * Persistent catalog of multipart upload sessions. Metadata is written
 * atomically with mode `0600`; a malformed state file is refused at
 * construction instead of being silently dropped. A per-catalog promise chain
 * serializes conditional completions that target the same backend key.
 */
export class UploadCatalog {
  readonly #sessions = new Map<string, UploadSession>();
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #file: string | null;
  readonly #nowMs: () => number;
  #nextSequence = 1;

  constructor(options: UploadCatalogOptions = {}) {
    this.#file = options.file ?? null;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    if (this.#file !== null) this.#load(this.#file);
  }

  /** Current clock reading in epoch milliseconds. */
  nowMs(): number {
    return this.#nowMs();
  }

  /** Reserve the next sequential upload identifier. */
  nextUploadId(): { readonly uploadId: string; readonly sequence: number } {
    const sequence = this.#nextSequence;
    this.#nextSequence = sequence + 1;
    return Object.freeze({ uploadId: `u${sequence}`, sequence });
  }

  /** Record a newly created upload session. */
  add(session: UploadSession): UploadSession {
    if (this.#sessions.size >= MAX_STORAGE_UPLOADS) {
      throw new NovaError('E_UPLOAD_LIMIT', 'upload catalog is full');
    }
    if (this.#sessions.has(session.uploadId)) {
      invalid(`upload session ${session.uploadId} already exists`);
    }
    this.#sessions.set(session.uploadId, session);
    try {
      this.#persist();
    } catch (error) {
      this.#sessions.delete(session.uploadId);
      throw error;
    }
    return session;
  }

  /** Stored session visible to `tenant`, or `null` when absent or foreign. */
  get(tenant: string, uploadId: string): UploadSession | null {
    if (!UPLOAD_ID_PATTERN.test(uploadId)) return null;
    const session = this.#sessions.get(uploadId);
    if (session === undefined) return null;
    if (session.tenant !== tenant) return null;
    return session;
  }

  /** Sessions of `tenant`, ordered by upload sequence ascending. */
  list(tenant: string): readonly UploadSession[] {
    const sessions: UploadSession[] = [];
    for (const session of this.#sessions.values()) {
      if (session.tenant !== tenant) continue;
      sessions.push(session);
    }
    sessions.sort(
      (left, right) => Number(left.uploadId.slice(1)) - Number(right.uploadId.slice(1)),
    );
    return Object.freeze(sessions);
  }

  /** Record or replace one staged part; returns the updated session or `null`. */
  recordPart(
    tenant: string,
    uploadId: string,
    part: UploadPartRecord,
  ): UploadSession | null {
    const session = this.get(tenant, uploadId);
    if (session === null) return null;
    const nextParts = session.parts
      .filter((existing) => existing.partNumber !== part.partNumber)
      .concat([part])
      .sort((left, right) => left.partNumber - right.partNumber);
    const updated: UploadSession = Object.freeze({
      ...session,
      parts: Object.freeze(nextParts),
    });
    this.#sessions.set(uploadId, updated);
    try {
      this.#persist();
    } catch (error) {
      this.#sessions.set(uploadId, session);
      throw error;
    }
    return updated;
  }

  /** Remove a session from the catalog; returns the removed record or `null`. */
  remove(tenant: string, uploadId: string): UploadSession | null {
    const session = this.get(tenant, uploadId);
    if (session === null) return null;
    this.#sessions.delete(uploadId);
    try {
      this.#persist();
    } catch (error) {
      this.#sessions.set(uploadId, session);
      throw error;
    }
    return session;
  }

  /** Sessions of `tenant` whose expiry is at or before `nowMs`. */
  expired(nowMs: number, tenant: string): readonly UploadSession[] {
    const due: UploadSession[] = [];
    for (const session of this.#sessions.values()) {
      if (session.tenant !== tenant) continue;
      if (Date.parse(session.expiresAt) > nowMs) continue;
      due.push(session);
    }
    due.sort((left, right) => Number(left.uploadId.slice(1)) - Number(right.uploadId.slice(1)));
    return Object.freeze(due);
  }

  /** Remove several sessions after their staging objects were deleted. */
  removeAll(uploadIds: readonly string[]): void {
    if (uploadIds.length === 0) return;
    const removed: UploadSession[] = [];
    for (const uploadId of uploadIds) {
      const session = this.#sessions.get(uploadId);
      if (session === undefined) continue;
      this.#sessions.delete(uploadId);
      removed.push(session);
    }
    try {
      this.#persist();
    } catch (error) {
      for (const session of removed) {
        this.#sessions.set(session.uploadId, session);
      }
      throw error;
    }
  }

  /** Run `task` after every earlier task registered on `scope` settled. */
  runExclusive<T>(scope: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(scope) ?? Promise.resolve();
    const run = previous.then(() => task());
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(scope, tail);
    void tail.then(() => {
      if (this.#locks.get(scope) === tail) this.#locks.delete(scope);
    });
    return run;
  }

  #load(file: string): void {
    if (!existsSync(file)) return;
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new NovaError(
        'E_UPLOAD_STATE_FAILED',
        `upload state could not be read: ${describeError(error)}`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      stateCorrupt('upload state is not valid JSON');
    }
    const parsed = parseUploadStateDocument(raw);
    this.#nextSequence = parsed.nextSequence;
    for (const session of parsed.uploads) {
      this.#sessions.set(session.uploadId, session);
    }
  }

  #persist(): void {
    if (this.#file === null) return;
    const uploads = [...this.#sessions.values()].sort((left, right) =>
      left.uploadId.localeCompare(right.uploadId, 'en'),
    );
    const text = canonicalJson({
      schema: STORAGE_UPLOADS_SCHEMA,
      nextSequence: this.#nextSequence,
      uploads,
    });
    const temporary = `${this.#file}.tmp`;
    try {
      writeFileSync(temporary, text, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.#file);
    } catch (error) {
      throw new NovaError(
        'E_UPLOAD_STATE_FAILED',
        `upload state could not be persisted: ${describeError(error)}`,
      );
    }
  }
}

function requireBackend(registry: ObjectStoreRegistry, backendId: string): IStorageBackend {
  const backend = registry.backend(backendId);
  if (backend === null) {
    throw new NovaError(
      'E_UPLOAD_BACKEND_UNAVAILABLE',
      `object store backend ${backendId} is not registered`,
      { backendId },
    );
  }
  return backend;
}

function requireSession(
  catalog: UploadCatalog,
  tenant: string,
  uploadId: string,
  active: boolean,
): UploadSession {
  const session = catalog.get(tenant, uploadId);
  if (session === null) {
    throw new NovaError('E_NOT_FOUND', `upload session ${uploadId} not found`, { uploadId });
  }
  if (active && Date.parse(session.expiresAt) <= catalog.nowMs()) {
    throw new NovaError(
      'E_UPLOAD_EXPIRED',
      `upload session ${uploadId} expired at ${session.expiresAt}`,
      { uploadId, expiresAt: session.expiresAt },
    );
  }
  return session;
}

/** Create a new multipart upload session for one backend key. */
export function createUploadSession(
  catalog: UploadCatalog,
  registry: ObjectStoreRegistry,
  tenant: string,
  body: unknown,
  ttlMs: number,
): UploadSessionView {
  const request = parseUploadCreateBody(body);
  requireBackend(registry, request.backendId);
  const { uploadId } = catalog.nextUploadId();
  const nowMs = catalog.nowMs();
  const session: UploadSession = Object.freeze({
    uploadId,
    tenant,
    backendId: request.backendId,
    key: request.key,
    partCount: request.partCount,
    bytes: request.bytes,
    sha256: request.sha256,
    ifMatch: request.ifMatch,
    ifNoneMatch: request.ifNoneMatch,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    parts: Object.freeze([]),
  });
  catalog.add(session);
  return describeUploadSession(session);
}

/** Read the status view of one active session of `tenant`. */
export function getUploadSession(
  catalog: UploadCatalog,
  tenant: string,
  uploadId: string,
): UploadSessionView {
  return describeUploadSession(requireSession(catalog, tenant, uploadId, true));
}

/** List status views of every session of `tenant`, including expired ones. */
export function listUploadSessions(catalog: UploadCatalog, tenant: string): readonly UploadSessionView[] {
  return Object.freeze(catalog.list(tenant).map((session) => describeUploadSession(session)));
}

/** Upload one verified part of a session and record it in the catalog. */
export async function storeUploadPart(
  catalog: UploadCatalog,
  registry: ObjectStoreRegistry,
  tenant: string,
  uploadId: string,
  partNumberRaw: unknown,
  body: unknown,
  checksumRaw: unknown,
  limits: UploadSizeLimits = {},
  signal?: AbortSignal,
): Promise<UploadPartOutcome> {
  const partNumber = parseUploadPartNumber(partNumberRaw);
  const expectedChecksum = parseUploadPartChecksum(checksumRaw);
  const session = requireSession(catalog, tenant, uploadId, true);
  if (session.partCount !== null && partNumber > session.partCount) {
    invalid(`part number ${partNumber} exceeds declared part count ${session.partCount}`);
  }
  if (!(body instanceof Buffer)) {
    invalid('part body must be raw bytes');
  }
  if (body.length === 0) invalid('part body must not be empty');
  const maxPartBytes = limits.maxPartBytes ?? MAX_UPLOAD_PART_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_UPLOAD_TOTAL_BYTES;
  if (body.length > maxPartBytes) {
    throw new NovaError(
      'E_UPLOAD_TOO_LARGE',
      `part ${partNumber} exceeds ${maxPartBytes} bytes`,
      { partNumber, bytes: body.length, limit: maxPartBytes },
    );
  }
  const actualChecksum = sha256(body);
  if (actualChecksum !== expectedChecksum) {
    throw new NovaError(
      'E_UPLOAD_CHECKSUM_MISMATCH',
      `part ${partNumber} checksum does not match ${UPLOAD_PART_CHECKSUM_HEADER}`,
      { uploadId, partNumber, expected: expectedChecksum, actual: actualChecksum },
    );
  }
  let otherBytes = 0;
  for (const part of session.parts) {
    if (part.partNumber !== partNumber) otherBytes += part.bytes;
  }
  const nextTotal = otherBytes + body.length;
  if (nextTotal > maxTotalBytes) {
    throw new NovaError(
      'E_UPLOAD_TOO_LARGE',
      `upload ${uploadId} would exceed ${maxTotalBytes} bytes`,
      { uploadId, totalBytes: nextTotal, limit: maxTotalBytes },
    );
  }
  if (session.bytes !== null && nextTotal > session.bytes) {
    throw new NovaError(
      'E_UPLOAD_TOO_LARGE',
      `upload ${uploadId} would exceed the declared ${session.bytes} bytes`,
      { uploadId, totalBytes: nextTotal, declaredBytes: session.bytes },
    );
  }
  const backend = requireBackend(registry, session.backendId);
  const existing = session.parts.find((part) => part.partNumber === partNumber);
  if (
    existing !== undefined &&
    existing.sha256 === actualChecksum &&
    existing.bytes === body.length
  ) {
    return Object.freeze({
      stored: false,
      part: existing,
      view: describeUploadSession(session),
    });
  }
  if (signal?.aborted === true) {
    throw new NovaError(
      'E_UPLOAD_WRITE_FAILED',
      `upload part ${partNumber} cancelled`,
      { uploadId, partNumber },
    );
  }
  const stagingKey = uploadStagingKey(uploadId, partNumber);
  const tempDir = mkdtempSync(join(tmpdir(), 'novadb-upload-part-'));
  try {
    const sourcePath = join(tempDir, 'part.bin');
    writeFileSync(sourcePath, body);
    try {
      await uploadStorageObject(backend, sourcePath, stagingKey, signal);
    } catch (error) {
      if (isStorageAbortError(error)) {
        throw new NovaError(
          'E_UPLOAD_WRITE_FAILED',
          `upload part ${partNumber} cancelled`,
          { uploadId, partNumber },
        );
      }
      throw new NovaError(
        'E_UPLOAD_WRITE_FAILED',
        `upload part ${partNumber} write failed: ${describeError(error)}`,
        { uploadId, partNumber },
      );
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  const part: UploadPartRecord = Object.freeze({
    partNumber,
    key: stagingKey,
    bytes: body.length,
    sha256: actualChecksum,
  });
  const updated = catalog.recordPart(tenant, uploadId, part);
  if (updated === null) {
    throw new NovaError('E_NOT_FOUND', `upload session ${uploadId} not found`, { uploadId });
  }
  return Object.freeze({
    stored: true,
    part,
    view: describeUploadSession(updated),
  });
}

function orderedParts(session: UploadSession): {
  readonly parts: readonly UploadPartRecord[];
  readonly missingParts: readonly number[];
} {
  const sorted = [...session.parts].sort((left, right) => left.partNumber - right.partNumber);
  const last = sorted[sorted.length - 1];
  const limit = session.partCount ?? (last === undefined ? 0 : last.partNumber);
  const present = new Set(sorted.map((part) => part.partNumber));
  const missingParts: number[] = [];
  for (let partNumber = 1; partNumber <= limit; partNumber += 1) {
    if (!present.has(partNumber)) missingParts.push(partNumber);
  }
  if (sorted.length === 0 && missingParts.length === 0) missingParts.push(1);
  return { parts: sorted, missingParts };
}

async function deleteStagedParts(
  backend: IStorageBackend,
  session: UploadSession,
): Promise<{ readonly deleted: number; readonly failedKeys: readonly string[] }> {
  let deleted = 0;
  const failedKeys: string[] = [];
  for (const part of session.parts) {
    try {
      await backend.delete(part.key);
      deleted += 1;
    } catch {
      failedKeys.push(part.key);
    }
  }
  return { deleted, failedKeys };
}

async function readCurrentObjectEtag(
  backend: IStorageBackend,
  key: string,
  directory: string,
): Promise<string | null> {
  let listed: Array<{ key: string; size: number; lastModified: string }>;
  try {
    listed = await backend.list(key);
  } catch (error) {
    throw new NovaError(
      'E_UPLOAD_READ_FAILED',
      `target object listing failed: ${describeError(error)}`,
      { key },
    );
  }
  if (!listed.some((entry) => entry.key === key)) return null;
  const targetPath = join(directory, 'current-object.bin');
  try {
    await backend.download(key, targetPath);
  } catch (error) {
    throw new NovaError(
      'E_UPLOAD_READ_FAILED',
      `target object download failed: ${describeError(error)}`,
      { key },
    );
  }
  return formatUploadEtag(sha256(readFileSync(targetPath)));
}

/** Assemble, verify and conditionally commit one active upload session. */
export async function completeUploadSession(
  catalog: UploadCatalog,
  registry: ObjectStoreRegistry,
  tenant: string,
  uploadId: string,
  signal?: AbortSignal,
): Promise<UploadCompleteResult> {
  const session = requireSession(catalog, tenant, uploadId, true);
  const ordered = orderedParts(session);
  if (ordered.missingParts.length > 0) {
    throw new NovaError(
      'E_UPLOAD_INCOMPLETE',
      `upload session ${uploadId} is missing parts ${ordered.missingParts.join(', ')}`,
      { uploadId, missingParts: ordered.missingParts },
    );
  }
  const backend = requireBackend(registry, session.backendId);
  if (signal?.aborted === true) {
    throw new NovaError(
      'E_UPLOAD_WRITE_FAILED',
      `upload ${uploadId} cancelled before completion`,
      { uploadId },
    );
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'novadb-upload-complete-'));
  try {
    const assembledPath = join(tempDir, 'assembled.bin');
    const hash = createHash('sha256');
    let totalBytes = 0;
    const fd = openSync(assembledPath, 'w');
    try {
      for (let index = 0; index < ordered.parts.length; index += 1) {
        const part = ordered.parts[index]!;
        const partPath = join(tempDir, `part-${part.partNumber}.bin`);
        try {
          await backend.download(part.key, partPath);
        } catch (error) {
          throw new NovaError(
            'E_UPLOAD_READ_FAILED',
            `staged part ${part.partNumber} download failed: ${describeError(error)}`,
            { uploadId, partNumber: part.partNumber },
          );
        }
        const data = readFileSync(partPath);
        const actualDigest = sha256(data);
        if (data.length !== part.bytes || actualDigest !== part.sha256) {
          throw new NovaError(
            'E_UPLOAD_CHECKSUM_MISMATCH',
            `staged part ${part.partNumber} failed verification`,
            {
              uploadId,
              partNumber: part.partNumber,
              expected: part.sha256,
              actual: actualDigest,
            },
          );
        }
        totalBytes += data.length;
        hash.update(data);
        writeSync(fd, data);
      }
    } finally {
      closeSync(fd);
    }
    const assembledDigest = hash.digest('hex');
    if (session.bytes !== null && totalBytes !== session.bytes) {
      throw new NovaError(
        'E_UPLOAD_CHECKSUM_MISMATCH',
        `upload ${uploadId} produced ${totalBytes} bytes instead of ${session.bytes}`,
        { uploadId, expectedBytes: session.bytes, actualBytes: totalBytes },
      );
    }
    if (session.sha256 !== null && assembledDigest !== session.sha256) {
      throw new NovaError(
        'E_UPLOAD_CHECKSUM_MISMATCH',
        `upload ${uploadId} digest does not match the declared sha256`,
        { uploadId, expected: session.sha256, actual: assembledDigest },
      );
    }
    const etag = formatUploadEtag(assembledDigest);
    const scope = `${session.backendId}\u0000${session.key}`;
    await catalog.runExclusive(scope, async () => {
      const currentEtag = await readCurrentObjectEtag(backend, session.key, tempDir);
      if (session.ifNoneMatch && currentEtag !== null) {
        throw new NovaError(
          'E_PRECONDITION_FAILED',
          `upload ${uploadId} requires absent target key ${session.key}`,
          { uploadId, key: session.key, currentEtag },
        );
      }
      if (session.ifMatch !== null && currentEtag !== session.ifMatch) {
        throw new NovaError(
          'E_PRECONDITION_FAILED',
          `upload ${uploadId} target ETag ${currentEtag ?? 'null'} does not match ${session.ifMatch}`,
          { uploadId, key: session.key, expectedEtag: session.ifMatch, currentEtag },
        );
      }
      try {
        throwIfStorageAborted(signal, `upload ${uploadId}`);
        await uploadStorageObject(backend, assembledPath, session.key, signal);
      } catch (error) {
        if (isStorageAbortError(error)) {
          throw new NovaError(
            'E_UPLOAD_WRITE_FAILED',
            `upload ${uploadId} cancelled during final write`,
            { uploadId, key: session.key },
          );
        }
        throw new NovaError(
          'E_UPLOAD_WRITE_FAILED',
          `upload ${uploadId} final write failed: ${describeError(error)}`,
          { uploadId, key: session.key },
        );
      }
    });
    const cleanup = await deleteStagedParts(backend, session);
    catalog.remove(tenant, uploadId);
    return Object.freeze({
      uploadId,
      backendId: session.backendId,
      key: session.key,
      etag,
      bytes: totalBytes,
      sha256: assembledDigest,
      parts: ordered.parts.length,
      stagedDeleted: cleanup.failedKeys.length === 0,
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Abort one session and remove its staged objects. */
export async function abortUploadSession(
  catalog: UploadCatalog,
  registry: ObjectStoreRegistry,
  tenant: string,
  uploadId: string,
): Promise<UploadAbortResult> {
  const session = requireSession(catalog, tenant, uploadId, false);
  const backend = requireBackend(registry, session.backendId);
  const cleanup = await deleteStagedParts(backend, session);
  if (cleanup.failedKeys.length > 0) {
    throw new NovaError(
      'E_UPLOAD_CLEANUP_FAILED',
      `upload ${uploadId} staged part cleanup failed`,
      { uploadId, failedKeys: cleanup.failedKeys },
    );
  }
  catalog.remove(tenant, uploadId);
  return Object.freeze({
    uploadId,
    aborted: true,
    removedParts: cleanup.deleted,
  });
}

/** Delete staged objects and drop every expired session of `tenant`. */
export async function recycleUploadSessions(
  catalog: UploadCatalog,
  registry: ObjectStoreRegistry,
  tenant: string,
): Promise<UploadRecycleResult> {
  const due = catalog.expired(catalog.nowMs(), tenant);
  const recycled: string[] = [];
  const failed: UploadRecycleFailure[] = [];
  for (const session of due) {
    const backend = registry.backend(session.backendId);
    if (backend === null) {
      failed.push(
        Object.freeze({
          uploadId: session.uploadId,
          code: 'E_UPLOAD_BACKEND_UNAVAILABLE',
          message: `object store backend ${session.backendId} is not registered`,
        }),
      );
      continue;
    }
    const cleanup = await deleteStagedParts(backend, session);
    if (cleanup.failedKeys.length > 0) {
      failed.push(
        Object.freeze({
          uploadId: session.uploadId,
          code: 'E_UPLOAD_CLEANUP_FAILED',
          message: `staged part cleanup failed for ${cleanup.failedKeys.length} parts`,
        }),
      );
      continue;
    }
    recycled.push(session.uploadId);
  }
  if (recycled.length > 0) catalog.removeAll(recycled);
  return Object.freeze({
    recycled: Object.freeze(recycled),
    failed: Object.freeze(failed),
  });
}
