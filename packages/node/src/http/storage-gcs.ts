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

/** Default Google Cloud Storage JSON API origin. */
export const GCS_DEFAULT_ENDPOINT = 'https://storage.googleapis.com';

/** Default cap on concurrent in-flight GCS requests. */
export const GCS_DEFAULT_REQUEST_BUDGET = 4;

/** Default per-attempt timeout in milliseconds. */
export const GCS_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Default total attempts per GCS operation, including the first attempt. */
export const GCS_DEFAULT_MAX_ATTEMPTS = 3;

/** Default base delay of the exponential retry backoff in milliseconds. */
export const GCS_DEFAULT_RETRY_BASE_DELAY_MS = 100;

/** Default cap of any retry or Retry-After delay in milliseconds. */
export const GCS_DEFAULT_RETRY_MAX_DELAY_MS = 5_000;

/** Upper bound on configured attempts per operation. */
export const GCS_MAX_ATTEMPTS = 8;

/** Upper bound on the per-attempt timeout in milliseconds. */
export const GCS_MAX_REQUEST_TIMEOUT_MS = 600_000;

/** Upper bound on any retry delay in milliseconds. */
export const GCS_MAX_RETRY_DELAY_MS = 60_000;

/** Page size requested from `objects.list`. */
export const GCS_MAX_LIST_RESULTS = 1000;

/** Registry routing name used by `createGcsObjectStoreRegistration`. */
export const GCS_REGISTRATION_NAME = 'novadb-gcs';

const BUCKET_PATTERN = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const UNSAFE_KEY_CHARACTERS = /[\\\u0000-\u001f\u007f]/;
const UNSAFE_TOKEN_CHARACTERS = /[\u0000-\u0020\u007f]/;
const DOWNLOAD_PARTIAL_SUFFIX = '.partial';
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

/** OAuth2 bearer token material for one GCS-compatible endpoint. */
export interface GcsCredentials {
  readonly accessToken: string;
}

/**
 * Supplies credentials for a request. Called once per attempt so rotating or
 * short-lived access tokens never have to be baked into options.
 */
export type GcsCredentialsProvider = () => GcsCredentials | Promise<GcsCredentials>;

/** Configuration of a GCS-compatible object store backend. */
export interface GcsObjectStoreOptions {
  /** Bucket the backend reads and writes. */
  readonly bucket: string;
  /** Endpoint origin; defaults to `https://storage.googleapis.com`. */
  readonly endpoint?: string;
  /** Static credentials or a provider invoked for every attempt. */
  readonly credentials: GcsCredentials | GcsCredentialsProvider;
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
export interface GcsObjectStoreRegistrationOptions extends GcsObjectStoreOptions {
  readonly name?: string;
  readonly package?: string;
  readonly priority?: number;
  readonly configEpoch?: number;
  readonly globalEpoch?: number;
}

/** Failure raised by a GCS operation after retries are exhausted. */
export class GcsObjectStoreError extends Error {
  /** HTTP status of the failing response, or `null` for transport failures. */
  readonly status: number | null;
  /** GCS reason code or transport error code when one was reported. */
  readonly code: string | null;

  constructor(message: string, status: number | null, code: string | null) {
    super(message);
    this.name = 'GcsObjectStoreError';
    this.status = status;
    this.code = code;
  }
}

type GcsQueryEntry = readonly [string, string];
type GcsHttpMethod = 'GET' | 'POST' | 'DELETE';

interface GcsAttemptMeta {
  readonly method: GcsHttpMethod;
  readonly path: string;
  readonly query: readonly GcsQueryEntry[];
  readonly sourcePath?: string;
  readonly contentLength?: number;
}

interface GcsListEntry {
  readonly key: string;
  readonly size: number;
  readonly lastModified: string;
}

type GcsListPage =
  | { readonly truncated: false; readonly entries: readonly GcsListEntry[] }
  | {
      readonly truncated: true;
      readonly entries: readonly GcsListEntry[];
      readonly pageToken: string;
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

function buildQuery(query: readonly GcsQueryEntry[]): string {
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
    invalid(`gcs ${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateCredentials(value: unknown): GcsCredentials {
  if (typeof value !== 'object' || value === null) invalid('gcs credentials must be an object');
  const record = value as Record<string, unknown>;
  const accessToken = record['accessToken'];
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    invalid('gcs credentials accessToken must be a non-empty string');
  }
  if (UNSAFE_TOKEN_CHARACTERS.test(accessToken)) {
    invalid('gcs credentials accessToken must not contain whitespace or control characters');
  }
  return Object.freeze({ accessToken });
}

function parseEndpoint(value: unknown): URL {
  const raw = value === undefined ? GCS_DEFAULT_ENDPOINT : value;
  if (typeof raw !== 'string' || raw.length === 0) {
    invalid('gcs endpoint must be a non-empty string');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid('gcs endpoint must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    invalid('gcs endpoint must use http or https');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    invalid('gcs endpoint must not embed credentials');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    invalid('gcs endpoint must not carry a query or fragment');
  }
  if (url.pathname !== '/') invalid('gcs endpoint must not carry a path');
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

function parseErrorBody(body: string): { code: string | null; detail: string | null } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { code: null, detail: null };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { code: null, detail: null };
  }
  const error = (parsed as Record<string, unknown>)['error'];
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return { code: null, detail: null };
  }
  const record = error as Record<string, unknown>;
  const rawDetail = record['message'];
  const detail = typeof rawDetail === 'string' ? rawDetail : null;
  let code: string | null = null;
  const errors = record['errors'];
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0];
    if (typeof first === 'object' && first !== null && !Array.isArray(first)) {
      const reason = (first as Record<string, unknown>)['reason'];
      if (typeof reason === 'string' && reason.length > 0) code = reason;
    }
  }
  if (code === null) {
    const status = record['status'];
    if (typeof status === 'string' && status.length > 0) code = status;
  }
  return { code, detail };
}

function parseItemSize(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function malformedList(detail: string): never {
  throw new AttemptFailure(
    `gcs list response is malformed: ${detail}`,
    null,
    'MalformedListResponse',
    false,
    null,
  );
}

function parseListPage(body: string): GcsListPage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    malformedList('invalid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    malformedList('root is not an object');
  }
  const record = parsed as Record<string, unknown>;
  const rawItems = record['items'];
  const entries: GcsListEntry[] = [];
  if (rawItems !== undefined) {
    if (!Array.isArray(rawItems)) malformedList('items is not an array');
    for (const raw of rawItems) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        malformedList('item is not an object');
      }
      const item = raw as Record<string, unknown>;
      const name = item['name'];
      if (typeof name !== 'string' || name.length === 0) malformedList('item name is missing');
      const size = parseItemSize(item['size']);
      if (size === null) malformedList('item size is invalid');
      const updated = item['updated'];
      if (typeof updated !== 'string' || updated.length === 0) {
        malformedList('item updated is missing');
      }
      entries.push(Object.freeze({ key: name, size, lastModified: updated }));
    }
  }
  const next = record['nextPageToken'];
  if (next === undefined || next === null) return { truncated: false, entries };
  if (typeof next !== 'string' || next.length === 0) {
    malformedList('nextPageToken is invalid');
  }
  return { truncated: true, entries, pageToken: next };
}

function parseRetryAfter(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^[0-9]+$/.test(trimmed)) return null;
  return Number(trimmed) * 1000;
}

function httpFailure(
  method: GcsHttpMethod,
  path: string,
  response: IncomingMessage,
  body: string,
): AttemptFailure {
  const status = Number(response.statusCode);
  const parsed = parseErrorBody(body);
  const parts = [`gcs ${method} ${path} failed with HTTP ${status}`];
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
      `gcs ${method} ${path} timed out after ${timeoutMs} ms`,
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
  return new AttemptFailure(`gcs ${method} ${path} failed: ${message}`, null, code, retryable, null);
}

async function collectText(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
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
 * GCS-compatible object store implementing the six-method storage backend
 * contract over the Google Cloud Storage JSON API.
 *
 * Requests carry an OAuth2 `Authorization: Bearer` header resolved from the
 * configured provider on every attempt. Objects upload through the media
 * upload endpoint, download through `alt=media` into a `.partial` sibling that
 * renames only after a complete transfer, and list through paginated
 * `objects.list` calls whose `nextPageToken` is followed until exhausted.
 * Malformed pages and repeated page tokens fail closed. Retryable responses
 * (408, 429, 5xx) and transport failures retry with exponential backoff or the
 * server's `Retry-After` delay, capped by `retryMaxDelayMs`; each attempt runs
 * under a hard timeout and the request concurrency budget.
 */
export class GcsObjectStoreBackend implements IStorageBackend {
  readonly name = 'gcs';
  readonly #bucket: string;
  readonly #endpoint: URL;
  readonly #tlsCa: string | undefined;
  readonly #credentials: GcsCredentialsProvider;
  readonly #budget: RequestBudget;
  readonly #requestTimeoutMs: number;
  readonly #maxAttempts: number;
  readonly #retryBaseDelayMs: number;
  readonly #retryMaxDelayMs: number;

  constructor(options: GcsObjectStoreOptions) {
    if (typeof options !== 'object' || options === null) {
      invalid('gcs object store options must be an object');
    }
    const bucket = options.bucket;
    if (typeof bucket !== 'string' || !BUCKET_PATTERN.test(bucket)) {
      invalid('gcs bucket is malformed');
    }
    const endpoint = parseEndpoint(options.endpoint);
    const credentialsOption = options.credentials;
    let credentials: GcsCredentialsProvider;
    if (typeof credentialsOption === 'function') {
      credentials = credentialsOption;
    } else {
      const staticCredentials = validateCredentials(credentialsOption);
      credentials = () => staticCredentials;
    }
    const tlsCa = options.tlsCa;
    if (tlsCa !== undefined && (typeof tlsCa !== 'string' || tlsCa.trim().length === 0)) {
      invalid('gcs tlsCa must be a non-empty PEM string');
    }
    const requestBudget = requireInteger(
      options.requestBudget,
      'requestBudget',
      MIN_OBJECT_STORE_REQUEST_BUDGET,
      MAX_OBJECT_STORE_REQUEST_BUDGET,
      GCS_DEFAULT_REQUEST_BUDGET,
    );
    const requestTimeoutMs = requireInteger(
      options.requestTimeoutMs,
      'requestTimeoutMs',
      1,
      GCS_MAX_REQUEST_TIMEOUT_MS,
      GCS_DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const maxAttempts = requireInteger(
      options.maxAttempts,
      'maxAttempts',
      1,
      GCS_MAX_ATTEMPTS,
      GCS_DEFAULT_MAX_ATTEMPTS,
    );
    const retryBaseDelayMs = requireInteger(
      options.retryBaseDelayMs,
      'retryBaseDelayMs',
      0,
      GCS_MAX_RETRY_DELAY_MS,
      GCS_DEFAULT_RETRY_BASE_DELAY_MS,
    );
    const retryMaxDelayMs = requireInteger(
      options.retryMaxDelayMs,
      'retryMaxDelayMs',
      0,
      GCS_MAX_RETRY_DELAY_MS,
      GCS_DEFAULT_RETRY_MAX_DELAY_MS,
    );
    if (retryBaseDelayMs > retryMaxDelayMs) {
      invalid('gcs retryBaseDelayMs must not exceed retryMaxDelayMs');
    }
    this.#bucket = bucket;
    this.#endpoint = endpoint;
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
    throwIfStorageAborted(signal, `gcs upload ${key}`);
    const info = await stat(sourcePath);
    if (!info.isFile()) invalid('object source must be a regular file');
    await this.#withRetry(
      `upload ${key}`,
      (credentials) =>
        this.#exchange(
          {
            method: 'POST',
            path: this.#uploadPath(),
            query: [
              ['uploadType', 'media'],
              ['name', key],
            ],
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
          query: [['alt', 'media']],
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
    const collected: GcsListEntry[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | null = null;
    for (;;) {
      const query: GcsQueryEntry[] = [['maxResults', String(GCS_MAX_LIST_RESULTS)]];
      if (validatedPrefix.length > 0) query.push(['prefix', validatedPrefix]);
      if (pageToken !== null) query.push(['pageToken', pageToken]);
      const page = await this.#withRetry('list objects', (credentials) =>
        this.#exchange(
          {
            method: 'GET',
            path: this.#objectsPath(),
            query,
          },
          credentials,
          async (response) => parseListPage(await collectText(response)),
        ),
      );
      collected.push(...page.entries);
      if (!page.truncated) break;
      const next = page.pageToken;
      if (seenTokens.has(next)) {
        throw new GcsObjectStoreError(
          'gcs list response repeated a page token',
          null,
          'ListPaginationLoop',
        );
      }
      seenTokens.add(next);
      pageToken = next;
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
          },
          credentials,
          async (response) => {
            await collectText(response);
          },
        ),
      );
    } catch (error) {
      if (error instanceof GcsObjectStoreError && error.status === 404) return;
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
              method: 'GET',
              path: this.#bucketPath(),
              query: [],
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

  #bucketPath(): string {
    return `/storage/v1/b/${encodeRfc3986(this.#bucket)}`;
  }

  #objectsPath(): string {
    return `${this.#bucketPath()}/o`;
  }

  #objectPath(key: string): string {
    return `${this.#objectsPath()}/${encodeRfc3986(key)}`;
  }

  #uploadPath(): string {
    return `/upload/storage/v1/b/${encodeRfc3986(this.#bucket)}/o`;
  }

  async #resolveCredentials(): Promise<GcsCredentials> {
    const resolved = await this.#credentials();
    return validateCredentials(resolved);
  }

  #requestHeaders(credentials: GcsCredentials, contentLength: number | undefined): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${credentials.accessToken}`,
      accept: 'application/json',
    };
    if (contentLength !== undefined) {
      headers['content-length'] = String(contentLength);
      headers['content-type'] = 'application/octet-stream';
    }
    return headers;
  }

  async #exchange<T>(
    meta: GcsAttemptMeta,
    credentials: GcsCredentials,
    consume: (response: IncomingMessage) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const operation = `gcs ${meta.method} ${meta.path}`;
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
      const headers = this.#requestHeaders(credentials, meta.contentLength);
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
    meta: GcsAttemptMeta,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<IncomingMessage> {
    const query = meta.query.length > 0 ? `?${buildQuery(meta.query)}` : '';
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
            servername: this.#endpoint.hostname,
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
    run: (credentials: GcsCredentials) => Promise<T>,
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
          throw new GcsObjectStoreError(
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
 * Registration helper for a GCS-compatible backend. Defaults to routing name
 * `novadb-gcs`, package `@agentix-e/novadb-node`, scheme `gs` and zero priority
 * and epochs, mirroring the built-in file and memory registrations.
 */
export function createGcsObjectStoreRegistration(
  options: GcsObjectStoreRegistrationOptions,
): ObjectStoreBackendRegistration {
  const backend = new GcsObjectStoreBackend(options);
  return {
    name: options.name ?? GCS_REGISTRATION_NAME,
    package: options.package ?? BUILTIN_OBJECT_STORE_PACKAGE,
    schemes: ['gs'],
    priority: options.priority ?? 0,
    configEpoch: options.configEpoch ?? 0,
    globalEpoch: options.globalEpoch ?? 0,
    backend,
  };
}
