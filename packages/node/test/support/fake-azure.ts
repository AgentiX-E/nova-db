import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeAzureOptions {
  readonly accountKey: string | readonly string[];
  readonly account?: string;
  readonly container?: string;
  readonly pageSize?: number;
  readonly tls?: { readonly key: string; readonly cert: string };
}

export interface FakeAzureStoredObject {
  body: Buffer;
  lastModified: Date;
}

export interface FakeAzureRequestLog {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

export interface FakeAzureContext {
  readonly method: string;
  readonly rawPath: string;
  readonly rawQuery: string;
  readonly body: Buffer;
  readonly headers: IncomingHttpHeaders;
  readonly index: number;
}

export type FakeAzureFault = (
  request: IncomingMessage,
  response: ServerResponse,
  context: FakeAzureContext,
) => boolean | void | Promise<boolean | void>;

function headerText(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(',');
  return value ?? '';
}

function normalizeHeader(value: string): string {
  return value.trim().replace(/[ \t]+/g, ' ');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function sendBuffer(
  response: ServerResponse,
  status: number,
  body?: Buffer,
  headers: Record<string, string> = {},
): void {
  if (response.destroyed || response.writableEnded) return;
  const merged: Record<string, string> = { ...headers };
  if (body !== undefined) merged['content-length'] = String(body.length);
  response.writeHead(status, merged);
  response.end(body);
}

function sendXml(response: ServerResponse, status: number, xml: string): void {
  sendBuffer(response, status, Buffer.from(xml, 'utf8'), {
    'content-type': 'application/xml; charset=utf-8',
    'x-ms-version': '2021-12-02',
  });
}

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
  const xml =
    '<?xml version="1.0" encoding="utf-8"?>' +
    `<Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error>`;
  sendBuffer(response, status, Buffer.from(xml, 'utf8'), {
    'content-type': 'application/xml; charset=utf-8',
    'x-ms-error-code': code,
  });
}

function parseQuery(rawQuery: string): Array<readonly [string, string]> {
  if (rawQuery.length === 0) return [];
  const pairs: Array<readonly [string, string]> = [];
  for (const part of rawQuery.split('&')) {
    if (part.length === 0) continue;
    const separator = part.indexOf('=');
    const rawName = separator === -1 ? part : part.slice(0, separator);
    const rawValue = separator === -1 ? '' : part.slice(separator + 1);
    pairs.push([decodeURIComponent(rawName), decodeURIComponent(rawValue)]);
  }
  return pairs;
}

function expectedSignature(
  request: IncomingMessage,
  rawPath: string,
  query: readonly (readonly [string, string])[],
  account: string,
  key: string,
): string {
  const headers = request.headers;
  const get = (name: string): string => headerText(headers[name]);
  const rawLength = get('content-length');
  const contentLength = rawLength === '0' ? '' : rawLength;
  const canonicalHeaders = Object.keys(headers)
    .filter((name) => name.toLowerCase().startsWith('x-ms-'))
    .filter((name) => name.toLowerCase() !== 'x-ms-error-code')
    .sort()
    .map((name) => `${name.toLowerCase()}:${normalizeHeader(get(name))}\n`)
    .join('');
  const canonicalQuery = [...query]
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([name, value]) => `\n${name}:${value}`)
    .join('');
  const stringToSign =
    [
      request.method ?? '',
      get('content-encoding'),
      get('content-language'),
      contentLength,
      get('content-md5'),
      get('content-type'),
      get('date'),
      get('if-modified-since'),
      get('if-match'),
      get('if-none-match'),
      get('if-unmodified-since'),
      get('range'),
    ].join('\n') +
    '\n' +
    canonicalHeaders +
    `/${account.toLowerCase()}${rawPath}${canonicalQuery}`;
  return createHmac('sha256', Buffer.from(key, 'base64')).update(stringToSign).digest('base64');
}

/**
 * Minimal Azure Blob-compatible server for tests. Every request must carry a
 * valid `Authorization: SharedKey <account>:<signature>` header; blobs live in
 * memory and listings page with opaque markers.
 */
export class FakeAzureServer {
  readonly objects = new Map<string, FakeAzureStoredObject>();
  readonly requests: FakeAzureRequestLog[] = [];
  readonly account: string;
  readonly container: string;
  readonly signedKeys: string[] = [];
  authFailures = 0;
  active = 0;
  maxConcurrent = 0;
  pageSize: number;
  deleteMissingStatus: 202 | 404 = 404;
  fault: FakeAzureFault | null = null;
  endpoint = '';
  port = 0;
  readonly #options: FakeAzureOptions;
  readonly #keys: readonly string[];
  readonly #server: Server;

  constructor(options: FakeAzureOptions) {
    this.#options = options;
    this.#keys = Array.isArray(options.accountKey)
      ? [...options.accountKey]
      : [options.accountKey as string];
    this.account = options.account ?? 'novadbarchive';
    this.container = options.container ?? 'snapshots';
    this.pageSize = options.pageSize ?? 1000;
    const listener = (request: IncomingMessage, response: ServerResponse): void => {
      void this.#handle(request, response);
    };
    this.#server =
      options.tls === undefined
        ? createServer(listener)
        : (createHttpsServer(
            { key: options.tls.key, cert: options.tls.cert },
            listener,
          ) as unknown as Server);
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(0, '::', () => resolve());
    });
    const address = this.#server.address() as AddressInfo | null;
    if (address === null) throw new Error('fake azure server did not bind');
    this.port = address.port;
    this.endpoint = `${this.#options.tls === undefined ? 'http' : 'https'}://localhost:${this.port}`;
    return this.endpoint;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections();
    });
  }

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  objectBody(key: string): Buffer | undefined {
    return this.objects.get(key)?.body;
  }

  putObject(key: string, body: Buffer | string): void {
    const buffer = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    this.objects.set(key, { body: buffer, lastModified: new Date() });
  }

  clearRequests(): void {
    this.requests.length = 0;
  }

  #verifyAuth(
    request: IncomingMessage,
    rawPath: string,
    query: readonly (readonly [string, string])[],
  ): boolean {
    const authorization = headerText(request.headers['authorization']);
    const expectedPrefix = `SharedKey ${this.account}:`;
    if (!authorization.startsWith(expectedPrefix)) return false;
    const signature = authorization.slice(expectedPrefix.length);
    for (const key of this.#keys) {
      const expected = expectedSignature(request, rawPath, query, this.account, key);
      const left = Buffer.from(signature, 'utf8');
      const right = Buffer.from(expected, 'utf8');
      if (left.length === right.length && timingSafeEqual(left, right)) {
        this.signedKeys.push(key);
        return true;
      }
    }
    return false;
  }

  #listXml(prefix: string, marker: string, offset: number): string {
    const keys = this.keys().filter((key) => key.startsWith(prefix));
    const page = keys.slice(offset, offset + this.pageSize);
    const items = page
      .map((key) => {
        const object = this.objects.get(key) as FakeAzureStoredObject;
        return (
          '<Blob>' +
          `<Name>${escapeXml(key)}</Name>` +
          '<Properties>' +
          `<Last-Modified>${object.lastModified.toUTCString()}</Last-Modified>` +
          `<Content-Length>${object.body.length}</Content-Length>` +
          '</Properties>' +
          '</Blob>'
        );
      })
      .join('');
    const nextOffset = offset + page.length;
    const nextMarker = nextOffset < keys.length ? `marker-${nextOffset}` : '';
    const blobs = items.length === 0 ? '<Blobs />' : `<Blobs>${items}</Blobs>`;
    return (
      '<?xml version="1.0" encoding="utf-8"?>' +
      `<EnumerationResults ServiceEndpoint="${escapeXml(this.endpoint)}" ContainerName="${escapeXml(this.container)}">` +
      `<Prefix>${escapeXml(prefix)}</Prefix>` +
      `<Marker>${escapeXml(marker)}</Marker>` +
      `<MaxResults>${this.pageSize}</MaxResults>` +
      blobs +
      (nextMarker.length > 0 ? `<NextMarker>${nextMarker}</NextMarker>` : '<NextMarker />') +
      '</EnumerationResults>'
    );
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.active += 1;
    if (this.active > this.maxConcurrent) this.maxConcurrent = this.active;
    try {
      const url = request.url ?? '/';
      const queryIndex = url.indexOf('?');
      const rawPath = queryIndex === -1 ? url : url.slice(0, queryIndex);
      const rawQuery = queryIndex === -1 ? '' : url.slice(queryIndex + 1);
      const query = parseQuery(rawQuery);
      const method = request.method ?? 'GET';
      this.requests.push({ method, url, headers: request.headers });
      const body = method === 'PUT' || method === 'POST' ? await readBody(request) : Buffer.alloc(0);
      const context: FakeAzureContext = {
        method,
        rawPath,
        rawQuery,
        body,
        headers: request.headers,
        index: this.requests.length - 1,
      };
      if (!this.#verifyAuth(request, rawPath, query)) {
        this.authFailures += 1;
        sendError(response, 403, 'AuthenticationFailed', 'Server failed to authenticate the request.');
        return;
      }
      if (this.fault !== null) {
        const handled = await this.fault(request, response, context);
        if (handled === true) return;
      }
      if (!rawPath.startsWith(`/${this.container}`)) {
        sendError(response, 404, 'ContainerNotFound', 'The specified container does not exist.');
        return;
      }
      const remainder = rawPath.slice(this.container.length + 1);
      if (remainder.length === 0) {
        const comp = query.find(([name]) => name === 'comp');
        if (method === 'GET' && comp !== undefined && comp[1] === 'list') {
          const prefix = query.find(([name]) => name === 'prefix')?.[1] ?? '';
          const marker = query.find(([name]) => name === 'marker')?.[1] ?? '';
          const offset = marker.startsWith('marker-') ? Number(marker.slice(7)) : 0;
          sendXml(response, 200, this.#listXml(prefix, marker, Number.isFinite(offset) ? offset : 0));
          return;
        }
        if (method === 'GET') {
          sendBuffer(response, 200, Buffer.alloc(0), { 'x-ms-version': '2021-12-02' });
          return;
        }
        sendError(response, 400, 'InvalidOperation', 'Unsupported container operation.');
        return;
      }
      const encodedKey = remainder.slice(1);
      const key = encodedKey
        .split('/')
        .map((segment) => decodeURIComponent(segment))
        .join('/');
      if (method === 'PUT') {
        const blobType = headerText(request.headers['x-ms-blob-type']);
        if (blobType !== 'BlockBlob') {
          sendError(response, 400, 'InvalidHeaderValue', 'x-ms-blob-type must be BlockBlob.');
          return;
        }
        const now = new Date();
        this.objects.set(key, { body, lastModified: now });
        sendBuffer(response, 201, Buffer.alloc(0), {
          etag: `"${now.getTime()}"`,
          'last-modified': now.toUTCString(),
        });
        return;
      }
      if (method === 'GET') {
        const object = this.objects.get(key);
        if (object === undefined) {
          sendError(response, 404, 'BlobNotFound', 'The specified blob does not exist.');
          return;
        }
        sendBuffer(response, 200, object.body, {
          'content-type': 'application/octet-stream',
          'last-modified': object.lastModified.toUTCString(),
        });
        return;
      }
      if (method === 'DELETE') {
        if (!this.objects.has(key)) {
          if (this.deleteMissingStatus === 404) {
            sendError(response, 404, 'BlobNotFound', 'The specified blob does not exist.');
            return;
          }
          sendBuffer(response, this.deleteMissingStatus, Buffer.alloc(0));
          return;
        }
        this.objects.delete(key);
        sendBuffer(response, 202, Buffer.alloc(0));
        return;
      }
      sendError(response, 405, 'UnsupportedHttpVerb', 'The resource does not support this method.');
    } finally {
      this.active -= 1;
    }
  }
}
