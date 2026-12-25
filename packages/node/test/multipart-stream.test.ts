import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { NovaError } from '../src/errors.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import {
  createGraphStoreMultipartStream,
  resolveGraphStoreMultipart,
  type ResolvedGraphStorePart,
} from '../src/http/sparql-protocol.ts';

function multipartBody(
  boundary: string,
  parts: readonly { readonly headers: readonly string[]; readonly body: string | Buffer }[],
  preamble = '',
  epilogue = '',
): Buffer {
  const chunks = parts.map((part) =>
    Buffer.concat([
      Buffer.from(`\r\n--${boundary}\r\n${part.headers.join('\r\n')}\r\n\r\n`, 'latin1'),
      Buffer.isBuffer(part.body) ? part.body : Buffer.from(part.body, 'utf8'),
    ]),
  );
  return Buffer.concat([
    Buffer.from(preamble, 'latin1'),
    ...chunks,
    Buffer.from(`\r\n--${boundary}--\r\n${epilogue}`, 'latin1'),
  ]);
}

function chunkedStream(
  contentType: string,
  body: Buffer,
  chunkSizes: readonly number[],
  url = 'http://h/sparql/graph',
): readonly ResolvedGraphStorePart[] {
  const stream = createGraphStoreMultipartStream(contentType, new URL(url));
  let offset = 0;
  let sizeIndex = 0;
  while (offset < body.length) {
    const size = Math.max(1, chunkSizes[sizeIndex % chunkSizes.length]!);
    stream.push(body.subarray(offset, Math.min(body.length, offset + size)));
    offset += size;
    sizeIndex += 1;
  }
  return stream.finish();
}

function expectNovaError(fn: () => unknown, code: string, status: number): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

interface TestServer {
  readonly base: string;
  readonly dir: string;
  readonly server: NovaServer;
  close(): Promise<void>;
}

async function startNova(maxBodyBytes?: number): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-multipart-stream-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    ...(maxBodyBytes === undefined ? {} : { limits: { maxBodyBytes, maxItemBytes: maxBodyBytes } }),
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    dir,
    server,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('streaming multipart parser matches buffered resolution byte-by-byte across chunks', () => {
  const boundary = 'streamb';
  const body = multipartBody(
    boundary,
    [
      {
        headers: ['Content-Disposition: form-data; name="default"', 'Content-Type: text/turtle'],
        body: '<urn:s1> <urn:p> "one" .',
      },
      {
        headers: [
          'Content-Disposition: form-data; name="urn:graph"',
          'Content-Type: multipart/mixed; boundary=inner',
        ],
        body: multipartBody('inner', [
          {
            headers: ['Content-Type: text/turtle'],
            body: '<urn:s2> <urn:p> <urn:o2> .',
          },
          {
            headers: ['Content-Type: application/n-triples; charset=utf-8'],
            body: '<urn:s3> <urn:p> "three" .\n',
          },
        ]),
      },
    ],
    'preamble text\r\n',
    'epilogue ignored',
  );
  const contentType = `multipart/form-data; boundary=${boundary}`;
  const expected = resolveGraphStoreMultipart({
    method: 'POST',
    url: new URL('http://h/sparql/graph'),
    contentType,
    body,
  });
  assert.equal(expected.length, 3);
  for (const sizes of [[1], [2], [3], [5], [17], [boundary.length], [body.length]]) {
    const actual = chunkedStream(contentType, body, sizes);
    assert.deepEqual(actual, expected, `chunk pattern ${sizes.join(',')}`);
  }
  // A trailing CRLF is not required by the buffered parser, and neither by the stream.
  const noCrlf = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="default"\r\nContent-Type: text/turtle\r\n\r\n<urn:a> <urn:b> <urn:c> .`, 'latin1'),
    Buffer.from(`--${boundary}--`, 'latin1'),
  ]);
  assert.deepEqual(
    chunkedStream(contentType, noCrlf, [1]),
    resolveGraphStoreMultipart({ method: 'POST', url: new URL('http://h/sparql/graph'), contentType, body: noCrlf }),
  );
});

test('streaming multipart parser honours multipart/related start order and blank-node separation', () => {
  const boundary = 'relb';
  const contentType = `multipart/related; boundary=${boundary}; type="text/turtle"; start="<root>"`;
  const body = multipartBody(boundary, [
    {
      headers: [
        'Content-Disposition: attachment; name="urn:second"',
        'Content-Type: text/turtle',
        'Content-ID: <other>',
      ],
      body: '<urn:a> <urn:p> _:x .',
    },
    {
      headers: [
        'Content-Disposition: attachment; name="urn:first"',
        'Content-ID: <root>',
      ],
      body: '<urn:b> <urn:p> _:x .',
    },
  ]);
  const url = 'http://h/sparql/graph';
  const expected = resolveGraphStoreMultipart({
    method: 'POST',
    url: new URL(url),
    contentType,
    body,
  });
  assert.deepEqual(
    chunkedStream(contentType, body, [1, 7, 2, 11], url),
    expected,
  );
  assert.deepEqual(expected.map((part) => part.target), ['urn:first', 'urn:second']);
  assert.deepEqual(chunkedStream(contentType, body, [body.length + 5], url), expected);
});

test('streaming multipart parser handles empty bodies and rejects truncation and malformed delimiters', () => {
  const url = new URL('http://h/sparql/graph');
  const contentType = 'multipart/form-data; boundary=b';
  const empty = createGraphStoreMultipartStream(contentType, url);
  empty.push(new Uint8Array(0));
  assert.deepEqual(empty.finish(), []);

  const missing = createGraphStoreMultipartStream(contentType, url);
  missing.push(Buffer.from('no delimiter here'));
  const missingError = expectNovaError(() => missing.finish(), 'E_VALIDATION_FAILED', 400);
  assert.match(missingError.message, /missing boundary delimiter/);

  const badDelimiter = createGraphStoreMultipartStream(contentType, url);
  badDelimiter.push(Buffer.from('--bX'));
  const badError = expectNovaError(() => badDelimiter.push(Buffer.from('\r\n')), 'E_VALIDATION_FAILED', 400);
  assert.match(badError.message, /expected CRLF after boundary/);

  const cutDelimiter = createGraphStoreMultipartStream(contentType, url);
  cutDelimiter.push(Buffer.from('--b\r\nContent-Type: text/turtle\r\n\r\n'));
  expectNovaError(() => cutDelimiter.finish(), 'E_VALIDATION_FAILED', 400);

  const cutHeaders = createGraphStoreMultipartStream(contentType, url);
  cutHeaders.push(Buffer.from('--b\r\nContent-Type: text/turtle'));
  const headersError = expectNovaError(() => cutHeaders.finish(), 'E_VALIDATION_FAILED', 400);
  assert.match(headersError.message, /unterminated part headers/);

  const cutTail = createGraphStoreMultipartStream(contentType, url);
  cutTail.push(Buffer.from('--b\r\nContent-Type: text/turtle\r\n\r\n<urn:a> <urn:b> <urn:c> .\r\n--b'));
  expectNovaError(() => cutTail.finish(), 'E_VALIDATION_FAILED', 400);

  const cutMarker = createGraphStoreMultipartStream(contentType, url);
  cutMarker.push(Buffer.from('--b\r\nContent-Type: text/turtle\r\n\r\n<urn:a> <urn:b> <urn:c> .\r\n--b-'));
  const markerError = expectNovaError(() => cutMarker.finish(), 'E_VALIDATION_FAILED', 400);
  assert.match(markerError.message, /expected CRLF after boundary/);

  const badMarker = createGraphStoreMultipartStream(contentType, url);
  const badMarkerError = expectNovaError(
    () =>
      badMarker.push(
        Buffer.from('--b\r\nContent-Type: text/turtle\r\n\r\n<urn:a> <urn:b> <urn:c> .\r\n--b\rX'),
      ),
    'E_VALIDATION_FAILED',
    400,
  );
  assert.match(badMarkerError.message, /expected CRLF after boundary/);
});

test('streaming multipart parser rejects invalid part headers before the part body arrives', () => {
  const url = new URL('http://h/sparql/graph');
  const contentType = 'multipart/form-data; boundary=b';
  const early = (headerLines: readonly string[], mediaType = contentType): NovaError => {
    const stream = createGraphStoreMultipartStream(mediaType, url);
    return expectNovaError(
      () => stream.push(Buffer.from(`--b\r\n${headerLines.join('\r\n')}\r\n\r\n`, 'latin1')),
      'E_VALIDATION_FAILED',
      400,
    );
  };
  assert.match(
    early(['Content-Disposition: attachment; name="default"', 'Content-Type: text/turtle']).message,
    /Content-Disposition must be form-data/,
  );
  assert.match(early(['Content-Disposition: form-data; name="relative/graph"']).message, /absolute graph IRI/);
  assert.match(
    early(['Content-Disposition: form-data; name="default"', 'Content-Location: ftp://h/x']).message,
    /Content-Location must be an HTTP URL/,
  );
  assert.match(
    early(['Content-Disposition: form-data; name="default"', 'Content-Type: text/turtle; charset=']).message,
    /empty charset parameter/,
  );
  assert.match(early([' continued', 'Content-Disposition: form-data; name="default"']).message, /header continuation/);
  const transfer = expectNovaError(
    () => {
      const stream = createGraphStoreMultipartStream(contentType, url);
      stream.push(
        Buffer.from(
          '--b\r\nContent-Disposition: form-data; name="default"\r\nContent-Transfer-Encoding: gzip\r\n\r\n',
          'latin1',
        ),
      );
    },
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.match(transfer.message, /transfer encoding gzip is not supported/);
  const nested = expectNovaError(
    () => {
      const stream = createGraphStoreMultipartStream(contentType, url);
      stream.push(
        Buffer.from(
          '--b\r\nContent-Disposition: form-data; name="default"\r\nContent-Type: multipart/alternative; boundary=x\r\n\r\n',
          'latin1',
        ),
      );
    },
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.match(nested.message, /nested multipart/);
  const media = expectNovaError(
    () => {
      const stream = createGraphStoreMultipartStream(contentType, url);
      stream.push(
        Buffer.from(
          '--b\r\nContent-Disposition: form-data; name="default"\r\nContent-Type: text/plain\r\n\r\n',
          'latin1',
        ),
      );
    },
    'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    415,
  );
  assert.deepEqual((media.context as { supported: readonly string[] }).supported.length, 5);
  const nestedContainer = expectNovaError(
    () => {
      const stream = createGraphStoreMultipartStream(contentType, url);
      stream.push(
        Buffer.from(
          '--b\r\nContent-Disposition: form-data; name="default"\r\nContent-Type: multipart/mixed\r\n\r\n',
          'latin1',
        ),
      );
    },
    'E_VALIDATION_FAILED',
    400,
  );
  assert.match(nestedContainer.message, /boundary parameter/);
  expectNovaError(
    () => createGraphStoreMultipartStream('text/turtle', url),
    'E_VALIDATION_FAILED',
    400,
  );
  expectNovaError(
    () => createGraphStoreMultipartStream(contentType, new URL('http://h/sparql/graph?graph=urn:g')),
    'E_VALIDATION_FAILED',
    400,
  );
});

test('HTTP multipart upload streams chunks and commits atomically', async () => {
  const ts = await startNova();
  try {
    const boundary = 'httpstream';
    const contentType = `multipart/form-data; boundary=${boundary}`;
    const body = multipartBody(boundary, [
      {
        headers: ['Content-Disposition: form-data; name="default"', 'Content-Type: text/turtle'],
        body: '<urn:s1> <urn:p> "one" .',
      },
      {
        headers: ['Content-Disposition: form-data; name="urn:g"', 'Content-Type: text/turtle'],
        body: '<urn:s2> <urn:p> <urn:o2> .',
      },
    ]);
    const url = new URL(`${ts.base}/sparql/graph`);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(url, {
        method: 'POST',
        headers: { 'content-type': contentType, 'transfer-encoding': 'chunked' },
      });
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      let offset = 0;
      const step = (): void => {
        if (offset >= body.length) {
          req.end();
          return;
        }
        const end = Math.min(body.length, offset + 7);
        req.write(body.subarray(offset, end));
        offset = end;
        setImmediate(step);
      };
      step();
    });
    assert.equal(status, 204);
    const graph = await fetch(`${ts.base}/sparql/graph?default`, {
      headers: { accept: 'application/n-triples' },
    });
    assert.equal(graph.status, 200);
    assert.equal(await graph.text(), '<urn:s1> <urn:p> "one" .\n');
    const named = await fetch(`${ts.base}/sparql/graph?graph=urn:g`, {
      headers: { accept: 'application/n-triples' },
    });
    assert.equal(named.status, 200);
    assert.equal(await named.text(), '<urn:s2> <urn:p> <urn:o2> .\n');
  } finally {
    await ts.close();
  }
});

test('HTTP multipart rejects a malformed part header before the request body completes', async () => {
  const ts = await startNova();
  try {
    const url = new URL(`${ts.base}/sparql/graph`);
    const result = await new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
      const req = httpRequest(url, {
        method: 'POST',
        headers: {
          'content-type': 'multipart/form-data; boundary=b',
          'transfer-encoding': 'chunked',
        },
      });
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error('server did not reject the malformed header before the request ended'));
      }, 3000);
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      });
      req.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      // Headers end here; no part body and no closing delimiter are ever sent.
      req.write(
        Buffer.from(
          '--b\r\nContent-Disposition: attachment; name="default"\r\nContent-Type: text/turtle\r\n\r\n',
          'latin1',
        ),
      );
    });
    assert.equal(result.status, 400);
    assert.match(result.body, /E_VALIDATION_FAILED/);
  } finally {
    await ts.close();
  }
});

test('HTTP multipart enforces the body limit on declared and streamed lengths', async () => {
  const ts = await startNova(64);
  try {
    const tooLarge = await fetch(`${ts.base}/sparql/graph`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
      body: new Uint8Array(Buffer.alloc(65, 0x61)),
    });
    assert.equal(tooLarge.status, 413);
    const declared = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(new URL(`${ts.base}/sparql/graph`), {
        method: 'POST',
        headers: {
          'content-type': 'multipart/form-data; boundary=b',
          'content-length': '65',
        },
      });
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(declared, 413);
    const empty = await fetch(`${ts.base}/sparql/graph`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
    });
    assert.equal(empty.status, 204);
    const query = await fetch(`${ts.base}/sparql/graph?graph=urn:g`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
      body: new Uint8Array(Buffer.from('--b--\r\n', 'latin1')),
    });
    assert.equal(query.status, 400);
  } finally {
    await ts.close();
  }
});
