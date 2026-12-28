import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';

/**
 * Self-signed localhost certificate for HTTPS tests. The key is a throwaway
 * test fixture, never a deployment secret.
 */
export const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCm5W+UuFwtEjIE
qgO75c5RtNz/q2qr0o46QyJ0JzMUMCGfnXBE7KIHBOrn3l6qpS6uo1CFHCrQZ0ni
maVZL9cvig9wo3uVfPbUezAMYpbpIeZY2EerOdIybJ9wWonsJXRprI4gzIp9boiD
wmdyQTTswKsa3Y1lyXIcEkaWX0KmijTMdOuoWISuoUeN4BlrW+5uWfWnY2Ny2wAd
WXURvOVdDMeasSyqJTAfOgcs9a0sWpLOZsog7cmhccT3ialsc1sFYy7Q16Re8em1
hnXB4Pn8veNY8UtNCCq91ub1QxGxDqVndQaDIkqQA/Sby9XhqDcB6/9wdJJU7R0j
uxvcSTOrAgMBAAECggEAR/l0SFfFcK6DIZ3MZHDzrCrqj9v18cmpCpk/N4ZcMd2b
8oDsFN1T9uD5CSvN+Zuo6SmHJRCDqkKRC4clVrQaAedxRytJtashq3rAuuadnEbB
VxlWtxIFgzdy/vocttlkPdprpNtw8i0D9IaXJB/Y2i0w3TIks3vPmSmMhXbpgHYw
3rzcNLav2YakL3T0DNBnDRCE2E/siLucW1IRU2AT+ZHAIZFfUkFvgFcr9rNI6DRA
pfW3XxccH7GUk0GbY+mqzBlty3Y2g7BjqFMdxXrUXwqHXCbip97rw1FnmQce3/mJ
o9EDHRByqTRFNLoWYn0WMGtA9MaepeIn4E/xma11qQKBgQDhh7GyMLq764qZXKJ8
JKoewbaWHo2nNo1T7m5eddG0paK/MC1NfC2HHuXkWCt0eGBIuFwhlZ4k+CJn7IH4
Jjac6iXp0BuN73Fadcif5y3SO9k51YW8sjqSdm/P/btsnpp4TF1BY9gZf3oGgIeo
0HWctUOs6xp5pm/ZRAOz3FGG3wKBgQC9cczhbfPh4uwX56B5tVcd7emUsjaCjwkt
Rn3rCYFPjWXL6pHGyAGW9dDHA3+nARXKR2c50tqo+YKgx1SflsBYf5RQ1VRr7Ht3
SOIFM/VzVTAlY/OBykdco+0nl9Pyy8gCac7fpto9cNCF0LWGKc/8C+GeUz+Grwsq
nddBEq4otQKBgAUvnJtvWWvmz6oVIjtekHbil3M+Qp2cuIU8j1cmuGrCAEsLLY+B
kn5v7HNiv6UO+4/QhXXUPe21svzWyGpPXqQfEj4dJfUOk3m0Caf7pecWrzkQOuIK
6yPhC1MqD3xA7WZkwyQ0yoxTjRfHLtdn67xtwp+gTFyNwjapxLgHEezbAoGAU8tO
UDgOM8/nlftCJBNt4TMmqjrZmY4jBP+1Go0twT5N1JCAwmgdK+S24BBQGlKEjOBg
bFczmKIkgXEpoR1RHtPvioGRwdrsEasPLjX5T3ZSwXcgcjxCrFtlvqmNektgwJCE
jLCEv8Byu33BjQJZmKa4uQshgjVSvxrp50KX/jECgYEAxUhmmeGUjNPOxfulxDiz
mQqBkBLFMXGxWB0JEZix4Jq3XYgnvGxx9akcOYG03bdMgnSo3W77N4xnGr3bxH2u
LWmW+gBjmxbTWomtt7ltrZw7fZghU1xD8lgRWLvJUUzmwfjSTnVak0Z0/sMPzTze
3cD6fF6HNOrm3uaJSHakdtY=
-----END PRIVATE KEY-----`;

export const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDFjCCAf6gAwIBAgIBATANBgkqhkiG9w0BAQsFADAUMRIwEAYDVQQDDAlsb2Nh
bGhvc3QwHhcNMjAwMTAxMDAwMDAwWhcNNDAwMTAxMDAwMDAwWjAUMRIwEAYDVQQD
DAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCm5W+U
uFwtEjIEqgO75c5RtNz/q2qr0o46QyJ0JzMUMCGfnXBE7KIHBOrn3l6qpS6uo1CF
HCrQZ0nimaVZL9cvig9wo3uVfPbUezAMYpbpIeZY2EerOdIybJ9wWonsJXRprI4g
zIp9boiDwmdyQTTswKsa3Y1lyXIcEkaWX0KmijTMdOuoWISuoUeN4BlrW+5uWfWn
Y2Ny2wAdWXURvOVdDMeasSyqJTAfOgcs9a0sWpLOZsog7cmhccT3ialsc1sFYy7Q
16Re8em1hnXB4Pn8veNY8UtNCCq91ub1QxGxDqVndQaDIkqQA/Sby9XhqDcB6/9w
dJJU7R0juxvcSTOrAgMBAAGjczBxMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/
BAQDAgKEMBMGA1UdJQQMMAoGCCsGAQUFBwMBMBoGA1UdEQQTMBGCCWxvY2FsaG9z
dIcEfwAAATAdBgNVHQ4EFgQUHxlVHD+BPjuOAiE4aU1okP+uZicwDQYJKoZIhvcN
AQELBQADggEBAF8YiEfyoB0UVPqNaOlKtkUIDJR+YUbBx9qdpQ3AoNScpBPMrt8h
kFhe1a4azXGNrhJktfRvkGfUBGxHbZDLPM5prrWyvacCLOvnvGbxWyTE96fkCUtk
P37eABcEFwKsM3qHOqIfhkfe0WvwUnY3FUgzFUrlncd3RVfkwuKdvcf6XYPso00e
4vXaymT42D/Wyb7jbtmTmsr9hqrq3xoEn7wPzY5mS/tZshhZBrW5qPr9M0fRnmyv
yhsWsQfxCXnPEByQ0WW8KB8ST+cgW+S4/fHIA4szA71p8+wGkc3AUHyZqXMOUegL
9uxBohxCSp2mrjrijTZ/xHnVqgANuQSwhVI=
-----END CERTIFICATE-----`;

export interface FakeS3Options {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region?: string;
  readonly bucket?: string;
  readonly sessionToken?: string;
  readonly pageSize?: number;
  readonly tls?: { readonly key: string; readonly cert: string };
}

export interface FakeS3StoredObject {
  body: Buffer;
  lastModified: Date;
}

export interface FakeS3RequestLog {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

export interface FakeS3Context {
  readonly method: string;
  readonly rawPath: string;
  readonly rawQuery: string;
  readonly body: Buffer;
  readonly headers: IncomingHttpHeaders;
  readonly index: number;
}

export type FakeS3Fault = (
  request: IncomingMessage,
  response: ServerResponse,
  context: FakeS3Context,
) => boolean | void | Promise<boolean | void>;

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => {
    return `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmacSha256(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}

function canonicalQueryString(rawQuery: string): string {
  if (rawQuery.length === 0) return '';
  const pairs: Array<readonly [string, string]> = [];
  for (const part of rawQuery.split('&')) {
    const equals = part.indexOf('=');
    const key = equals === -1 ? part : part.slice(0, equals);
    const value = equals === -1 ? '' : part.slice(equals + 1);
    pairs.push([
      encodeRfc3986(decodeURIComponent(key.replace(/\+/g, ' '))),
      encodeRfc3986(decodeURIComponent(value.replace(/\+/g, ' '))),
    ]);
  }
  pairs.sort((left, right) => {
    if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1;
    if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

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

function sendXml(response: ServerResponse, status: number, code: string, message: string): void {
  const body = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error>`;
  sendBuffer(response, status, Buffer.from(body, 'utf8'), { 'content-type': 'application/xml' });
}

/**
 * Minimal S3-compatible HTTP server for tests. Every request is verified
 * against AWS Signature Version 4 with independently written canonicalization;
 * objects live in memory and listings paginate with continuation tokens.
 */
export class FakeS3Server {
  readonly objects = new Map<string, FakeS3StoredObject>();
  readonly requests: FakeS3RequestLog[] = [];
  readonly region: string;
  readonly bucket: string;
  signatureFailures = 0;
  active = 0;
  maxConcurrent = 0;
  pageSize: number;
  deleteMissingStatus: 204 | 404 = 204;
  fault: FakeS3Fault | null = null;
  endpoint = '';
  port = 0;
  readonly #options: FakeS3Options;
  readonly #server: Server;

  constructor(options: FakeS3Options) {
    this.#options = options;
    this.region = options.region ?? 'us-east-1';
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
    if (address === null) throw new Error('fake s3 server did not bind');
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
      const context: FakeS3Context = {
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
      const authFailure = this.#verifySignature(method, rawPath, rawQuery, body, request.headers);
      if (authFailure !== null) {
        this.signatureFailures += 1;
        sendXml(response, 403, authFailure.code, authFailure.message);
        return;
      }
      this.#dispatch(method, response, rawPath, rawQuery, body);
    } catch (error) {
      sendXml(
        response,
        500,
        'InternalError',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  #verifySignature(
    method: string,
    rawPath: string,
    rawQuery: string,
    body: Buffer,
    headers: IncomingHttpHeaders,
  ): { readonly code: string; readonly message: string } | null {
    const authorization = headers.authorization;
    if (authorization === undefined) {
      return { code: 'AccessDenied', message: 'missing authorization header' };
    }
    const match =
      /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
        authorization,
      );
    if (match === null) {
      return { code: 'AuthorizationHeaderMalformed', message: 'authorization header is malformed' };
    }
    const parts = match[1]!.split('/');
    if (parts.length !== 5) {
      return { code: 'AuthorizationHeaderMalformed', message: 'credential scope is malformed' };
    }
    const [accessKeyId, dateStamp, region, service, terminator] = parts as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (accessKeyId !== this.#options.accessKeyId) {
      return { code: 'InvalidAccessKeyId', message: 'unknown access key' };
    }
    if (region !== this.region || service !== 's3' || terminator !== 'aws4_request') {
      return { code: 'AuthorizationHeaderMalformed', message: 'credential scope does not match' };
    }
    const signedHeaderText = match[2]!;
    const signedHeaders = signedHeaderText.split(';');
    for (const required of ['host', 'x-amz-content-sha256', 'x-amz-date']) {
      if (!signedHeaders.includes(required)) {
        return { code: 'AuthorizationHeaderMalformed', message: `missing signed header ${required}` };
      }
    }
    const amzDate = headerText(headers['x-amz-date']);
    if (!/^\d{8}T\d{6}Z$/.test(amzDate) || amzDate.slice(0, 8) !== dateStamp) {
      return { code: 'AuthorizationHeaderMalformed', message: 'x-amz-date is malformed' };
    }
    const payloadHash = headerText(headers['x-amz-content-sha256']);
    if (payloadHash !== sha256Hex(body)) {
      return { code: 'XAmzContentSHA256Mismatch', message: 'payload hash does not match body' };
    }
    if (
      this.#options.sessionToken !== undefined &&
      headers['x-amz-security-token'] !== this.#options.sessionToken
    ) {
      return { code: 'InvalidToken', message: 'session token does not match' };
    }
    const canonicalHeaders = signedHeaders
      .map((name) => `${name}:${headerText(headers[name]).trim().replace(/\s+/g, ' ')}\n`)
      .join('');
    const canonicalRequest = [
      method,
      rawPath,
      canonicalQueryString(rawQuery),
      canonicalHeaders,
      signedHeaderText,
      payloadHash,
    ].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join('\n');
    const dateKey = hmacSha256(`AWS4${this.#options.secretAccessKey}`, dateStamp);
    const regionKey = hmacSha256(dateKey, region);
    const serviceKey = hmacSha256(regionKey, 's3');
    const signingKey = hmacSha256(serviceKey, 'aws4_request');
    const expected = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    const expectedBytes = Buffer.from(expected, 'utf8');
    const providedBytes = Buffer.from(match[3]!, 'utf8');
    if (
      expectedBytes.length !== providedBytes.length ||
      !timingSafeEqual(expectedBytes, providedBytes)
    ) {
      return { code: 'SignatureDoesNotMatch', message: 'signature does not match' };
    }
    return null;
  }

  #dispatch(
    method: string,
    response: ServerResponse,
    rawPath: string,
    rawQuery: string,
    body: Buffer,
  ): void {
    const host = headerText(response.req.headers.host);
    const virtualHosted = host.startsWith(`${this.bucket}.`);
    let bucketRequest: boolean;
    let objectPart: string | null = null;
    if (virtualHosted) {
      bucketRequest = rawPath === '/';
      if (!bucketRequest) objectPart = rawPath.slice(1);
    } else {
      const base = `/${this.bucket}`;
      if (rawPath === base || rawPath === `${base}/`) {
        bucketRequest = true;
      } else if (rawPath.startsWith(`${base}/`)) {
        bucketRequest = false;
        objectPart = rawPath.slice(base.length + 1);
      } else {
        sendXml(response, 404, 'NoSuchBucket', 'bucket does not match the configured bucket');
        return;
      }
    }
    if (bucketRequest) {
      if (method === 'HEAD') {
        sendBuffer(response, 200);
        return;
      }
      const params = new URLSearchParams(rawQuery);
      if (method === 'GET' && params.get('list-type') === '2') {
        this.#handleList(response, params);
        return;
      }
      sendXml(response, 400, 'InvalidArgument', 'unsupported bucket operation');
      return;
    }
    let key: string;
    try {
      key = objectPart!
        .split('/')
        .map((segment) => decodeURIComponent(segment))
        .join('/');
    } catch {
      sendXml(response, 400, 'InvalidURI', 'object key is not valid percent-encoding');
      return;
    }
    if (method === 'PUT') {
      this.objects.set(key, { body, lastModified: new Date() });
      const etag = createHash('md5').update(body).digest('hex');
      sendBuffer(response, 200, undefined, { etag: `"${etag}"` });
      return;
    }
    if (method === 'GET') {
      const entry = this.objects.get(key);
      if (entry === undefined) {
        sendXml(response, 404, 'NoSuchKey', 'the specified key does not exist');
        return;
      }
      sendBuffer(response, 200, entry.body, {
        'content-type': 'application/octet-stream',
        'last-modified': entry.lastModified.toUTCString(),
      });
      return;
    }
    if (method === 'DELETE') {
      if (this.objects.delete(key)) {
        sendBuffer(response, 204);
        return;
      }
      if (this.deleteMissingStatus === 404) {
        sendXml(response, 404, 'NoSuchKey', 'the specified key does not exist');
        return;
      }
      sendBuffer(response, 204);
      return;
    }
    sendXml(response, 405, 'MethodNotAllowed', `method ${method} is not supported`);
  }

  #handleList(response: ServerResponse, params: URLSearchParams): void {
    const prefix = params.get('prefix') ?? '';
    const token = params.get('continuation-token');
    let offset = 0;
    if (token !== null) {
      const decoded = Buffer.from(token, 'base64').toString('utf8');
      if (!/^[0-9]+$/.test(decoded)) {
        sendXml(response, 400, 'InvalidArgument', 'continuation token is invalid');
        return;
      }
      offset = Number(decoded);
    }
    const maxKeysRaw = params.get('max-keys');
    let limit = this.pageSize;
    if (maxKeysRaw !== null) {
      if (!/^[0-9]+$/.test(maxKeysRaw)) {
        sendXml(response, 400, 'InvalidArgument', 'max-keys is invalid');
        return;
      }
      const requested = Number(maxKeysRaw);
      if (requested > 0) limit = Math.min(limit, requested);
    }
    const allKeys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const page = allKeys.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const truncated = nextOffset < allKeys.length;
    const contents = page
      .map((key) => {
        const entry = this.objects.get(key)!;
        return `<Contents><Key>${escapeXml(key)}</Key><LastModified>${entry.lastModified.toISOString()}</LastModified><ETag>"${createHash('md5').update(entry.body).digest('hex')}"</ETag><Size>${entry.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
      })
      .join('');
    const nextToken = truncated
      ? `<NextContinuationToken>${escapeXml(Buffer.from(String(nextOffset), 'utf8').toString('base64'))}</NextContinuationToken>`
      : '';
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${escapeXml(this.bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${limit}</MaxKeys><IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>${contents}${nextToken}</ListBucketResult>`;
    sendBuffer(response, 200, Buffer.from(xml, 'utf8'), { 'content-type': 'application/xml' });
  }
}
