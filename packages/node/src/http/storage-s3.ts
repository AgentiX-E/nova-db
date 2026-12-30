import { createHash, createHmac } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { NovaError } from '../errors.ts';
import {
  createStorageAbortError,
  isStorageAbortError,
  sleepWithStorageAbort,
  throwIfStorageAborted,
} from './storage-abort.ts';
import {
  BUILTIN_OBJECT_STORE_PACKAGE,
  MAX_OBJECT_STORE_KEY_LENGTH,
} from './storage-backends.ts';
import type { ObjectStoreBackendRegistration } from './storage-registry.ts';
import {
  MAX_OBJECT_STORE_REQUEST_BUDGET,
  MIN_OBJECT_STORE_REQUEST_BUDGET,
} from './storage-tiers.ts';

/** Default AWS region when the deployment does not declare one. */
export const S3_DEFAULT_REGION = 'us-east-1';

/** Default cap on concurrent in-flight S3 requests. */
export const S3_DEFAULT_REQUEST_BUDGET = 4;

/** Default per-attempt timeout in milliseconds. */
export const S3_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Default total attempts per S3 operation, including the first attempt. */
export const S3_DEFAULT_MAX_ATTEMPTS = 3;

/** Default base delay of the exponential retry backoff in milliseconds. */
export const S3_DEFAULT_RETRY_BASE_DELAY_MS = 100;

/** Default cap of any retry or Retry-After delay in milliseconds. */
export const S3_DEFAULT_RETRY_MAX_DELAY_MS = 5_000;

/** Upper bound on configured attempts per operation. */
export const S3_MAX_ATTEMPTS = 8;

/** Upper bound on the per-attempt timeout in milliseconds. */
export const S3_MAX_REQUEST_TIMEOUT_MS = 600_000;

/** Upper bound on any retry delay in milliseconds. */
export const S3_MAX_RETRY_DELAY_MS = 60_000;

/** Page size requested from `ListObjectsV2`. */
export const S3_MAX_LIST_KEYS = 1000;

/** Registry routing name used by `createS3ObjectStoreRegistration`. */
export const S3_REGISTRATION_NAME = 'novadb-s3';

const BUCKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const REGION_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const UNSAFE_KEY_CHARACTERS = /[\\\u0000-\u001f\u007f]/;
const SIGNING_ALGORITHM = 'AWS4-HMAC-SHA256';
const SIGNING_SERVICE = 's3';
const TERMINATOR = 'aws4_request';
const DOWNLOAD_PARTIAL_SUFFIX = '.partial';
const EMPTY_PAYLOAD_HASH = createHash('sha256').update('').digest('hex');
const TRANSPORT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

/** Static access key material for one S3-compatible endpoint. */
export interface S3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

/**
 * Supplies credentials for a request. Called once per attempt so rotating STS
 * credentials or short-lived tokens never have to be baked into options.
 */
export type S3CredentialsProvider = () => S3Credentials | Promise<S3Credentials>;

/** Addressing style used to place the bucket in the request. */
export type S3AddressingStyle = 'path' | 'virtual';

/** Configuration of an S3-compatible object store backend. */
export interface S3ObjectStoreOptions {
  /** Bucket the backend reads and writes. */
  readonly bucket: string;
  /** Signing region; defaults to `us-east-1`. */
  readonly region?: string;
  /** Endpoint origin; defaults to `https://s3.<region>.amazonaws.com`. */
  readonly endpoint?: string;
  /** `path` (default) puts the bucket in the path, `virtual` in the host. */
  readonly addressing?: S3AddressingStyle;
  /** Static credentials or a provider invoked for every attempt. */
  readonly credentials: S3Credentials | S3CredentialsProvider;
  /** Cap on concurrent in-flight requests; defaults to 4. */
  readonly requestBudget?: number;
  /** Per-attempt timeout in milliseconds; defaults to 30000. */
  readonly requestTimeoutMs?: number;
  /** Total attempts per operation; defaults to 3. */
  readonly maxAttempts?: number;
  /** Base delay of the exponential retry backoff; defaults to 100 ms. */
  readonly retryBaseDelayMs?: number;
  /** Upper bound of any retry or Retry-After delay; defaults to 5000 ms. */
  readonly retryMaxDelayMs?: number;
  /** Optional PEM CA certificate for private HTTPS endpoints. */
  readonly tlsCa?: string;
}

/** Registration helper options: backend options plus routing metadata. */
export interface S3ObjectStoreRegistrationOptions extends S3ObjectStoreOptions {
  readonly name?: string;
  readonly package?: string;
  readonly priority?: number;
  readonly configEpoch?: number;
  readonly globalEpoch?: number;
}

/** Failure raised by an S3 operation after retries are exhausted. */
export class S3ObjectStoreError extends Error {
  /** HTTP status of the failing response, or `null` for transport failures. */
  readonly status: number | null;
  /** S3 error code or transport error code when one was reported. */
  readonly code: string | null;

  constructor(message: string, status: number | null, code: string | null) {
    super(message);
    this.name = 'S3ObjectStoreError';
    this.status = status;
    this.code = code;
  }
}

type S3QueryEntry = readonly [string, string];
type S3HttpMethod = 'GET' | 'PUT' | 'DELETE' | 'HEAD';

interface S3AttemptMeta {
  readonly method: S3HttpMethod;
  readonly path: string;
  readonly query: readonly S3QueryEntry[];
  readonly payloadHash: string;
  readonly sourcePath?: string;
  readonly contentLength?: number;
}

interface S3ListEntry {
  readonly key: string;
  readonly size: number;
  readonly lastModified: string;
}

type S3ListPage =
  | { readonly truncated: false; readonly entries: readonly S3ListEntry[] }
  | {
      readonly truncated: true;
      readonly entries: readonly S3ListEntry[];
      readonly continuationToken: string;
    };

class AttemptFailure extends Error {
  readonly status: number | null;
  readonly code: string | null;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    status: number | null,
    code: string | null,
    retryable: boolean,
    retryAfterMs: number | null,
  ) {
    super(message);
    this.name = 'AttemptFailure';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => {
    return `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

function encodeKeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmacSha256(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function buildCanonicalQuery(query: readonly S3QueryEntry[]): string {
  return query
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort((left, right) => compareText(left[0], right[0]) || compareText(left[1], right[1]))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

function requireInteger(
  value: unknown,
  label: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`s3 ${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateCredentials(value: unknown): S3Credentials {
  if (typeof value !== 'object' || value === null) invalid('s3 credentials must be an object');
  const record = value as Record<string, unknown>;
  const accessKeyId = record['accessKeyId'];
  const secretAccessKey = record['secretAccessKey'];
  if (typeof accessKeyId !== 'string' || accessKeyId.length === 0) {
    invalid('s3 credentials accessKeyId must be a non-empty string');
  }
  if (typeof secretAccessKey !== 'string' || secretAccessKey.length === 0) {
    invalid('s3 credentials secretAccessKey must be a non-empty string');
  }
  const sessionToken = record['sessionToken'];
  if (sessionToken !== undefined && (typeof sessionToken !== 'string' || sessionToken.length === 0)) {
    invalid('s3 credentials sessionToken must be a non-empty string when present');
  }
  return Object.freeze({
    accessKeyId,
    secretAccessKey,
    ...(sessionToken === undefined ? {} : { sessionToken }),
  });
}

function parseEndpoint(value: unknown, region: string): URL {
  const raw = value === undefined ? `https://s3.${region}.amazonaws.com` : value;
  if (typeof raw !== 'string' || raw.length === 0) invalid('s3 endpoint must be a non-empty string');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid('s3 endpoint must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    invalid('s3 endpoint must use http or https');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    invalid('s3 endpoint must not embed credentials');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    invalid('s3 endpoint must not carry a query or fragment');
  }
  if (url.pathname !== '/') invalid('s3 endpoint must not carry a path');
  return url;
}

function validateObjectKey(value: unknown, label: string): string {
  if (typeof value !== 'string') invalid(`${label} must be a string`);
  if (value.length === 0 || value.length > MAX_OBJECT_STORE_KEY_LENGTH) {
    invalid(`${label} length is out of range`);
  }
  if (UNSAFE_KEY_CHARACTERS.test(value)) {
    invalid(`${label} contains control characters or backslashes`);
  }
  for (const segment of value.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      invalid(`${label} contains an invalid path segment`);
    }
  }
  return value;
}

function validatePrefix(value: unknown): string {
  if (typeof value !== 'string') invalid('object key prefix must be a string');
  if (value.length > MAX_OBJECT_STORE_KEY_LENGTH) {
    invalid('object key prefix length is out of range');
  }
  if (UNSAFE_KEY_CHARACTERS.test(value)) {
    invalid('object key prefix contains control characters or backslashes');
  }
  if (value.length === 0) return '';
  const body = value.endsWith('/') ? value.slice(0, -1) : value;
  if (body.length === 0) invalid('object key prefix contains an invalid path segment');
  for (const segment of body.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      invalid('object key prefix contains an invalid path segment');
    }
  }
  return value;
}

function decodeXmlText(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      if (codePoint >= 0 && codePoint <= 0x10ffff) return String.fromCodePoint(codePoint);
      return match;
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      if (codePoint >= 0 && codePoint <= 0x10ffff) return String.fromCodePoint(codePoint);
      return match;
    }
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        return match;
    }
  });
}

function tagText(xml: string, tag: string): string | null {
  const open = `<${tag}>`;
  const start = xml.indexOf(open);
  if (start === -1) return null;
  const close = `</${tag}>`;
  const end = xml.indexOf(close, start + open.length);
  if (end === -1) return null;
  return decodeXmlText(xml.slice(start + open.length, end));
}

function malformedList(detail: string): never {
  throw new AttemptFailure(
    `s3 list response is malformed: ${detail}`,
    null,
    'MalformedListResponse',
    false,
    null,
  );
}

function parseListBucketPage(xml: string): S3ListPage {
  if (!xml.includes('<ListBucketResult')) malformedList('missing ListBucketResult root');
  const truncatedText = tagText(xml, 'IsTruncated');
  if (truncatedText !== 'true' && truncatedText !== 'false') {
    malformedList('missing or invalid IsTruncated');
  }
  const entries: S3ListEntry[] = [];
  const openTag = '<Contents>';
  const closeTag = '</Contents>';
  let cursor = 0;
  for (;;) {
    const start = xml.indexOf(openTag, cursor);
    if (start === -1) break;
    const end = xml.indexOf(closeTag, start + openTag.length);
    if (end === -1) malformedList('unterminated Contents element');
    const block = xml.slice(start + openTag.length, end);
    const key = tagText(block, 'Key');
    if (key === null || key.length === 0) malformedList('Contents is missing Key');
    const sizeText = tagText(block, 'Size');
    if (sizeText === null || !/^[0-9]+$/.test(sizeText)) malformedList('Contents Size is invalid');
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size)) malformedList('Contents Size is out of range');
    const lastModified = tagText(block, 'LastModified');
    if (lastModified === null || lastModified.length === 0) {
      malformedList('Contents is missing LastModified');
    }
    entries.push(Object.freeze({ key, size, lastModified }));
    cursor = end + closeTag.length;
  }
  if (truncatedText === 'true') {
    const token = tagText(xml, 'NextContinuationToken');
    if (token === null || token.length === 0) {
      malformedList('truncated listing is missing NextContinuationToken');
    }
    return { truncated: true, entries, continuationToken: token };
  }
  return { truncated: false, entries };
}

function parseErrorBody(body: string): { code: string | null; detail: string | null } {
  if (!body.includes('<Error')) return { code: null, detail: null };
  return { code: tagText(body, 'Code'), detail: tagText(body, 'Message') };
}

function parseRetryAfter(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^[0-9]+$/.test(trimmed)) return null;
  return Number(trimmed) * 1000;
}

function httpFailure(
  method: S3HttpMethod,
  path: string,
  response: IncomingMessage,
  body: string,
): AttemptFailure {
  const status = Number(response.statusCode);
  const parsed = parseErrorBody(body);
  const parts = [`s3 ${method} ${path} failed with HTTP ${status}`];
  if (parsed.code !== null) parts.push(parsed.code);
  if (parsed.detail !== null) parts.push(parsed.detail);
  const retryable = status >= 500 || status === 408 || status === 429;
  return new AttemptFailure(
    parts.join(': '),
    status,
    parsed.code,
    retryable,
    parseRetryAfter(response.headers['retry-after']),
  );
}

function transportFailure(
  method: string,
  path: string,
  error: unknown,
  timedOut: boolean,
  timeoutMs: number,
): AttemptFailure {
  if (timedOut) {
    return new AttemptFailure(
      `s3 ${method} ${path} timed out after ${timeoutMs} ms`,
      null,
      'ETIMEDOUT',
      true,
      null,
    );
  }
  const detail = error instanceof Error ? error : new Error(String(error));
  const rawCode = (detail as NodeJS.ErrnoException).code;
  const code = typeof rawCode === 'string' ? rawCode : null;
  const message = detail.message;
  const retryable =
    (code !== null && TRANSPORT_ERROR_CODES.has(code)) ||
    message === 'aborted' ||
    message.includes('socket hang up') ||
    message.includes('Premature close');
  return new AttemptFailure(`s3 ${method} ${path} failed: ${message}`, null, code, retryable, null);
}

async function collectText(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

class RequestBudget {
  #available: number;
  readonly #waiters: Array<() => void> = [];

  constructor(limit: number) {
    this.#available = limit;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#available === 0) {
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve);
      });
    } else {
      this.#available -= 1;
    }
    try {
      return await task();
    } finally {
      const next = this.#waiters.shift();
      if (next !== undefined) next();
      else this.#available += 1;
    }
  }
}

/**
 * S3-compatible object store implementing the six-method storage backend
 * contract over signed HTTP requests (AWS Signature Version 4).
 *
 * Requests carry `x-amz-content-sha256`, `x-amz-date` and an `Authorization`
 * header computed from the canonical request; a session token is signed when
 * the provider supplies one. Each attempt runs under a concurrency budget and
 * a hard timeout. Retryable responses (408, 429, 5xx) and transport failures
 * are retried with exponential backoff or the server's `Retry-After` delay,
 * capped by `retryMaxDelayMs`. Uploads stream from disk after hashing the
 * payload; downloads stream into a `.partial` sibling and rename into place so
 * an interrupted transfer never appears as a finished object.
 */
export class S3ObjectStoreBackend implements IStorageBackend {
  readonly name = 's3';
  readonly #bucket: string;
  readonly #region: string;
  readonly #endpoint: URL;
  readonly #addressing: S3AddressingStyle;
  readonly #host: string;
  readonly #tlsServername: string;
  readonly #tlsCa: string | undefined;
  readonly #credentials: S3CredentialsProvider;
  readonly #budget: RequestBudget;
  readonly #requestTimeoutMs: number;
  readonly #maxAttempts: number;
  readonly #retryBaseDelayMs: number;
  readonly #retryMaxDelayMs: number;

  constructor(options: S3ObjectStoreOptions) {
    if (typeof options !== 'object' || options === null) {
      invalid('s3 object store options must be an object');
    }
    const bucket = options.bucket;
    if (typeof bucket !== 'string' || !BUCKET_PATTERN.test(bucket)) {
      invalid('s3 bucket is malformed');
    }
    const region = options.region ?? S3_DEFAULT_REGION;
    if (typeof region !== 'string' || !REGION_PATTERN.test(region)) {
      invalid('s3 region is malformed');
    }
    const endpoint = parseEndpoint(options.endpoint, region);
    const addressing = options.addressing ?? 'path';
    if (addressing !== 'path' && addressing !== 'virtual') {
      invalid("s3 addressing must be 'path' or 'virtual'");
    }
    const credentialsOption = options.credentials;
    let credentials: S3CredentialsProvider;
    if (typeof credentialsOption === 'function') {
      credentials = credentialsOption;
    } else {
      const staticCredentials = validateCredentials(credentialsOption);
      credentials = () => staticCredentials;
    }
    const tlsCa = options.tlsCa;
    if (tlsCa !== undefined && (typeof tlsCa !== 'string' || tlsCa.trim().length === 0)) {
      invalid('s3 tlsCa must be a non-empty PEM string');
    }
    const requestBudget = requireInteger(
      options.requestBudget,
      'requestBudget',
      MIN_OBJECT_STORE_REQUEST_BUDGET,
      MAX_OBJECT_STORE_REQUEST_BUDGET,
      S3_DEFAULT_REQUEST_BUDGET,
    );
    const requestTimeoutMs = requireInteger(
      options.requestTimeoutMs,
      'requestTimeoutMs',
      1,
      S3_MAX_REQUEST_TIMEOUT_MS,
      S3_DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const maxAttempts = requireInteger(
      options.maxAttempts,
      'maxAttempts',
      1,
      S3_MAX_ATTEMPTS,
      S3_DEFAULT_MAX_ATTEMPTS,
    );
    const retryBaseDelayMs = requireInteger(
      options.retryBaseDelayMs,
      'retryBaseDelayMs',
      0,
      S3_MAX_RETRY_DELAY_MS,
      S3_DEFAULT_RETRY_BASE_DELAY_MS,
    );
    const retryMaxDelayMs = requireInteger(
      options.retryMaxDelayMs,
      'retryMaxDelayMs',
      0,
      S3_MAX_RETRY_DELAY_MS,
      S3_DEFAULT_RETRY_MAX_DELAY_MS,
    );
    if (retryBaseDelayMs > retryMaxDelayMs) {
      invalid('s3 retryBaseDelayMs must not exceed retryMaxDelayMs');
    }
    const portSuffix = endpoint.port.length > 0 ? `:${endpoint.port}` : '';
    const hostName = addressing === 'virtual' ? `${bucket}.${endpoint.hostname}` : endpoint.hostname;
    this.#bucket = bucket;
    this.#region = region;
    this.#endpoint = endpoint;
    this.#addressing = addressing;
    this.#host = addressing === 'virtual' ? `${hostName}${portSuffix}` : endpoint.host;
    this.#tlsServername = hostName;
    this.#tlsCa = tlsCa;
    this.#credentials = credentials;
    this.#budget = new RequestBudget(requestBudget);
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#maxAttempts = maxAttempts;
    this.#retryBaseDelayMs = retryBaseDelayMs;
    this.#retryMaxDelayMs = retryMaxDelayMs;
  }

  async upload(sourcePath: string, destKey: string, signal?: AbortSignal): Promise<void> {
    const key = validateObjectKey(destKey, 'object key');
    throwIfStorageAborted(signal, `s3 upload ${key}`);
    const info = await stat(sourcePath);
    if (!info.isFile()) invalid('object source must be a regular file');
    const payloadHash = await hashFile(sourcePath);
    await this.#withRetry(
      `upload ${key}`,
      (credentials) =>
        this.#exchange(
          {
            method: 'PUT',
            path: this.#objectPath(key),
            query: [],
            payloadHash,
            sourcePath,
            contentLength: info.size,
          },
          credentials,
          async (response) => {
            await collectText(response);
          },
          signal,
        ),
      this.#maxAttempts,
      signal,
    );
  }

  async download(sourceKey: string, destPath: string): Promise<void> {
    const key = validateObjectKey(sourceKey, 'object key');
    const partialPath = `${destPath}${DOWNLOAD_PARTIAL_SUFFIX}`;
    await mkdir(dirname(destPath), { recursive: true });
    await this.#withRetry(`download ${key}`, (credentials) =>
      this.#exchange(
        {
          method: 'GET',
          path: this.#objectPath(key),
          query: [],
          payloadHash: EMPTY_PAYLOAD_HASH,
        },
        credentials,
        async (response) => {
          try {
            await pipeline(response, createWriteStream(partialPath));
            await rename(partialPath, destPath);
          } catch (error) {
            await rm(partialPath, { force: true });
            throw error;
          }
        },
      ),
    );
  }

  async list(prefix: string): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    const validatedPrefix = validatePrefix(prefix);
    const collected: S3ListEntry[] = [];
    const seenTokens = new Set<string>();
    let continuationToken: string | null = null;
    for (;;) {
      const query: S3QueryEntry[] = [
        ['list-type', '2'],
        ['max-keys', String(S3_MAX_LIST_KEYS)],
      ];
      if (validatedPrefix.length > 0) query.push(['prefix', validatedPrefix]);
      if (continuationToken !== null) query.push(['continuation-token', continuationToken]);
      const page = await this.#withRetry('list objects', (credentials) =>
        this.#exchange(
          {
            method: 'GET',
            path: this.#bucketPath(),
            query,
            payloadHash: EMPTY_PAYLOAD_HASH,
          },
          credentials,
          async (response) => parseListBucketPage(await collectText(response)),
        ),
      );
      collected.push(...page.entries);
      if (!page.truncated) break;
      const next = page.continuationToken;
      if (seenTokens.has(next)) {
        throw new S3ObjectStoreError(
          's3 list response repeated a continuation token',
          null,
          'ListPaginationLoop',
        );
      }
      seenTokens.add(next);
      continuationToken = next;
    }
    collected.sort((left, right) => left.key.localeCompare(right.key));
    return collected;
  }

  async delete(key: string): Promise<void> {
    const validated = validateObjectKey(key, 'object key');
    try {
      await this.#withRetry(`delete ${validated}`, (credentials) =>
        this.#exchange(
          {
            method: 'DELETE',
            path: this.#objectPath(validated),
            query: [],
            payloadHash: EMPTY_PAYLOAD_HASH,
          },
          credentials,
          async (response) => {
            await collectText(response);
          },
        ),
      );
    } catch (error) {
      if (error instanceof S3ObjectStoreError && error.status === 404) return;
      throw error;
    }
  }

  async health(): Promise<{ ok: boolean; message?: string }> {
    try {
      await this.#withRetry(
        'health check',
        (credentials) =>
          this.#exchange(
            {
              method: 'HEAD',
              path: this.#bucketPath(),
              query: [],
              payloadHash: EMPTY_PAYLOAD_HASH,
            },
            credentials,
            async (response) => {
              await collectText(response);
            },
          ),
        1,
      );
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async getUsageBytes(): Promise<number> {
    const entries = await this.list('');
    let total = 0;
    for (const entry of entries) total += entry.size;
    return total;
  }

  #objectPath(key: string): string {
    const encoded = encodeKeyPath(key);
    return this.#addressing === 'path' ? `/${this.#bucket}/${encoded}` : `/${encoded}`;
  }

  #bucketPath(): string {
    return this.#addressing === 'path' ? `/${this.#bucket}` : '/';
  }

  async #resolveCredentials(): Promise<S3Credentials> {
    const resolved = await this.#credentials();
    return validateCredentials(resolved);
  }

  #signedHeaders(meta: S3AttemptMeta, credentials: S3Credentials): Record<string, string> {
    const now = new Date();
    const amzDate = formatAmzDate(now);
    const dateStamp = amzDate.slice(0, 8);
    const headers: Record<string, string> = {
      host: this.#host,
      'x-amz-content-sha256': meta.payloadHash,
      'x-amz-date': amzDate,
    };
    if (meta.contentLength !== undefined) headers['content-length'] = String(meta.contentLength);
    if (credentials.sessionToken !== undefined) {
      headers['x-amz-security-token'] = credentials.sessionToken;
    }
    const headerNames = Object.keys(headers).sort();
    const canonicalHeaders = headerNames
      .map((name) => `${name}:${headers[name]!}\n`)
      .join('');
    const signedHeaders = headerNames.join(';');
    const canonicalQuery = buildCanonicalQuery(meta.query);
    const canonicalRequest = [
      meta.method,
      meta.path,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      meta.payloadHash,
    ].join('\n');
    const scope = `${dateStamp}/${this.#region}/${SIGNING_SERVICE}/${TERMINATOR}`;
    const stringToSign = [
      SIGNING_ALGORITHM,
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join('\n');
    const dateKey = hmacSha256(`AWS4${credentials.secretAccessKey}`, dateStamp);
    const regionKey = hmacSha256(dateKey, this.#region);
    const serviceKey = hmacSha256(regionKey, SIGNING_SERVICE);
    const signingKey = hmacSha256(serviceKey, TERMINATOR);
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    return {
      ...headers,
      authorization: `${SIGNING_ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  async #exchange<T>(
    meta: S3AttemptMeta,
    credentials: S3Credentials,
    consume: (response: IncomingMessage) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const operation = `s3 ${meta.method} ${meta.path}`;
    const controller = new AbortController();
    let timedOut = false;
    let cancelled = false;
    const onAbort = (): void => {
      cancelled = true;
      controller.abort();
    };
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#requestTimeoutMs);
    try {
      throwIfStorageAborted(signal, operation);
      const headers = this.#signedHeaders(meta, credentials);
      const response = await this.#send(meta, headers, controller.signal);
      const status = Number(response.statusCode);
      if (status < 200 || status >= 300) {
        const body = await collectText(response);
        throw httpFailure(meta.method, meta.path, response, body);
      }
      return await consume(response);
    } catch (error) {
      if (cancelled || (!timedOut && isStorageAbortError(error))) {
        throw createStorageAbortError(operation);
      }
      if (error instanceof AttemptFailure) throw error;
      throw transportFailure(meta.method, meta.path, error, timedOut, this.#requestTimeoutMs);
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  async #send(
    meta: S3AttemptMeta,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<IncomingMessage> {
    const query = meta.query.length > 0 ? `?${buildCanonicalQuery(meta.query)}` : '';
    const requestOptions: RequestOptions = {
      protocol: this.#endpoint.protocol,
      hostname: this.#endpoint.hostname,
      method: meta.method,
      path: `${meta.path}${query}`,
      headers,
      signal,
      ...(this.#endpoint.port.length > 0 ? { port: Number(this.#endpoint.port) } : {}),
      ...(this.#endpoint.protocol === 'https:'
        ? {
            servername: this.#tlsServername,
            ...(this.#tlsCa === undefined ? {} : { ca: this.#tlsCa }),
          }
        : {}),
    };
    return await new Promise<IncomingMessage>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const succeed = (response: IncomingMessage): void => {
        if (settled) return;
        settled = true;
        resolve(response);
      };
      const request: ClientRequest = this.#openRequest(requestOptions, succeed);
      request.once('error', fail);
      if (meta.sourcePath === undefined) {
        request.end();
        return;
      }
      const source = createReadStream(meta.sourcePath);
      source.once('error', (error: Error) => {
        request.destroy(error);
      });
      source.pipe(request);
    });
  }

  #openRequest(
    requestOptions: RequestOptions,
    onResponse: (response: IncomingMessage) => void,
  ): ClientRequest {
    if (this.#endpoint.protocol === 'https:') return https.request(requestOptions, onResponse);
    return http.request(requestOptions, onResponse);
  }

  #retryDelayMs(attempt: number, retryAfterMs: number | null): number {
    if (retryAfterMs !== null) return Math.min(this.#retryMaxDelayMs, retryAfterMs);
    const backoff = this.#retryBaseDelayMs * 2 ** (attempt - 1);
    return Math.min(this.#retryMaxDelayMs, backoff);
  }

  async #withRetry<T>(
    operation: string,
    run: (credentials: S3Credentials) => Promise<T>,
    limit: number = this.#maxAttempts,
    signal?: AbortSignal,
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const credentials = await this.#resolveCredentials();
      try {
        return await this.#budget.run(() => run(credentials));
      } catch (error) {
        if (isStorageAbortError(error)) throw error;
        const failure = error as AttemptFailure;
        if (!failure.retryable || attempt >= limit) {
          throw new S3ObjectStoreError(
            `${operation}: ${failure.message}`,
            failure.status,
            failure.code,
          );
        }
        await sleepWithStorageAbort(
          this.#retryDelayMs(attempt, failure.retryAfterMs),
          signal,
          operation,
        );
      }
    }
  }
}

/**
 * Registration helper for an S3-compatible backend. Defaults to routing name
 * `novadb-s3`, package `@agentix-e/novadb-node`, scheme `s3` and zero priority
 * and epochs, mirroring the built-in file and memory registrations.
 */
export function createS3ObjectStoreRegistration(
  options: S3ObjectStoreRegistrationOptions,
): ObjectStoreBackendRegistration {
  const backend = new S3ObjectStoreBackend(options);
  return {
    name: options.name ?? S3_REGISTRATION_NAME,
    package: options.package ?? BUILTIN_OBJECT_STORE_PACKAGE,
    schemes: ['s3'],
    priority: options.priority ?? 0,
    configEpoch: options.configEpoch ?? 0,
    globalEpoch: options.globalEpoch ?? 0,
    backend,
  };
}
