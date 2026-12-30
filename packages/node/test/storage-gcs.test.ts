import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runStorageBackendConformance } from '@agentix-e/db-node/backup';
import { NovaError } from '../src/errors.ts';
import {
  GCS_DEFAULT_ENDPOINT,
  GCS_MAX_ATTEMPTS,
  GCS_MAX_LIST_RESULTS,
  GCS_MAX_REQUEST_TIMEOUT_MS,
  GCS_MAX_RETRY_DELAY_MS,
  GCS_REGISTRATION_NAME,
  GcsObjectStoreBackend,
  GcsObjectStoreError,
  createGcsObjectStoreRegistration,
} from '../src/index.ts';
import { FakeGcsServer } from './support/fake-gcs.ts';
import { TEST_TLS_CERT, TEST_TLS_KEY } from './support/fake-s3.ts';

const CREDS = { accessToken: 'test-token-1' };

function code(expected: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === expected;
}

test('gcs backend validates options, keys and prefixes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'novadb-gcs-validation-'));
  const server = new FakeGcsServer({ ...CREDS });
  const endpoint = await server.start();
  try {
    const invalidOptions: unknown[] = [
      null,
      42,
      {},
      { bucket: '', credentials: CREDS },
      { bucket: 'ab', credentials: CREDS },
      { bucket: 'Bad-Bucket', credentials: CREDS },
      { bucket: 'bad bucket', credentials: CREDS },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 42 },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: '' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'not a url' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'ftp://localhost:9000' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://user@localhost:9000' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://:pass@localhost:9000' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://localhost:9000?x=1' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://localhost:9000#frag' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://localhost:9000/prefix' },
      { bucket: 'novadb-archive', credentials: null },
      { bucket: 'novadb-archive', credentials: {} },
      { bucket: 'novadb-archive', credentials: { accessToken: '' } },
      { bucket: 'novadb-archive', credentials: { accessToken: 5 } },
      { bucket: 'novadb-archive', credentials: { accessToken: 'bad token' } },
      { bucket: 'novadb-archive', credentials: { accessToken: 'line\ntoken' } },
      { bucket: 'novadb-archive', credentials: CREDS, requestBudget: 0 },
      { bucket: 'novadb-archive', credentials: CREDS, requestBudget: 1025 },
      { bucket: 'novadb-archive', credentials: CREDS, requestBudget: 1.5 },
      { bucket: 'novadb-archive', credentials: CREDS, requestBudget: '2' },
      { bucket: 'novadb-archive', credentials: CREDS, requestTimeoutMs: 0 },
      {
        bucket: 'novadb-archive',
        credentials: CREDS,
        requestTimeoutMs: GCS_MAX_REQUEST_TIMEOUT_MS + 1,
      },
      { bucket: 'novadb-archive', credentials: CREDS, requestTimeoutMs: 1.5 },
      { bucket: 'novadb-archive', credentials: CREDS, maxAttempts: 0 },
      { bucket: 'novadb-archive', credentials: CREDS, maxAttempts: GCS_MAX_ATTEMPTS + 1 },
      { bucket: 'novadb-archive', credentials: CREDS, maxAttempts: 2.5 },
      { bucket: 'novadb-archive', credentials: CREDS, retryBaseDelayMs: -1 },
      {
        bucket: 'novadb-archive',
        credentials: CREDS,
        retryBaseDelayMs: GCS_MAX_RETRY_DELAY_MS + 1,
      },
      {
        bucket: 'novadb-archive',
        credentials: CREDS,
        retryMaxDelayMs: GCS_MAX_RETRY_DELAY_MS + 1,
      },
      {
        bucket: 'novadb-archive',
        credentials: CREDS,
        retryBaseDelayMs: 10,
        retryMaxDelayMs: 5,
      },
      { bucket: 'novadb-archive', credentials: CREDS, tlsCa: '' },
      { bucket: 'novadb-archive', credentials: CREDS, tlsCa: '   ' },
      { bucket: 'novadb-archive', credentials: CREDS, tlsCa: 5 },
    ];
    for (const options of invalidOptions) {
      assert.throws(
        () => new GcsObjectStoreBackend(options as never),
        code('E_VALIDATION_FAILED'),
      );
    }
    const defaults = new GcsObjectStoreBackend({ bucket: 'novadb-archive', credentials: CREDS });
    assert.equal(defaults.name, 'gcs');
    assert.equal(GCS_DEFAULT_ENDPOINT, 'https://storage.googleapis.com');
    assert.equal(GCS_MAX_LIST_RESULTS, 1000);
    const configured = new GcsObjectStoreBackend({
      bucket: 'novadb-archive',
      credentials: () => CREDS,
      endpoint: 'http://localhost:9000',
      maxAttempts: 1,
      requestBudget: 2,
      requestTimeoutMs: 500,
      retryBaseDelayMs: 0,
      retryMaxDelayMs: 0,
      tlsCa: 'PEM',
    });
    assert.equal(configured.name, 'gcs');

    const backend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      retryBaseDelayMs: 0,
    });
    const source = join(base, 'source.txt');
    writeFileSync(source, 'payload');
    const directory = join(base, 'directory');
    mkdirSync(directory);
    const badKeys: unknown[] = [
      '',
      '/absolute',
      'a/../b',
      'a/./b',
      'a//b',
      'a\\b',
      `a${String.fromCharCode(1)}b`,
      'x'.repeat(1025),
      42,
    ];
    for (const key of badKeys) {
      await assert.rejects(backend.delete(key as never), code('E_VALIDATION_FAILED'));
      await assert.rejects(
        backend.download(key as never, join(base, 'out')),
        code('E_VALIDATION_FAILED'),
      );
      await assert.rejects(backend.upload(source, key as never), code('E_VALIDATION_FAILED'));
    }
    const badPrefixes: unknown[] = [
      '/',
      'a//b',
      'a/../b',
      'a/./b',
      'a\\b',
      `a${String.fromCharCode(1)}b`,
      'x'.repeat(1025),
      42,
    ];
    for (const prefix of badPrefixes) {
      await assert.rejects(backend.list(prefix as never), code('E_VALIDATION_FAILED'));
    }
    await assert.rejects(
      backend.upload(directory, 'objects/directory'),
      code('E_VALIDATION_FAILED'),
    );
    await assert.rejects(
      backend.upload(join(base, 'missing.txt'), 'objects/missing.txt'),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
    );
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('gcs registration helper defaults routing metadata and accepts overrides', () => {
  const defaults = createGcsObjectStoreRegistration({
    bucket: 'novadb-archive',
    credentials: CREDS,
  });
  assert.equal(defaults.name, GCS_REGISTRATION_NAME);
  assert.equal(defaults.package, '@agentix-e/novadb-node');
  assert.deepEqual(defaults.schemes, ['gs']);
  assert.equal(defaults.priority, 0);
  assert.equal(defaults.configEpoch, 0);
  assert.equal(defaults.globalEpoch, 0);
  assert.ok(defaults.backend instanceof GcsObjectStoreBackend);
  assert.equal(defaults.backend.name, 'gcs');

  const custom = createGcsObjectStoreRegistration({
    bucket: 'novadb-archive',
    credentials: CREDS,
    name: 'gcp-gcs',
    package: '@agentix-e/novadb-extension-gcp',
    priority: 100,
    configEpoch: 2,
    globalEpoch: 3,
  });
  assert.equal(custom.name, 'gcp-gcs');
  assert.equal(custom.package, '@agentix-e/novadb-extension-gcp');
  assert.equal(custom.priority, 100);
  assert.equal(custom.configEpoch, 2);
  assert.equal(custom.globalEpoch, 3);
});

test('gcs backend passes upstream conformance, encodes keys and rejects wrong tokens', async () => {
  const server = new FakeGcsServer({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-gcs-conformance-'));
  try {
    const backend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      retryBaseDelayMs: 0,
    });
    const report = await runStorageBackendConformance(backend);
    assert.equal(report.ok, true, JSON.stringify(report.checks));
    assert.deepEqual(
      report.checks.map((check) => check.name),
      [
        'identity',
        'health',
        'upload-list-download',
        'prefix-filter',
        'overwrite',
        'missing-download-refused',
        'delete-idempotent',
        'usage-bytes',
      ],
    );
    assert.equal(server.authFailures, 0);

    const source = join(base, 'special.bin');
    writeFileSync(source, 'entities-payload');
    const specialKey = `special/a&b<c>"d'e?f#g%h.txt`;
    await backend.upload(source, specialKey);
    const uploadRequest = server.requests[server.requests.length - 1]!;
    assert.equal(uploadRequest.method, 'POST');
    assert.equal(uploadRequest.url.includes('uploadType=media'), true);
    assert.equal(uploadRequest.url.includes('name=special%2F'), true);
    const listed = await backend.list('special/');
    assert.deepEqual(
      listed.map((entry) => entry.key),
      [specialKey],
    );
    assert.equal(listed[0]!.size, 'entities-payload'.length);
    assert.equal(listed[0]!.lastModified.length > 0, true);
    const destination = join(base, 'nested', 'out.bin');
    await backend.download(specialKey, destination);
    assert.equal(readFileSync(destination, 'utf8'), 'entities-payload');
    const downloadRequest = server.requests[server.requests.length - 1]!;
    assert.equal(downloadRequest.url.includes('alt=media'), true);
    assert.equal(downloadRequest.url.includes('special%2F'), true);
    assert.equal(await backend.getUsageBytes(), 'entities-payload'.length);
    assert.equal(await backend.health().then((value) => value.ok), true);

    const wrongToken = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: { accessToken: 'wrong-token' },
      retryBaseDelayMs: 0,
    });
    await assert.rejects(
      wrongToken.upload(source, 'wrong/token.txt'),
      (error: unknown) => {
        assert.ok(error instanceof GcsObjectStoreError);
        assert.equal(error.status, 401);
        assert.equal(error.code, 'authError');
        assert.match(error.message, /bearer token does not match/);
        return true;
      },
    );
    assert.equal(server.authFailures, 1);
    await assert.rejects(
      wrongToken.download('missing/object.txt', join(base, 'wrong-out.bin')),
      (error: unknown) => error instanceof GcsObjectStoreError && error.status === 401,
    );
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('gcs backend resolves credentials per attempt and validates provider results', async () => {
  const server = new FakeGcsServer({ accessToken: ['token-1', 'token-2'] });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-gcs-rotation-'));
  try {
    const tokens = ['token-1', 'token-2'];
    let calls = 0;
    let failOnce = true;
    server.fault = (request, response, context) => {
      if (context.method !== 'POST' || !failOnce) return false;
      failOnce = false;
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end('{"error":{"code":503,"message":"busy","errors":[{"reason":"backendError"}]}}');
      return true;
    };
    const backend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: () => {
        const token = tokens[calls] ?? 'unexpected';
        calls += 1;
        return { accessToken: token };
      },
      maxAttempts: 2,
      retryBaseDelayMs: 0,
    });
    const source = join(base, 'rotate.txt');
    writeFileSync(source, 'rotate-payload');
    await backend.upload(source, 'rotate/object.txt');
    assert.equal(calls, 2);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0]!.headers.authorization, 'Bearer token-1');
    assert.equal(server.requests[1]!.headers.authorization, 'Bearer token-2');
    assert.equal(server.objectBody('rotate/object.txt')?.toString('utf8'), 'rotate-payload');

    const before = server.requests.length;
    const invalidProvider = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: () => ({ accessToken: '' }),
      retryBaseDelayMs: 0,
    });
    await assert.rejects(
      invalidProvider.upload(source, 'invalid/provider.txt'),
      code('E_VALIDATION_FAILED'),
    );
    assert.equal(server.requests.length, before);
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('gcs backend speaks HTTPS with a private CA and reports health failures', async () => {
  const server = new FakeGcsServer({ ...CREDS, tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-gcs-tls-'));
  try {
    const backend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      tlsCa: TEST_TLS_CERT,
      retryBaseDelayMs: 0,
    });
    assert.deepEqual(await backend.health(), { ok: true });
    const source = join(base, 'tls.txt');
    writeFileSync(source, 'tls-payload');
    await backend.upload(source, 'tls/object.txt');
    const destination = join(base, 'tls-out.txt');
    await backend.download('tls/object.txt', destination);
    assert.equal(readFileSync(destination, 'utf8'), 'tls-payload');

    const untrusted = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      retryBaseDelayMs: 0,
    });
    const untrustedHealth = await untrusted.health();
    assert.equal(untrustedHealth.ok, false);
    assert.match(untrustedHealth.message ?? '', /self-signed|certificate/i);

    const wrongBucket = new GcsObjectStoreBackend({
      bucket: 'other-bucket',
      endpoint,
      credentials: CREDS,
      tlsCa: TEST_TLS_CERT,
      retryBaseDelayMs: 0,
    });
    const wrongHealth = await wrongBucket.health();
    assert.equal(wrongHealth.ok, false);
    assert.match(wrongHealth.message ?? '', /HTTP 404/);
    assert.match(wrongHealth.message ?? '', /the specified bucket does not exist/);

    const errorProvider = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: () => {
        throw new Error('provider down');
      },
      tlsCa: TEST_TLS_CERT,
      retryBaseDelayMs: 0,
    });
    const providerHealth = await errorProvider.health();
    assert.equal(providerHealth.ok, false);
    assert.equal(providerHealth.message, 'provider down');

    const stringProvider = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: () => Promise.reject('raw-provider-failure'),
      tlsCa: TEST_TLS_CERT,
      retryBaseDelayMs: 0,
    });
    const stringHealth = await stringProvider.health();
    assert.equal(stringHealth.ok, false);
    assert.equal(stringHealth.message, 'raw-provider-failure');

    const closed = new FakeGcsServer({ ...CREDS });
    const closedEndpoint = await closed.start();
    await closed.close();
    const closedBackend = new GcsObjectStoreBackend({
      bucket: closed.bucket,
      endpoint: closedEndpoint,
      credentials: CREDS,
      maxAttempts: 1,
      retryBaseDelayMs: 0,
    });
    const closedHealth = await closedBackend.health();
    assert.equal(closedHealth.ok, false);
    assert.match(closedHealth.message ?? '', /failed/);
    await assert.rejects(
      closedBackend.list(''),
      (error: unknown) => {
        assert.ok(error instanceof GcsObjectStoreError);
        assert.equal(error.status, null);
        assert.equal(error.code, 'ECONNREFUSED');
        return true;
      },
    );
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('gcs backend retries HTTP, transport and timeout failures with bounded delays', async () => {
  const server = new FakeGcsServer({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-gcs-retries-'));
  try {
    const source = join(base, 'source.txt');
    writeFileSync(source, 'retry-payload');

    let remaining = 2;
    server.fault = (request, response) => {
      if (request.method !== 'POST' || remaining === 0) return false;
      remaining -= 1;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      headers['retry-after'] = remaining === 1 ? '0' : 'later';
      response.writeHead(503, headers);
      response.end(
        '{"error":{"code":503,"message":"slow down","errors":[{"reason":"rateLimitExceeded"}]}}',
      );
      return true;
    };
    const retrying = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      maxAttempts: 3,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 25,
    });
    await retrying.upload(source, 'retry/object.txt');
    assert.equal(remaining, 0);
    assert.equal(server.objectBody('retry/object.txt')?.toString('utf8'), 'retry-payload');

    for (const status of [408, 429]) {
      let failOnce = true;
      server.fault = (request, response) => {
        if (request.method === 'POST' && failOnce) {
          failOnce = false;
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end('{"message":"busy"}');
          return true;
        }
        return false;
      };
      const statusBackend = new GcsObjectStoreBackend({
        bucket: server.bucket,
        endpoint,
        credentials: CREDS,
        maxAttempts: 2,
        retryBaseDelayMs: 1,
      });
      await statusBackend.upload(source, `status-${status}/object.txt`);
      assert.equal(
        server.objectBody(`status-${status}/object.txt`)?.toString('utf8'),
        'retry-payload',
      );
    }

    const errorCases: ReadonlyArray<{
      readonly body: string;
      readonly code: string | null;
      readonly detail: string | null;
    }> = [
      { body: 'not json', code: null, detail: null },
      { body: '[]', code: null, detail: null },
      { body: '{}', code: null, detail: null },
      { body: '{"error":[]}', code: null, detail: null },
      { body: '{"error":{"message":"boom"}}', code: null, detail: 'boom' },
      {
        body: '{"error":{"message":5,"errors":"x","status":"FAILED_PRECONDITION"}}',
        code: 'FAILED_PRECONDITION',
        detail: null,
      },
      { body: '{"error":{"errors":[],"status":5}}', code: null, detail: null },
      { body: '{"error":{"errors":[5]}}', code: null, detail: null },
      { body: '{"error":{"errors":[[]]}}', code: null, detail: null },
      { body: '{"error":{"errors":[{}]}}', code: null, detail: null },
      { body: '{"error":{"errors":[{"reason":5}]}}', code: null, detail: null },
      { body: '{"error":{"errors":[{"reason":""}]}}', code: null, detail: null },
      {
        body: '{"error":{"errors":[{"reason":"invalid"}],"message":"bad request"}}',
        code: 'invalid',
        detail: 'bad request',
      },
    ];
    const matrixBackend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      retryBaseDelayMs: 0,
    });
    for (const [index, errorCase] of errorCases.entries()) {
      server.fault = (request, response) => {
        if (request.method !== 'POST') return false;
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(errorCase.body);
        return true;
      };
      const before = server.requests.length;
      await assert.rejects(
        matrixBackend.upload(source, `matrix/${index}.txt`),
        (error: unknown) => {
          assert.ok(error instanceof GcsObjectStoreError);
          assert.equal(error.status, 400);
          assert.equal(error.code, errorCase.code);
          if (errorCase.detail !== null) {
            assert.equal(error.message.includes(errorCase.detail), true);
          }
          if (errorCase.code !== null) {
            assert.equal(error.message.includes(errorCase.code), true);
          }
          return true;
        },
      );
      assert.equal(server.requests.length - before, 1);
    }

    server.fault = (request, response) => {
      if (request.method === 'POST') {
        response.writeHead(500);
        response.end();
        return true;
      }
      return false;
    };
    const exhausted = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      maxAttempts: 2,
      retryBaseDelayMs: 1,
    });
    const beforeExhausted = server.requests.length;
    await assert.rejects(
      exhausted.upload(source, 'exhausted/object.txt'),
      (error: unknown) => {
        assert.ok(error instanceof GcsObjectStoreError);
        assert.equal(error.status, 500);
        assert.equal(error.code, null);
        assert.match(error.message, /HTTP 500/);
        return true;
      },
    );
    assert.equal(server.requests.length - beforeExhausted, 2);

    let resetOnce = true;
    server.fault = (request) => {
      if (request.method === 'POST' && resetOnce) {
        resetOnce = false;
        request.socket.destroy();
        return true;
      }
      return false;
    };
    const resetBackend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      maxAttempts: 2,
      retryBaseDelayMs: 1,
    });
    await resetBackend.upload(source, 'reset/object.txt');
    assert.equal(server.objectBody('reset/object.txt')?.toString('utf8'), 'retry-payload');

    server.fault = null;
    await resetBackend.upload(source, 'download/truncated.txt');
    const payload = Buffer.from('retry-payload');
    let truncatedOnce = true;
    server.fault = (request, response) => {
      if (
        request.method === 'GET' &&
        truncatedOnce &&
        request.url?.includes('truncated.txt') === true
      ) {
        truncatedOnce = false;
        response.writeHead(200, { 'content-length': String(payload.length) });
        response.flushHeaders();
        response.write(payload.subarray(0, 4));
        setTimeout(() => response.socket?.destroy(), 25);
        return true;
      }
      return false;
    };
    const destination = join(base, 'downloaded.txt');
    await resetBackend.download('download/truncated.txt', destination);
    assert.equal(readFileSync(destination, 'utf8'), 'retry-payload');
    assert.equal(existsSync(`${destination}.partial`), false);

    let delayedOnce = true;
    server.fault = async (request) => {
      if (request.method === 'POST' && delayedOnce) {
        delayedOnce = false;
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      return false;
    };
    const timeoutBackend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      maxAttempts: 2,
      requestTimeoutMs: 30,
      retryBaseDelayMs: 1,
    });
    await timeoutBackend.upload(source, 'timeout/recovered.txt');
    assert.equal(server.objectBody('timeout/recovered.txt')?.toString('utf8'), 'retry-payload');

    server.fault = async (request) => {
      if (request.method === 'GET') {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    };
    const alwaysSlow = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      maxAttempts: 1,
      requestTimeoutMs: 20,
      retryBaseDelayMs: 0,
    });
    await assert.rejects(
      alwaysSlow.getUsageBytes(),
      (error: unknown) => {
        assert.ok(error instanceof GcsObjectStoreError);
        assert.equal(error.status, null);
        assert.equal(error.code, 'ETIMEDOUT');
        assert.match(error.message, /timed out after 20 ms/);
        return true;
      },
    );
    server.fault = (request, response) => {
      if (request.method === 'POST') {
        response.writeHead(503, { 'retry-after': '999' });
        response.end('{"error":{"code":503,"message":"slow","errors":[{"reason":"backendError"}]}}');
        return true;
      }
      return false;
    };
    const capped = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      maxAttempts: 2,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 5,
    });
    await assert.rejects(
      capped.upload(source, 'capped/object.txt'),
      (error: unknown) => error instanceof GcsObjectStoreError && error.status === 503,
    );
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('gcs backend paginates listings, rejects malformed JSON and detects token loops', async () => {
  const server = new FakeGcsServer({ ...CREDS, pageSize: 2 });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-gcs-list-'));
  try {
    const backend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      retryBaseDelayMs: 0,
    });
    const upload = async (key: string): Promise<void> => {
      const file = join(base, `${key.replace(/\//g, '_')}.txt`);
      writeFileSync(file, key);
      await backend.upload(file, key);
    };
    for (const key of ['dir/a', 'dir/b', 'dir/c', 'dir/d', 'dir/e', 'other/x']) {
      await upload(key);
    }
    const beforeList = server.requests.length;
    const listed = await backend.list('dir/');
    const listRequests = server.requests.slice(beforeList);
    assert.deepEqual(
      listed.map((entry) => entry.key),
      ['dir/a', 'dir/b', 'dir/c', 'dir/d', 'dir/e'],
    );
    assert.equal(listRequests.length, 3);
    assert.equal(listRequests.every((request) => request.method === 'GET'), true);
    assert.equal(listRequests[0]!.url.includes(`maxResults=${GCS_MAX_LIST_RESULTS}`), true);
    assert.equal(listRequests[0]!.url.includes('prefix=dir%2F'), true);
    assert.equal(listRequests[0]!.url.includes('pageToken'), false);
    assert.equal(listRequests[1]!.url.includes('pageToken='), true);
    assert.equal(listRequests[2]!.url.includes('pageToken='), true);

    const beforeEmptyPrefix = server.requests.length;
    const all = await backend.list('');
    assert.equal(all.length, 6);
    assert.equal(server.requests[beforeEmptyPrefix]!.url.includes('prefix='), false);

    const malformedResponses = [
      'not json',
      '[]',
      '{"items":5}',
      '{"items":[5]}',
      '{"items":[[]]}',
      '{"items":[{"name":"k","size":"1"}]}',
      '{"items":[{"name":"","size":"1","updated":"t"}]}',
      '{"items":[{"name":"k","updated":"t"}]}',
      '{"items":[{"name":"k","size":"abc","updated":"t"}]}',
      '{"items":[{"name":"k","size":"99999999999999999999","updated":"t"}]}',
      '{"items":[{"name":"k","size":-1,"updated":"t"}]}',
      '{"items":[{"name":"k","size":1.5,"updated":"t"}]}',
      '{"items":[{"name":"k","size":1,"updated":""}]}',
      '{"nextPageToken":5}',
      '{"nextPageToken":""}',
    ];
    for (const body of malformedResponses) {
      server.fault = (request, response, context) => {
        if (context.method !== 'GET') return false;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(body);
        return true;
      };
      const before = server.requests.length;
      await assert.rejects(
        backend.list(''),
        (error: unknown) => {
          assert.ok(error instanceof GcsObjectStoreError);
          assert.equal(error.code, 'MalformedListResponse');
          return true;
        },
      );
      assert.equal(server.requests.length - before, 1);
    }

    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        '{"items":[{"name":"b","size":5,"updated":"t2"},{"name":"a","size":"7","updated":"t1"}],"nextPageToken":null}',
      );
      return true;
    };
    const decoded = await backend.list('');
    assert.deepEqual(decoded, [
      { key: 'a', size: 7, lastModified: 't1' },
      { key: 'b', size: 5, lastModified: 't2' },
    ]);

    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
      return true;
    };
    assert.deepEqual(await backend.list(''), []);

    let loopRequests = 0;
    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      loopRequests += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"items":[],"nextPageToken":"same"}');
      return true;
    };
    await assert.rejects(
      backend.list(''),
      (error: unknown) => {
        assert.ok(error instanceof GcsObjectStoreError);
        assert.equal(error.code, 'ListPaginationLoop');
        assert.equal(error.status, null);
        return true;
      },
    );
    assert.equal(loopRequests, 2);
    const loopRequestsLog = server.requests.slice(-2);
    assert.equal(loopRequestsLog[1]!.url.includes('pageToken=same'), true);
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('gcs backend enforces the request concurrency budget', async () => {
  const server = new FakeGcsServer({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-gcs-concurrency-'));
  try {
    const files: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const file = join(base, `file-${index}.txt`);
      writeFileSync(file, `payload-${index}`);
      files.push(file);
    }
    let active = 0;
    let maxActive = 0;
    server.fault = async () => {
      active += 1;
      if (active > maxActive) maxActive = active;
      const deadline = Date.now() + 500;
      while (active < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return false;
    };
    const backend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      requestBudget: 2,
    });
    await Promise.all(
      files.map((file, index) => backend.upload(file, `parallel/${index}.txt`)),
    );
    assert.equal(maxActive, 2);
    assert.equal(server.keys().length, 5);
    for (let index = 0; index < 5; index += 1) {
      assert.equal(
        server.objectBody(`parallel/${index}.txt`)?.toString('utf8'),
        `payload-${index}`,
      );
    }
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('gcs backend treats delete of an absent object as idempotent success', async () => {
  const server = new FakeGcsServer({ ...CREDS });
  const endpoint = await server.start();
  try {
    const backend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      retryBaseDelayMs: 0,
    });
    await backend.delete('missing/object.txt');
    server.deleteMissingStatus = 404;
    await backend.delete('missing/object.txt');
    assert.equal(server.requests.length, 2);
    assert.equal(server.authFailures, 0);

    server.fault = (request, response) => {
      if (request.method !== 'DELETE') return false;
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end('{"error":{"code":403,"message":"forbidden","errors":[{"reason":"forbidden"}]}}');
      return true;
    };
    await assert.rejects(
      backend.delete('forbidden/object.txt'),
      (error: unknown) => {
        assert.ok(error instanceof GcsObjectStoreError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'forbidden');
        return true;
      },
    );
  } finally {
    server.fault = null;
    await server.close();
  }
});

test('gcs backend cancels uploads through AbortSignal without retrying', async () => {
  const server = new FakeGcsServer({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-gcs-abort-'));
  try {
    const source = join(base, 'source.txt');
    writeFileSync(source, 'cancel-payload');
    const backend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      requestTimeoutMs: 300,
      credentials: CREDS,
      maxAttempts: 3,
      retryBaseDelayMs: 1,
    });
    const isAbort = (error: unknown): boolean =>
      error instanceof Error &&
      error.name === 'AbortError' &&
      (error as { code?: string }).code === 'ABORT_ERR';

    const pre = new AbortController();
    pre.abort();
    const beforePre = server.requests.length;
    await assert.rejects(backend.upload(source, 'abort/pre.txt', pre.signal), isAbort);
    assert.equal(server.requests.length, beforePre);
    assert.equal(server.objectBody('abort/pre.txt'), undefined);

    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    server.fault = async (request) => {
      if (request.method === 'POST' && request.url?.includes('in-flight.txt') === true) {
        requestStarted();
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return false;
    };
    const beforeInFlight = server.requests.length;
    const inFlight = new AbortController();
    const pending = backend.upload(source, 'abort/in-flight.txt', inFlight.signal);
    await started;
    inFlight.abort();
    await assert.rejects(pending, isAbort);
    assert.equal(server.requests.length - beforeInFlight, 1);
    server.fault = null;

    server.fault = (request, response) => {
      if (request.method === 'POST' && request.url?.includes('backoff.txt') === true) {
        response.writeHead(503, { 'content-type': 'application/xml' });
        response.end('<?xml version="1.0"?><Error><Code>SlowDown</Code></Error>');
        return true;
      }
      return false;
    };
    const backoffBackend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      requestTimeoutMs: 300,
      credentials: CREDS,
      maxAttempts: 3,
      retryBaseDelayMs: 1_000,
      retryMaxDelayMs: 1_000,
    });
    const backoff = new AbortController();
    const startedAt = Date.now();
    const backoffRun = backoffBackend.upload(source, 'abort/backoff.txt', backoff.signal);
    setTimeout(() => backoff.abort(), 30);
    await assert.rejects(backoffRun, isAbort);
    assert.ok(Date.now() - startedAt < 700, 'abort during backoff must not wait for the retry delay');
    assert.equal(
      server.requests.filter((entry) => entry.url.includes('backoff.txt')).length,
      1,
    );
    server.fault = null;

    const credentialAbort = new AbortController();
    const credentialBackend = new GcsObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      requestTimeoutMs: 300,
      credentials: async () => {
        credentialAbort.abort();
        return CREDS;
      },
    });
    const beforeCredential = server.requests.length;
    await assert.rejects(
      credentialBackend.upload(source, 'abort/credentials.txt', credentialAbort.signal),
      isAbort,
    );
    assert.equal(server.requests.length, beforeCredential);
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});
