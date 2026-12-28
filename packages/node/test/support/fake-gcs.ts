import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeGcsOptions {
  readonly accessToken: string | readonly string[];
  readonly bucket?: string;
  readonly pageSize?: number;
  readonly tls?: { readonly key: string; readonly cert: string };
}

export interface FakeGcsStoredObject {
  body: Buffer;
  lastModified: Date;
}

export interface FakeGcsRequestLog {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

export interface FakeGcsContext {
  readonly method: string;
  readonly rawPath: string;
  readonly rawQuery: string;
  readonly body: Buffer;
  readonly headers: IncomingHttpHeaders;
  readonly index: number;
}

export type FakeGcsFault = (
  request: IncomingMessage,
  response: ServerResponse,
  context: FakeGcsContext,
) => boolean | void | Promise<boolean | void>;

function headerText(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(',');
  return value ?? '';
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

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  sendBuffer(response, status, Buffer.from(JSON.stringify(value), 'utf8'), {
    'content-type': 'application/json; charset=utf-8',
  });
}

function sendError(response: ServerResponse, status: number, reason: string, message: string): void {
  sendJson(response, status, {
    error: {
      code: status,
      message,
      errors: [{ reason, message }],
    },
  });
}

/**
 * Minimal GCS-compatible JSON API server for tests. Every request must carry
 * the configured OAuth2 bearer token; objects live in memory and listings
 * paginate with opaque `nextPageToken` values.
 */
export class FakeGcsServer {
  readonly objects = new Map<string, FakeGcsStoredObject>();
  readonly requests: FakeGcsRequestLog[] = [];
  readonly bucket: string;
  authFailures = 0;
  active = 0;
  maxConcurrent = 0;
  pageSize: number;
  deleteMissingStatus: 204 | 404 = 204;
  fault: FakeGcsFault | null = null;
  endpoint = '';
  port = 0;
  readonly #options: FakeGcsOptions;
  readonly #server: Server;

  constructor(options: FakeGcsOptions) {
    this.#options = options;
    this.bucket = options.bucket ?? 'novadb-archive';
    this.pageSize = options.pageSize ?? 1000;
    const listener = (request: IncomingMessage, response: ServerResponse): void => {
      void this.#handle(request, response);
    };
    this.#server =
      options.tls === undefined
        ? createServer(listener)
        : (createHttpsServer({ key: options.tls.key, cert: options.tls.cert }, listener) as unknown as Server);
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(0, '::', () => resolve());
    });
    const address = this.#server.address() as AddressInfo | null;
    if (address === null) throw new Error('fake gcs server did not bind');
    this.port = address.port;
    this.endpoint = `${this.#options.tls === undefined ? 'http' : 'https'}://localhost:${this.port}`;
    return this.endpoint;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#server.close((error) => {
        if (error !== undefined && error !== null) reject(error);
        else resolve();
      });
      this.#server.closeAllConnections();
    });
  }

  objectBody(key: string): Buffer | undefined {
    return this.objects.get(key)?.body;
  }

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.active += 1;
    if (this.active > this.maxConcurrent) this.maxConcurrent = this.active;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
    response.once('finish', release);
    response.once('close', release);
    try {
      const rawUrl = request.url ?? '/';
      const queryIndex = rawUrl.indexOf('?');
      const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
      const rawQuery = queryIndex === -1 ? '' : rawUrl.slice(queryIndex + 1);
      const body = await readBody(request);
      const method = request.method ?? '';
      const context: FakeGcsContext = {
        method,
        rawPath,
        rawQuery,
        body,
        headers: request.headers,
        index: this.requests.length + 1,
      };
      this.requests.push({ method, url: rawUrl, headers: request.headers });
      if (this.fault !== null) {
        const handled = await this.fault(request, response, context);
        if (handled === true) return;
      }
      if (response.destroyed || response.writableEnded) return;
      const authFailure = this.#verifyAuth(request.headers);
      if (authFailure !== null) {
        this.authFailures += 1;
        sendError(response, 401, 'authError', authFailure);
        return;
      }
      this.#dispatch(method, response, rawPath, rawQuery, body);
    } catch (error) {
      sendError(
        response,
        500,
        'internalError',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  #verifyAuth(headers: IncomingHttpHeaders): string | null {
    const authorization = headerText(headers.authorization);
    if (authorization.length === 0) return 'missing bearer token';
    if (!authorization.startsWith('Bearer ')) return 'authorization scheme must be Bearer';
    const token = authorization.slice('Bearer '.length);
    const allowed = this.#options.accessToken;
    const accepted = typeof allowed === 'string' ? token === allowed : allowed.includes(token);
    if (!accepted) return 'bearer token does not match';
    return null;
  }

  #dispatch(
    method: string,
    response: ServerResponse,
    rawPath: string,
    rawQuery: string,
    body: Buffer,
  ): void {
    const params = new URLSearchParams(rawQuery);
    const uploadMatch = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(rawPath);
    if (uploadMatch !== null) {
      if (method !== 'POST') {
        sendError(response, 405, 'methodNotAllowed', `method ${method} is not supported`);
        return;
      }
      if (params.get('uploadType') !== 'media') {
        sendError(response, 400, 'invalid', 'uploadType must be media');
        return;
      }
      if (!this.#bucketMatches(uploadMatch[1]!)) {
        sendError(response, 404, 'notFound', 'the specified bucket does not exist');
        return;
      }
      const name = params.get('name');
      if (name === null || name.length === 0) {
        sendError(response, 400, 'invalid', 'object name is required');
        return;
      }
      const stored: FakeGcsStoredObject = { body, lastModified: new Date() };
      this.objects.set(name, stored);
      sendJson(response, 200, {
        kind: 'storage#object',
        name,
        size: String(body.length),
        updated: stored.lastModified.toISOString(),
      });
      return;
    }
    const bucketMatch = /^\/storage\/v1\/b\/([^/]+)$/.exec(rawPath);
    if (bucketMatch !== null) {
      if (method !== 'GET') {
        sendError(response, 405, 'methodNotAllowed', `method ${method} is not supported`);
        return;
      }
      if (!this.#bucketMatches(bucketMatch[1]!)) {
        sendError(response, 404, 'notFound', 'the specified bucket does not exist');
        return;
      }
      sendJson(response, 200, { kind: 'storage#bucket', name: this.bucket });
      return;
    }
    const objectsMatch = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(rawPath);
    if (objectsMatch !== null) {
      if (method !== 'GET') {
        sendError(response, 405, 'methodNotAllowed', `method ${method} is not supported`);
        return;
      }
      if (!this.#bucketMatches(objectsMatch[1]!)) {
        sendError(response, 404, 'notFound', 'the specified bucket does not exist');
        return;
      }
      this.#handleList(response, params);
      return;
    }
    const objectMatch = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(rawPath);
    if (objectMatch !== null) {
      if (!this.#bucketMatches(objectMatch[1]!)) {
        sendError(response, 404, 'notFound', 'the specified bucket does not exist');
        return;
      }
      let key: string;
      try {
        key = decodeURIComponent(objectMatch[2]!);
      } catch {
        sendError(response, 400, 'invalid', 'object name is not valid percent-encoding');
        return;
      }
      if (method === 'GET') {
        const entry = this.objects.get(key);
        if (entry === undefined) {
          sendError(response, 404, 'notFound', 'the specified object does not exist');
          return;
        }
        if (params.get('alt') === 'media') {
          sendBuffer(response, 200, entry.body, {
            'content-type': 'application/octet-stream',
            'last-modified': entry.lastModified.toUTCString(),
          });
          return;
        }
        sendJson(response, 200, {
          kind: 'storage#object',
          name: key,
          size: String(entry.body.length),
          updated: entry.lastModified.toISOString(),
        });
        return;
      }
      if (method === 'DELETE') {
        if (this.objects.delete(key)) {
          sendBuffer(response, 204);
          return;
        }
        if (this.deleteMissingStatus === 404) {
          sendError(response, 404, 'notFound', 'the specified object does not exist');
          return;
        }
        sendBuffer(response, 204);
        return;
      }
      sendError(response, 405, 'methodNotAllowed', `method ${method} is not supported`);
      return;
    }
    sendError(response, 404, 'notFound', 'unknown resource');
  }

  #bucketMatches(rawBucket: string): boolean {
    try {
      return decodeURIComponent(rawBucket) === this.bucket;
    } catch {
      return false;
    }
  }

  #handleList(response: ServerResponse, params: URLSearchParams): void {
    const prefix = params.get('prefix') ?? '';
    const token = params.get('pageToken');
    let offset = 0;
    if (token !== null) {
      const decoded = Buffer.from(token, 'base64').toString('utf8');
      if (!/^[0-9]+$/.test(decoded)) {
        sendError(response, 400, 'invalid', 'page token is invalid');
        return;
      }
      offset = Number(decoded);
    }
    const maxResultsRaw = params.get('maxResults');
    let limit = this.pageSize;
    if (maxResultsRaw !== null) {
      if (!/^[0-9]+$/.test(maxResultsRaw)) {
        sendError(response, 400, 'invalid', 'maxResults is invalid');
        return;
      }
      const requested = Number(maxResultsRaw);
      if (requested > 0) limit = Math.min(limit, requested);
    }
    const allKeys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const page = allKeys.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const truncated = nextOffset < allKeys.length;
    const items = page.map((key) => {
      const entry = this.objects.get(key)!;
      return {
        kind: 'storage#object',
        name: key,
        size: String(entry.body.length),
        updated: entry.lastModified.toISOString(),
      };
    });
    const payload: Record<string, unknown> = { kind: 'storage#objects' };
    if (items.length > 0) payload['items'] = items;
    if (truncated) {
      payload['nextPageToken'] = Buffer.from(String(nextOffset), 'utf8').toString('base64');
    }
    sendJson(response, 200, payload);
  }
}
