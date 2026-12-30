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
  S3_DEFAULT_REGION,
  S3_MAX_ATTEMPTS,
  S3_MAX_LIST_KEYS,
  S3_MAX_REQUEST_TIMEOUT_MS,
  S3_MAX_RETRY_DELAY_MS,
  S3_REGISTRATION_NAME,
  S3ObjectStoreBackend,
  S3ObjectStoreError,
  createS3ObjectStoreRegistration,
} from '../src/index.ts';
import { FakeS3Server, TEST_TLS_CERT, TEST_TLS_KEY } from './support/fake-s3.ts';

const CREDS = { accessKeyId: 'AKIATESTKEY', secretAccessKey: 'test-secret-key' };

function code(expected: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === expected;
}

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('s3 backend validates options, keys and prefixes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'novadb-s3-validation-'));
  const server = new FakeS3Server({ ...CREDS });
  const endpoint = await server.start();
  try {
    const invalidOptions: unknown[] = [
      null,
      42,
      {},
      { bucket: '', credentials: CREDS },
      { bucket: 'bad bucket', credentials: CREDS },
      { bucket: 'novadb-archive', credentials: CREDS, region: 'bad region' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 42 },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: '' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'not a url' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'ftp://localhost:9000' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://user@localhost:9000' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://:pass@localhost:9000' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://localhost:9000?x=1' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://localhost:9000#frag' },
      { bucket: 'novadb-archive', credentials: CREDS, endpoint: 'http://localhost:9000/prefix' },
      { bucket: 'novadb-archive', credentials: CREDS, addressing: 'host' },
      { bucket: 'novadb-archive', credentials: null },
      { bucket: 'novadb-archive', credentials: {} },
      { bucket: 'novadb-archive', credentials: { accessKeyId: 'a', secretAccessKey: '' } },
      {
        bucket: 'novadb-archive',
        credentials: { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 5 },
      },
      {
        bucket: 'novadb-archive',
        credentials: { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: '' },
      },
      { bucket: 'novadb-archive', credentials: CREDS, requestBudget: 0 },
      { bucket: 'novadb-archive', credentials: CREDS, requestBudget: 1025 },
      { bucket: 'novadb-archive', credentials: CREDS, requestBudget: 1.5 },
      { bucket: 'novadb-archive', credentials: CREDS, requestBudget: '2' },
      { bucket: 'novadb-archive', credentials: CREDS, requestTimeoutMs: 0 },
      {
        bucket: 'novadb-archive',
        credentials: CREDS,
        requestTimeoutMs: S3_MAX_REQUEST_TIMEOUT_MS + 1,
      },
      { bucket: 'novadb-archive', credentials: CREDS, maxAttempts: 0 },
      { bucket: 'novadb-archive', credentials: CREDS, maxAttempts: S3_MAX_ATTEMPTS + 1 },
      { bucket: 'novadb-archive', credentials: CREDS, retryBaseDelayMs: -1 },
      {
        bucket: 'novadb-archive',
        credentials: CREDS,
        retryMaxDelayMs: S3_MAX_RETRY_DELAY_MS + 1,
      },
      { bucket: 'novadb-archive', credentials: CREDS, retryBaseDelayMs: 10, retryMaxDelayMs: 5 },
      { bucket: 'novadb-archive', credentials: CREDS, tlsCa: '' },
      { bucket: 'novadb-archive', credentials: CREDS, tlsCa: 5 },
    ];
    for (const options of invalidOptions) {
      assert.throws(
        () => new S3ObjectStoreBackend(options as never),
        code('E_VALIDATION_FAILED'),
      );
    }
    const defaults = new S3ObjectStoreBackend({ bucket: 'novadb-archive', credentials: CREDS });
    assert.equal(defaults.name, 's3');
    assert.equal(S3_DEFAULT_REGION, 'us-east-1');
    assert.equal(S3_MAX_LIST_KEYS, 1000);
    const configured = new S3ObjectStoreBackend({
      bucket: 'novadb-archive',
      credentials: CREDS,
      region: 'eu-west-1',
      endpoint: 'http://localhost:9000',
      addressing: 'virtual',
      maxAttempts: 1,
      requestBudget: 2,
      requestTimeoutMs: 500,
      retryBaseDelayMs: 0,
      retryMaxDelayMs: 0,
      tlsCa: 'PEM',
    });
    assert.equal(configured.name, 's3');

    const backend = new S3ObjectStoreBackend({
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
      await assert.rejects(backend.download(key as never, join(base, 'out')), code('E_VALIDATION_FAILED'));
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
    await assert.rejects(backend.upload(directory, 'objects/directory'), code('E_VALIDATION_FAILED'));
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

test('s3 registration helper defaults routing metadata and accepts overrides', () => {
  const defaults = createS3ObjectStoreRegistration({
    bucket: 'novadb-archive',
    credentials: CREDS,
  });
  assert.equal(defaults.name, S3_REGISTRATION_NAME);
  assert.equal(defaults.package, '@agentix-e/novadb-node');
  assert.deepEqual(defaults.schemes, ['s3']);
  assert.equal(defaults.priority, 0);
  assert.equal(defaults.configEpoch, 0);
  assert.equal(defaults.globalEpoch, 0);
  assert.ok(defaults.backend instanceof S3ObjectStoreBackend);
  assert.equal(defaults.backend.name, 's3');

  const custom = createS3ObjectStoreRegistration({
    bucket: 'novadb-archive',
    credentials: CREDS,
    name: 'aws-s3',
    package: '@agentix-e/novadb-extension-aws',
    priority: 100,
    configEpoch: 2,
    globalEpoch: 3,
  });
  assert.equal(custom.name, 'aws-s3');
  assert.equal(custom.package, '@agentix-e/novadb-extension-aws');
  assert.equal(custom.priority, 100);
  assert.equal(custom.configEpoch, 2);
  assert.equal(custom.globalEpoch, 3);
});

test('s3 backend passes upstream storage conformance and verifies session tokens', async () => {
  const server = new FakeS3Server({ ...CREDS, sessionToken: 'session-token-1' });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-s3-conformance-'));
  try {
    const backend = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: { ...CREDS, sessionToken: 'session-token-1' },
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
    assert.equal(server.signatureFailures, 0);

    const source = join(base, 'special.bin');
    writeFileSync(source, 'xml-entities');
    const specialKey = `special/a&b<c>"d'e.txt`;
    await backend.upload(source, specialKey);
    const listed = await backend.list('special/');
    assert.deepEqual(
      listed.map((entry) => entry.key),
      [specialKey],
    );
    assert.equal(listed[0]!.size, 'xml-entities'.length);
    const destination = join(base, 'nested', 'out.bin');
    await backend.download(specialKey, destination);
    assert.equal(readFileSync(destination, 'utf8'), 'xml-entities');

    const before = server.requests.length;
    const wrongSecret = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: { ...CREDS, secretAccessKey: 'wrong-secret', sessionToken: 'session-token-1' },
      retryBaseDelayMs: 0,
    });
    await assert.rejects(
      wrongSecret.upload(source, 'wrong/secret.txt'),
      (error: unknown) => {
        assert.ok(error instanceof S3ObjectStoreError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'SignatureDoesNotMatch');
        assert.match(error.message, /SignatureDoesNotMatch/);
        return true;
      },
    );
    assert.equal(server.requests.length - before, 1);

    const wrongToken = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: { ...CREDS, sessionToken: 'other-token' },
    });
    await assert.rejects(
      wrongToken.upload(source, 'wrong/token.txt'),
      (error: unknown) => {
        assert.ok(error instanceof S3ObjectStoreError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'InvalidToken');
        return true;
      },
    );
    const missingToken = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
    });
    await assert.rejects(
      missingToken.upload(source, 'wrong/missing-token.txt'),
      (error: unknown) => error instanceof S3ObjectStoreError && error.code === 'InvalidToken',
    );
    assert.equal(server.objectBody('wrong/secret.txt'), undefined);
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('s3 backend supports virtual-hosted addressing and rotating credential providers', async () => {
  const server = new FakeS3Server({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-s3-virtual-'));
  try {
    const source = join(base, 'source.txt');
    writeFileSync(source, 'virtual-payload');
    let calls = 0;
    const backend = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      addressing: 'virtual',
      credentials: async () => {
        calls += 1;
        return { ...CREDS };
      },
      retryBaseDelayMs: 0,
    });
    await backend.upload(source, 'objects/a.txt');
    assert.equal(calls, 1);
    const listed = await backend.list('objects/');
    assert.equal(calls, 2);
    assert.deepEqual(
      listed.map((entry) => entry.key),
      ['objects/a.txt'],
    );
    assert.equal(await backend.getUsageBytes(), 'virtual-payload'.length);
    assert.equal(calls, 3);
    const destination = join(base, 'downloads', 'a.txt');
    await backend.download('objects/a.txt', destination);
    assert.equal(readFileSync(destination, 'utf8'), 'virtual-payload');
    assert.equal(calls, 4);
    assert.deepEqual(await backend.health(), { ok: true });
    assert.equal(calls, 5);
    await backend.delete('objects/a.txt');
    assert.equal(calls, 6);
    assert.deepEqual(server.keys(), []);

    assert.ok(
      server.requests.every((request) =>
        String(request.headers.host).startsWith(`${server.bucket}.localhost:`),
      ),
    );
    assert.ok(server.requests.some((request) => request.url === '/?list-type=2&max-keys=1000'));
    assert.ok(server.requests.every((request) => !request.url.startsWith('/novadb-archive')));

    const invalidProvider = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: () => ({ accessKeyId: '', secretAccessKey: 'x' }),
    });
    await assert.rejects(invalidProvider.list(''), code('E_VALIDATION_FAILED'));
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('s3 backend speaks HTTPS with a private CA and reports health failures', async () => {
  const server = new FakeS3Server({ ...CREDS, tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT } });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-s3-tls-'));
  try {
    const source = join(base, 'source.txt');
    writeFileSync(source, 'tls-payload');
    const backend = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      tlsCa: TEST_TLS_CERT,
    });
    await backend.upload(source, 'secure/object.txt');
    assert.equal(server.objectBody('secure/object.txt')?.toString('utf8'), 'tls-payload');
    const destination = join(base, 'out.txt');
    await backend.download('secure/object.txt', destination);
    assert.equal(readFileSync(destination, 'utf8'), 'tls-payload');
    assert.deepEqual(await backend.health(), { ok: true });
    assert.deepEqual(
      (await backend.list('secure/')).map((entry) => entry.key),
      ['secure/object.txt'],
    );

    const wrongBucket = new S3ObjectStoreBackend({
      bucket: 'other-bucket',
      endpoint,
      credentials: CREDS,
      tlsCa: TEST_TLS_CERT,
    });
    const missing = await wrongBucket.health();
    assert.equal(missing.ok, false);
    assert.match(missing.message ?? '', /HTTP 404/);

    const untrusted = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      maxAttempts: 1,
    });
    const untrustedHealth = await untrusted.health();
    assert.equal(untrustedHealth.ok, false);
    assert.equal(typeof untrustedHealth.message, 'string');

    const failingProvider = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: () => {
        throw 'provider down';
      },
      tlsCa: TEST_TLS_CERT,
    });
    const providerFailure = await failingProvider.health();
    assert.deepEqual(providerFailure, { ok: false, message: 'provider down' });
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }

  const closedServer = new FakeS3Server({ ...CREDS });
  const closedEndpoint = await closedServer.start();
  await closedServer.close();
  const unavailable = new S3ObjectStoreBackend({
    bucket: closedServer.bucket,
    endpoint: closedEndpoint,
    credentials: CREDS,
    requestTimeoutMs: 200,
    retryBaseDelayMs: 0,
  });
  const health = await unavailable.health();
  assert.equal(health.ok, false);
  assert.equal(typeof health.message, 'string');
  await assert.rejects(
    unavailable.list(''),
    (error: unknown) => {
      assert.ok(error instanceof S3ObjectStoreError);
      assert.equal(error.status, null);
      return true;
    },
  );
});

test('s3 backend retries HTTP, transport and timeout failures with bounded delays', async () => {
  const server = new FakeS3Server({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-s3-retries-'));
  try {
    const source = join(base, 'source.txt');
    writeFileSync(source, 'retry-payload');

    let remaining = 2;
    server.fault = (request, response, context) => {
      if (context.method !== 'PUT' || remaining === 0) return false;
      remaining -= 1;
      const headers: Record<string, string> = { 'content-type': 'application/xml' };
      headers['retry-after'] = remaining === 1 ? '0' : 'later';
      response.writeHead(503, headers);
      response.end(
        '<?xml version="1.0"?><Error><Code>SlowDown</Code><Message>reduce rate</Message></Error>',
      );
      return true;
    };
    const retrying = new S3ObjectStoreBackend({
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
        if (request.method === 'PUT' && failOnce) {
          failOnce = false;
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end('{"message":"busy"}');
          return true;
        }
        return false;
      };
      const statusBackend = new S3ObjectStoreBackend({
        bucket: server.bucket,
        endpoint,
        credentials: CREDS,
        maxAttempts: 2,
        retryBaseDelayMs: 1,
      });
      await statusBackend.upload(source, `status-${status}/object.txt`);
      assert.equal(server.objectBody(`status-${status}/object.txt`)?.toString('utf8'), 'retry-payload');
    }

    server.fault = (request, response) => {
      if (request.method === 'PUT') {
        response.writeHead(500);
        response.end();
        return true;
      }
      return false;
    };
    const exhausted = new S3ObjectStoreBackend({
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
        assert.ok(error instanceof S3ObjectStoreError);
        assert.equal(error.status, 500);
        assert.equal(error.code, null);
        assert.match(error.message, /HTTP 500/);
        return true;
      },
    );
    assert.equal(server.requests.length - beforeExhausted, 2);

    let resetOnce = true;
    server.fault = (request) => {
      if (request.method === 'PUT' && resetOnce) {
        resetOnce = false;
        request.socket.destroy();
        return true;
      }
      return false;
    };
    const resetBackend = new S3ObjectStoreBackend({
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
      if (request.method === 'PUT' && delayedOnce) {
        delayedOnce = false;
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      return false;
    };
    const timeoutBackend = new S3ObjectStoreBackend({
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
    const alwaysSlow = new S3ObjectStoreBackend({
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
        assert.ok(error instanceof S3ObjectStoreError);
        assert.equal(error.status, null);
        assert.equal(error.code, 'ETIMEDOUT');
        assert.match(error.message, /timed out after 20 ms/);
        return true;
      },
    );
    server.fault = (request, response) => {
      if (request.method === 'PUT') {
        response.writeHead(503, { 'retry-after': '999' });
        response.end('<?xml version="1.0"?><Error><Code>SlowDown</Code></Error>');
        return true;
      }
      return false;
    };
    const capped = new S3ObjectStoreBackend({
      bucket: server.bucket,
      endpoint,
      credentials: CREDS,
      maxAttempts: 2,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 5,
    });
    await assert.rejects(
      capped.upload(source, 'capped/object.txt'),
      (error: unknown) => error instanceof S3ObjectStoreError && error.status === 503,
    );
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('s3 backend paginates listings, rejects malformed XML and detects token loops', async () => {
  const server = new FakeS3Server({ ...CREDS, pageSize: 2 });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-s3-list-'));
  try {
    const backend = new S3ObjectStoreBackend({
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
    assert.equal(listRequests[0]!.url.includes('list-type=2'), true);
    assert.equal(listRequests[0]!.url.includes(`max-keys=${S3_MAX_LIST_KEYS}`), true);
    assert.equal(listRequests[0]!.url.includes('prefix=dir%2F'), true);
    assert.equal(listRequests[0]!.url.includes('continuation-token'), false);
    assert.equal(listRequests[1]!.url.includes('continuation-token='), true);
    assert.equal(listRequests[2]!.url.includes('continuation-token='), true);

    const beforeEmptyPrefix = server.requests.length;
    const all = await backend.list('');
    assert.equal(all.length, 6);
    assert.equal(server.requests[beforeEmptyPrefix]!.url.includes('prefix='), false);

    const malformedResponses = [
      '<not-list/>',
      '<ListBucketResult><IsTruncated>maybe</IsTruncated></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false',
      '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Size>1</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>k</Key><Size>abc</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>k</Key><Size></Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>k</Key><Size>99999999999999999999</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>k</Key><Size>1</Size></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>k</Key><Size>1</Size><LastModified></LastModified></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>k</Key><Size>1</Size><LastModified>t</LastModified>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>k</Size><LastModified>t</LastModified></Contents></ListBucketResult>',
    ];
    for (const xml of malformedResponses) {
      server.fault = (request, response, context) => {
        if (context.method !== 'GET') return false;
        response.writeHead(200, { 'content-type': 'application/xml' });
        response.end(xml);
        return true;
      };
      const before = server.requests.length;
      await assert.rejects(
        backend.list(''),
        (error: unknown) => {
          assert.ok(error instanceof S3ObjectStoreError);
          assert.equal(error.code, 'MalformedListResponse');
          return true;
        },
      );
      assert.equal(server.requests.length - before, 1);
    }

    const entityXml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a&amp;b&#67;&#x44;&#x110000;&#1114112;&nbsp;</Key><LastModified>t</LastModified><Size>7</Size></Contents></ListBucketResult>`;
    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(entityXml);
      return true;
    };
    const decoded = await backend.list('');
    assert.deepEqual(decoded, [
      {
        key: 'a&bCD&#x110000;&#1114112;&nbsp;',
        size: 7,
        lastModified: 't',
      },
    ]);

    let loopRequests = 0;
    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      loopRequests += 1;
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(
        '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>',
      );
      return true;
    };
    await assert.rejects(
      backend.list(''),
      (error: unknown) => {
        assert.ok(error instanceof S3ObjectStoreError);
        assert.equal(error.code, 'ListPaginationLoop');
        assert.equal(error.status, null);
        return true;
      },
    );
    assert.equal(loopRequests, 2);
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('s3 backend enforces the request concurrency budget', async () => {
  const server = new FakeS3Server({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-s3-concurrency-'));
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
    const backend = new S3ObjectStoreBackend({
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

test('s3 backend treats delete of an absent object as idempotent success', async () => {
  const server = new FakeS3Server({ ...CREDS });
  const endpoint = await server.start();
  try {
    const backend = new S3ObjectStoreBackend({ bucket: server.bucket, endpoint, credentials: CREDS });
    await backend.delete('missing/object.txt');
    server.deleteMissingStatus = 404;
    await backend.delete('missing/object.txt');
    assert.equal(server.requests.length, 2);
    assert.equal(server.signatureFailures, 0);
  } finally {
    await server.close();
  }
});

test('s3 backend cancels uploads through AbortSignal without retrying', async () => {
  const server = new FakeS3Server({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-s3-abort-'));
  try {
    const source = join(base, 'source.txt');
    writeFileSync(source, 'cancel-payload');
    const backend = new S3ObjectStoreBackend({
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
      if (request.method === 'PUT' && request.url?.includes('in-flight.txt') === true) {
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
      if (request.method === 'PUT' && request.url?.includes('backoff.txt') === true) {
        response.writeHead(503, { 'content-type': 'application/xml' });
        response.end('<?xml version="1.0"?><Error><Code>SlowDown</Code></Error>');
        return true;
      }
      return false;
    };
    const backoffBackend = new S3ObjectStoreBackend({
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
    const credentialBackend = new S3ObjectStoreBackend({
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
