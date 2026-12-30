import { createHmac } from 'node:crypto';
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

/** Default suffix appended to the storage account for the Blob service endpoint. */
export const AZURE_BLOB_ENDPOINT_SUFFIX = '.blob.core.windows.net';

/** Azure Blob Storage REST API version sent with every request. */
export const AZURE_STORAGE_API_VERSION = '2021-12-02';

/** Default cap on concurrent in-flight Azure Blob requests. */
export const AZURE_DEFAULT_REQUEST_BUDGET = 4;

/** Default per-attempt timeout in milliseconds. */
export const AZURE_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Default total attempts per Azure Blob operation, including the first attempt. */
export const AZURE_DEFAULT_MAX_ATTEMPTS = 3;

/** Default base delay of the exponential retry backoff in milliseconds. */
export const AZURE_DEFAULT_RETRY_BASE_DELAY_MS = 100;

/** Default cap of any retry or Retry-After delay in milliseconds. */
export const AZURE_DEFAULT_RETRY_MAX_DELAY_MS = 5_000;

/** Upper bound on configured attempts per operation. */
export const AZURE_MAX_ATTEMPTS = 8;

/** Upper bound on the per-attempt timeout in milliseconds. */
export const AZURE_MAX_REQUEST_TIMEOUT_MS = 600_000;

/** Upper bound on any retry delay in milliseconds. */
export const AZURE_MAX_RETRY_DELAY_MS = 60_000;

/** Page size requested from `List Blobs`. */
export const AZURE_MAX_LIST_RESULTS = 1000;

/** Registry routing name used by `createAzureObjectStoreRegistration`. */
export const AZURE_REGISTRATION_NAME = 'novadb-azure';

const ACCOUNT_PATTERN = /^[a-z0-9]{3,24}$/;
const CONTAINER_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]$/;
const UNSAFE_KEY_CHARACTERS = /[\\\u0000-\u001f\u007f]/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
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

/** Shared Key material for one Azure storage account. */
export interface AzureCredentials {
  /** Base64-encoded storage account key. */
  readonly accountKey: string;
}

/**
 * Supplies account keys for a request. Called once per attempt so rotated
 * account keys never have to be baked into options.
 */
export type AzureCredentialsProvider = () => AzureCredentials | Promise<AzureCredentials>;

/** Configuration of an Azure Blob-compatible object store backend. */
export interface AzureObjectStoreOptions {
  /** Storage account name used in the endpoint and Shared Key signature. */
  readonly account: string;
  /** Container the backend reads and writes. */
  readonly container: string;
  /** Endpoint origin; defaults to `https://<account>.blob.core.windows.net`. */
  readonly endpoint?: string;
  /** Static credentials or a provider invoked for every attempt. */
  readonly credentials: AzureCredentials | AzureCredentialsProvider;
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
export interface AzureObjectStoreRegistrationOptions extends AzureObjectStoreOptions {
  readonly name?: string;
  readonly package?: string;
  readonly priority?: number;
  readonly configEpoch?: number;
  readonly globalEpoch?: number;
}

/** Failure raised by an Azure Blob operation after retries are exhausted. */
export class AzureObjectStoreError extends Error {
  /** HTTP status of the failing response, or `null` for transport failures. */
  readonly status: number | null;
  /** Azure error code or transport error code when one was reported. */
  readonly code: string | null;

  constructor(message: string, status: number | null, code: string | null) {
    super(message);
    this.name = 'AzureObjectStoreError';
    this.status = status;
    this.code = code;
  }
}

type AzureQueryEntry = readonly [string, string];
type AzureHttpMethod = 'GET' | 'PUT' | 'DELETE';

interface AzureAttemptMeta {
  readonly method: AzureHttpMethod;
  readonly path: string;
  readonly query: readonly AzureQueryEntry[];
  readonly sourcePath?: string;
  readonly contentLength?: number;
  readonly blobType?: string;
}

interface AzureListEntry {
  readonly key: string;
  readonly size: number;
  readonly lastModified: string;
}

type AzureListPage =
  | { readonly truncated: false; readonly entries: readonly AzureListEntry[] }
  | {
      readonly truncated: true;
      readonly entries: readonly AzureListEntry[];
      readonly marker: string;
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

function buildQuery(query: readonly AzureQueryEntry[]): string {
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
    invalid(`azure ${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateCredentials(value: unknown): AzureCredentials {
  if (typeof value !== 'object' || value === null) invalid('azure credentials must be an object');
  const record = value as Record<string, unknown>;
  const accountKey = record['accountKey'];
  if (typeof accountKey !== 'string' || accountKey.length === 0) {
    invalid('azure credentials accountKey must be a non-empty string');
  }
  if (!BASE64_PATTERN.test(accountKey) || Buffer.from(accountKey, 'base64').length === 0) {
    invalid('azure credentials accountKey must be valid base64');
  }
  return Object.freeze({ accountKey });
}

function parseEndpoint(value: unknown, account: string): URL {
  const raw = value === undefined ? `https://${account}${AZURE_BLOB_ENDPOINT_SUFFIX}` : value;
  if (typeof raw !== 'string' || raw.length === 0) {
    invalid('azure endpoint must be a non-empty string');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid('azure endpoint must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    invalid('azure endpoint must use http or https');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    invalid('azure endpoint must not embed credentials');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    invalid('azure endpoint must not carry a query or fragment');
  }
  if (url.pathname !== '/') invalid('azure endpoint must not carry a path');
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

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/[ \t]+/g, ' ');
}

function canonicalizedHeaders(headers: Readonly<Record<string, string>>): string {
  const entries = Object.entries(headers)
    .filter(([name]) => name.toLowerCase().startsWith('x-ms-'))
    .map(([name, value]) => [name.toLowerCase(), normalizeHeaderValue(value)] as const)
    .sort((left, right) => compareText(left[0], right[0]));
  let text = '';
  for (const [name, value] of entries) text += `${name}:${value}\n`;
  return text;
}

function canonicalizedQuery(query: readonly AzureQueryEntry[]): string {
  const entries = query
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort((left, right) => compareText(left[0], right[0]) || compareText(left[1], right[1]));
  let text = '';
  for (const [name, value] of entries) text += `\n${name}:${value}`;
  return text;
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const value = headers[name];
  return value === undefined ? '' : value;
}

function sharedKeySignature(
  account: string,
  accountKey: string,
  meta: AzureAttemptMeta,
  headers: Readonly<Record<string, string>>,
): string {
  const rawLength = headerValue(headers, 'content-length');
  const contentLength = rawLength === '0' ? '' : rawLength;
  const stringToSign =
    [
      meta.method,
      headerValue(headers, 'content-encoding'),
      headerValue(headers, 'content-language'),
      contentLength,
      headerValue(headers, 'content-md5'),
      headerValue(headers, 'content-type'),
      headerValue(headers, 'date'),
      headerValue(headers, 'if-modified-since'),
      headerValue(headers, 'if-match'),
      headerValue(headers, 'if-none-match'),
      headerValue(headers, 'if-unmodified-since'),
      headerValue(headers, 'range'),
    ].join('\n') +
    '\n' +
    canonicalizedHeaders(headers) +
    `/${account.toLowerCase()}${meta.path}${canonicalizedQuery(meta.query)}`;
  return createHmac('sha256', Buffer.from(accountKey, 'base64'))
    .update(stringToSign, 'utf8')
    .digest('base64');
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

function selfClosingTag(xml: string, tag: string): boolean {
  const pattern = new RegExp(`<${tag}\\s*/>`);
  return pattern.test(xml);
}

function malformedList(detail: string): never {
  throw new AttemptFailure(
    `azure list response is malformed: ${detail}`,
    null,
    'MalformedListResponse',
    false,
    null,
  );
}

function parseListPage(xml: string): AzureListPage {
  if (!xml.includes('<EnumerationResults')) malformedList('missing EnumerationResults root');
  const entries: AzureListEntry[] = [];
  if (!xml.includes('<Blobs')) {
    malformedList('missing Blobs element');
  }
  if (!selfClosingTag(xml, 'Blobs')) {
    const openStart = xml.indexOf('<Blobs');
    const openEnd = xml.indexOf('>', openStart);
    if (openEnd === -1) malformedList('unterminated Blobs open tag');
    const closeStart = xml.indexOf('</Blobs>', openEnd);
    if (closeStart === -1) malformedList('unterminated Blobs element');
    const block = xml.slice(openEnd + 1, closeStart);
    const openTag = '<Blob>';
    const closeTag = '</Blob>';
    let cursor = 0;
    for (;;) {
      const start = block.indexOf(openTag, cursor);
      if (start === -1) break;
      const end = block.indexOf(closeTag, start + openTag.length);
      if (end === -1) malformedList('unterminated Blob element');
      const item = block.slice(start + openTag.length, end);
      const key = tagText(item, 'Name');
      if (key === null || key.length === 0) malformedList('Blob is missing Name');
      const sizeText = tagText(item, 'Content-Length');
      if (sizeText === null || !/^[0-9]+$/.test(sizeText)) {
        malformedList('Blob Content-Length is invalid');
      }
      const size = Number(sizeText);
      if (!Number.isSafeInteger(size)) malformedList('Blob Content-Length is out of range');
      const lastModified = tagText(item, 'Last-Modified');
      if (lastModified === null || lastModified.length === 0) {
        malformedList('Blob is missing Last-Modified');
      }
      entries.push(Object.freeze({ key, size, lastModified }));
      cursor = end + closeTag.length;
    }
  }
  if (!xml.includes('<NextMarker')) malformedList('missing NextMarker element');
  if (selfClosingTag(xml, 'NextMarker')) return { truncated: false, entries };
  const nextMarker = tagText(xml, 'NextMarker');
  if (nextMarker === null) malformedList('unterminated NextMarker element');
  if (nextMarker.length === 0) return { truncated: false, entries };
  return { truncated: true, entries, marker: nextMarker };
}

function parseErrorBody(
  body: string,
  headerCode: string | undefined,
): { code: string | null; detail: string | null } {
  if (!body.includes('<Error')) {
    return {
      code: headerCode !== undefined && headerCode.length > 0 ? headerCode : null,
      detail: null,
    };
  }
  const code = tagText(body, 'Code');
  const detail = tagText(body, 'Message');
  return {
    code: code !== null && code.length > 0 ? code : headerCode ?? null,
    detail,
  };
}

function parseRetryAfter(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!/^[0-9]+$/.test(trimmed)) return null;
  return Number(trimmed) * 1000;
}

function httpFailure(
  method: AzureHttpMethod,
  path: string,
  response: IncomingMessage,
  body: string,
): AttemptFailure {
  const status = Number(response.statusCode);
  const headerCode = response.headers['x-ms-error-code'];
  const parsed = parseErrorBody(
    body,
    Array.isArray(headerCode) ? headerCode.join(',') : headerCode,
  );
  const parts = [`azure ${method} ${path} failed with HTTP ${status}`];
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
      `azure ${method} ${path} timed out after ${timeoutMs} ms`,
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
  return new AttemptFailure(`azure ${method} ${path} failed: ${message}`, null, code, retryable, null);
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
 * Azure Blob-compatible object store implementing the six-method storage
 * backend contract over Shared Key signed Blob REST requests.
 *
 * Every request carries `x-ms-date`, `x-ms-version` and a `SharedKey` HMAC-SHA256
 * authorization header computed from the account key. The provider is resolved
 * once per attempt so rotated keys apply across retries. Uploads stream block
 * blobs; downloads land in a `.partial` sibling that renames only after a
 * complete transfer; listings follow `NextMarker` pages until exhausted and
 * fail closed on malformed XML or repeated markers. Retryable responses (408,
 * 429, 5xx) and transport failures retry with exponential backoff or the
 * server's `Retry-After` delay, capped by `retryMaxDelayMs`, under a hard
 * per-attempt timeout and the request concurrency budget.
 */
export class AzureObjectStoreBackend implements IStorageBackend {
  readonly name = 'azure';
  readonly #account: string;
  readonly #container: string;
  readonly #endpoint: URL;
  readonly #tlsCa: string | undefined;
  readonly #credentials: AzureCredentialsProvider;
  readonly #budget: RequestBudget;
  readonly #requestTimeoutMs: number;
  readonly #maxAttempts: number;
  readonly #retryBaseDelayMs: number;
  readonly #retryMaxDelayMs: number;

  constructor(options: AzureObjectStoreOptions) {
    if (typeof options !== 'object' || options === null) {
      invalid('azure object store options must be an object');
    }
    const account = options.account;
    if (typeof account !== 'string' || !ACCOUNT_PATTERN.test(account)) {
      invalid('azure account is malformed');
    }
    const container = options.container;
    if (typeof container !== 'string' || !CONTAINER_PATTERN.test(container)) {
      invalid('azure container is malformed');
    }
    const endpoint = parseEndpoint(options.endpoint, account);
    const credentialsOption = options.credentials;
    let credentials: AzureCredentialsProvider;
    if (typeof credentialsOption === 'function') {
      credentials = credentialsOption;
    } else {
      const staticCredentials = validateCredentials(credentialsOption);
      credentials = () => staticCredentials;
    }
    const tlsCa = options.tlsCa;
    if (tlsCa !== undefined && (typeof tlsCa !== 'string' || tlsCa.trim().length === 0)) {
      invalid('azure tlsCa must be a non-empty PEM string');
    }
    const requestBudget = requireInteger(
      options.requestBudget,
      'requestBudget',
      MIN_OBJECT_STORE_REQUEST_BUDGET,
      MAX_OBJECT_STORE_REQUEST_BUDGET,
      AZURE_DEFAULT_REQUEST_BUDGET,
    );
    const requestTimeoutMs = requireInteger(
      options.requestTimeoutMs,
      'requestTimeoutMs',
      1,
      AZURE_MAX_REQUEST_TIMEOUT_MS,
      AZURE_DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const maxAttempts = requireInteger(
      options.maxAttempts,
      'maxAttempts',
      1,
      AZURE_MAX_ATTEMPTS,
      AZURE_DEFAULT_MAX_ATTEMPTS,
    );
    const retryBaseDelayMs = requireInteger(
      options.retryBaseDelayMs,
      'retryBaseDelayMs',
      0,
      AZURE_MAX_RETRY_DELAY_MS,
      AZURE_DEFAULT_RETRY_BASE_DELAY_MS,
    );
    const retryMaxDelayMs = requireInteger(
      options.retryMaxDelayMs,
      'retryMaxDelayMs',
      0,
      AZURE_MAX_RETRY_DELAY_MS,
      AZURE_DEFAULT_RETRY_MAX_DELAY_MS,
    );
    if (retryBaseDelayMs > retryMaxDelayMs) {
      invalid('azure retryBaseDelayMs must not exceed retryMaxDelayMs');
    }
    this.#account = account;
    this.#container = container;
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
    throwIfStorageAborted(signal, `azure upload ${key}`);
    const info = await stat(sourcePath);
    if (!info.isFile()) invalid('object source must be a regular file');
    await this.#withRetry(
      `upload ${key}`,
      (credentials) =>
        this.#exchange(
          {
            method: 'PUT',
            path: this.#blobPath(key),
            query: [],
            sourcePath,
            contentLength: info.size,
            blobType: 'BlockBlob',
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
          path: this.#blobPath(key),
          query: [],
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
    const collected: AzureListEntry[] = [];
    const seenMarkers = new Set<string>();
    let marker: string | null = null;
    for (;;) {
      const query: AzureQueryEntry[] = [
        ['restype', 'container'],
        ['comp', 'list'],
        ['maxresults', String(AZURE_MAX_LIST_RESULTS)],
      ];
      if (validatedPrefix.length > 0) query.push(['prefix', validatedPrefix]);
      if (marker !== null) query.push(['marker', marker]);
      const page = await this.#withRetry('list blobs', (credentials) =>
        this.#exchange(
          {
            method: 'GET',
            path: this.#containerPath(),
            query,
          },
          credentials,
          async (response) => parseListPage(await collectText(response)),
        ),
      );
      collected.push(...page.entries);
      if (!page.truncated) break;
      const next = page.marker;
      if (seenMarkers.has(next)) {
        throw new AzureObjectStoreError(
          'azure list response repeated a marker',
          null,
          'ListPaginationLoop',
        );
      }
      seenMarkers.add(next);
      marker = next;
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
            path: this.#blobPath(validated),
            query: [],
          },
          credentials,
          async (response) => {
            await collectText(response);
          },
        ),
      );
    } catch (error) {
      if (error instanceof AzureObjectStoreError && error.status === 404) return;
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
              path: this.#containerPath(),
              query: [['restype', 'container']],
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

  #containerPath(): string {
    return `/${encodeRfc3986(this.#container)}`;
  }

  #blobPath(key: string): string {
    const encodedKey = key
      .split('/')
      .map((segment) => encodeRfc3986(segment))
      .join('/');
    return `${this.#containerPath()}/${encodedKey}`;
  }

  async #resolveCredentials(): Promise<AzureCredentials> {
    const resolved = await this.#credentials();
    return validateCredentials(resolved);
  }

  #requestHeaders(
    meta: AzureAttemptMeta,
    credentials: AzureCredentials,
    date: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'x-ms-date': date,
      'x-ms-version': AZURE_STORAGE_API_VERSION,
    };
    if (meta.blobType !== undefined) headers['x-ms-blob-type'] = meta.blobType;
    if (meta.contentLength !== undefined) {
      headers['content-length'] = String(meta.contentLength);
      headers['content-type'] = 'application/octet-stream';
    }
    const signature = sharedKeySignature(this.#account, credentials.accountKey, meta, headers);
    headers['authorization'] = `SharedKey ${this.#account}:${signature}`;
    return headers;
  }

  async #exchange<T>(
    meta: AzureAttemptMeta,
    credentials: AzureCredentials,
    consume: (response: IncomingMessage) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const operation = `azure ${meta.method} ${meta.path}`;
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
      const headers = this.#requestHeaders(meta, credentials, new Date().toUTCString());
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
    meta: AzureAttemptMeta,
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
    run: (credentials: AzureCredentials) => Promise<T>,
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
          throw new AzureObjectStoreError(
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
 * Registration helper for an Azure Blob-compatible backend. Defaults to routing
 * name `novadb-azure`, package `@agentix-e/novadb-node`, scheme `azure` and zero
 * priority and epochs, mirroring the built-in file and memory registrations.
 */
export function createAzureObjectStoreRegistration(
  options: AzureObjectStoreRegistrationOptions,
): ObjectStoreBackendRegistration {
  const backend = new AzureObjectStoreBackend(options);
  return {
    name: options.name ?? AZURE_REGISTRATION_NAME,
    package: options.package ?? BUILTIN_OBJECT_STORE_PACKAGE,
    schemes: ['azure'],
    priority: options.priority ?? 0,
    configEpoch: options.configEpoch ?? 0,
    globalEpoch: options.globalEpoch ?? 0,
    backend,
  };
}
