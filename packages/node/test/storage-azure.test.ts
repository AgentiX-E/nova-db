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
  AZURE_BLOB_ENDPOINT_SUFFIX,
  AZURE_MAX_ATTEMPTS,
  AZURE_MAX_LIST_RESULTS,
  AZURE_MAX_REQUEST_TIMEOUT_MS,
  AZURE_MAX_RETRY_DELAY_MS,
  AZURE_REGISTRATION_NAME,
  AZURE_STORAGE_API_VERSION,
  AzureObjectStoreBackend,
  AzureObjectStoreError,
  createAzureObjectStoreRegistration,
} from '../src/index.ts';
import { FakeAzureServer } from './support/fake-azure.ts';
import { TEST_TLS_CERT, TEST_TLS_KEY } from './support/fake-s3.ts';

const ACCOUNT = 'novadbarchive';
const CONTAINER = 'snapshots';
const KEY_TEXT = 'novadb-azure-test-account-key-material';
const KEY = Buffer.from(KEY_TEXT, 'utf8').toString('base64');
const OTHER_KEY = Buffer.from('novadb-azure-wrong-account-key', 'utf8').toString('base64');
const CREDS = { accountKey: KEY };

function code(expected: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === expected;
}

function listXml(inner: string): string {
  return `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ContainerName="${CONTAINER}">${inner}</EnumerationResults>`;
}

test('azure backend validates options, keys and prefixes', async () => {
  const base = mkdtempSync(join(tmpdir(), 'novadb-azure-validation-'));
  const server = new FakeAzureServer({ ...CREDS, account: ACCOUNT, container: CONTAINER });
  const endpoint = await server.start();
  try {
    const invalidOptions: unknown[] = [
      null,
      42,
      undefined,
      {},
      { account: '', container: CONTAINER, credentials: CREDS },
      { account: 'ab', container: CONTAINER, credentials: CREDS },
      { account: 'UpperACCOUNT', container: CONTAINER, credentials: CREDS },
      { account: 'bad account', container: CONTAINER, credentials: CREDS },
      { account: 'a'.repeat(25), container: CONTAINER, credentials: CREDS },
      { account: ACCOUNT, container: 'ab', credentials: CREDS },
      { account: ACCOUNT, container: 'Bad-Container', credentials: CREDS },
      { account: ACCOUNT, container: 'bad--double', credentials: CREDS },
      { account: ACCOUNT, container: '-leading', credentials: CREDS },
      { account: ACCOUNT, container: 42, credentials: CREDS },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, endpoint: 42 },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, endpoint: '' },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, endpoint: 'not a url' },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        endpoint: 'ftp://localhost:9000',
      },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        endpoint: 'http://user@localhost:9000',
      },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        endpoint: 'http://:pass@localhost:9000',
      },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        endpoint: 'http://localhost:9000?x=1',
      },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        endpoint: 'http://localhost:9000#frag',
      },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        endpoint: 'http://localhost:9000/prefix',
      },
      { account: ACCOUNT, container: CONTAINER, credentials: null },
      { account: ACCOUNT, container: CONTAINER, credentials: {} },
      { account: ACCOUNT, container: CONTAINER, credentials: { accountKey: '' } },
      { account: ACCOUNT, container: CONTAINER, credentials: { accountKey: 5 } },
      { account: ACCOUNT, container: CONTAINER, credentials: { accountKey: 'not base64!!' } },
      { account: ACCOUNT, container: CONTAINER, credentials: { accountKey: '====' } },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, requestBudget: 0 },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, requestBudget: 1025 },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, requestBudget: 1.5 },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, requestBudget: '2' },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, requestTimeoutMs: 0 },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        requestTimeoutMs: AZURE_MAX_REQUEST_TIMEOUT_MS + 1,
      },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, requestTimeoutMs: 1.5 },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, maxAttempts: 0 },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        maxAttempts: AZURE_MAX_ATTEMPTS + 1,
      },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, maxAttempts: 2.5 },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, retryBaseDelayMs: -1 },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        retryBaseDelayMs: AZURE_MAX_RETRY_DELAY_MS + 1,
      },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        retryMaxDelayMs: AZURE_MAX_RETRY_DELAY_MS + 1,
      },
      {
        account: ACCOUNT,
        container: CONTAINER,
        credentials: CREDS,
        retryBaseDelayMs: 10,
        retryMaxDelayMs: 5,
      },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, tlsCa: '' },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, tlsCa: '   ' },
      { account: ACCOUNT, container: CONTAINER, credentials: CREDS, tlsCa: 5 },
    ];
    for (const options of invalidOptions) {
      assert.throws(
        () => new AzureObjectStoreBackend(options as never),
        code('E_VALIDATION_FAILED'),
      );
    }
    const defaults = new AzureObjectStoreBackend({
      account: ACCOUNT,
      container: CONTAINER,
      credentials: CREDS,
    });
    assert.equal(defaults.name, 'azure');
    assert.equal(AZURE_BLOB_ENDPOINT_SUFFIX, '.blob.core.windows.net');
    assert.equal(AZURE_STORAGE_API_VERSION, '2021-12-02');
    assert.equal(AZURE_MAX_LIST_RESULTS, 1000);
    const configured = new AzureObjectStoreBackend({
      account: ACCOUNT,
      container: CONTAINER,
      credentials: () => CREDS,
      endpoint: 'http://localhost:9000',
      maxAttempts: 1,
      requestBudget: 2,
      requestTimeoutMs: 500,
      retryBaseDelayMs: 0,
      retryMaxDelayMs: 0,
      tlsCa: 'PEM',
    });
    assert.equal(configured.name, 'azure');

    const backend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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

test('azure registration helper defaults routing metadata and accepts overrides', () => {
  const defaults = createAzureObjectStoreRegistration({
    account: ACCOUNT,
    container: CONTAINER,
    credentials: CREDS,
  });
  assert.equal(defaults.name, AZURE_REGISTRATION_NAME);
  assert.equal(defaults.package, '@agentix-e/novadb-node');
  assert.deepEqual(defaults.schemes, ['azure']);
  assert.equal(defaults.priority, 0);
  assert.equal(defaults.configEpoch, 0);
  assert.equal(defaults.globalEpoch, 0);
  assert.ok(defaults.backend instanceof AzureObjectStoreBackend);
  assert.equal(defaults.backend.name, 'azure');

  const custom = createAzureObjectStoreRegistration({
    account: ACCOUNT,
    container: CONTAINER,
    credentials: CREDS,
    name: 'cloud-azure',
    package: '@agentix-e/novadb-extension-aws',
    priority: 100,
    configEpoch: 2,
    globalEpoch: 3,
  });
  assert.equal(custom.name, 'cloud-azure');
  assert.equal(custom.package, '@agentix-e/novadb-extension-aws');
  assert.equal(custom.priority, 100);
  assert.equal(custom.configEpoch, 2);
  assert.equal(custom.globalEpoch, 3);
});

test('azure backend passes upstream conformance, encodes keys and rejects wrong keys', async () => {
  const server = new FakeAzureServer({ ...CREDS, account: ACCOUNT, container: CONTAINER });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-azure-conformance-'));
  try {
    const backend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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
    assert.equal(uploadRequest.method, 'PUT');
    assert.equal(uploadRequest.url.includes('special/a%26b%3Cc%3E%22d%27e%3Ff%23g%25h.txt'), true);
    assert.equal(uploadRequest.headers['x-ms-blob-type'], 'BlockBlob');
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
    assert.equal(downloadRequest.method, 'GET');
    assert.equal(
      downloadRequest.url.includes('special/a%26b%3Cc%3E%22d%27e%3Ff%23g%25h.txt'),
      true,
    );
    assert.equal(await backend.getUsageBytes(), 'entities-payload'.length);
    assert.equal(await backend.health().then((value) => value.ok), true);

    const wrongKey = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
      endpoint,
      credentials: { accountKey: OTHER_KEY },
      retryBaseDelayMs: 0,
    });
    await assert.rejects(
      wrongKey.upload(source, 'wrong/key.txt'),
      (error: unknown) => {
        assert.ok(error instanceof AzureObjectStoreError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'AuthenticationFailed');
        assert.match(error.message, /Server failed to authenticate the request/);
        return true;
      },
    );
    assert.equal(server.authFailures, 1);
    await assert.rejects(
      wrongKey.download('missing/object.txt', join(base, 'wrong-out.bin')),
      (error: unknown) => error instanceof AzureObjectStoreError && error.status === 403,
    );
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('azure backend resolves credentials per attempt and validates provider results', async () => {
  const secondKey = Buffer.from('novadb-azure-rotated-account-key', 'utf8').toString('base64');
  const server = new FakeAzureServer({
    accountKey: [KEY, secondKey],
    account: ACCOUNT,
    container: CONTAINER,
  });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-azure-rotation-'));
  try {
    const keys = [KEY, secondKey];
    let calls = 0;
    let failOnce = true;
    server.fault = (request, response, context) => {
      if (context.method !== 'PUT' || !failOnce) return false;
      failOnce = false;
      response.writeHead(503, { 'content-type': 'application/xml' });
      response.end('<Error><Code>ServerBusy</Code><Message>busy</Message></Error>');
      return true;
    };
    const backend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
      endpoint,
      credentials: () => {
        const accountKey = keys[calls] ?? 'unexpected';
        calls += 1;
        return { accountKey };
      },
      maxAttempts: 2,
      retryBaseDelayMs: 0,
    });
    const source = join(base, 'rotate.txt');
    writeFileSync(source, 'rotate-payload');
    await backend.upload(source, 'rotate/object.txt');
    assert.equal(calls, 2);
    assert.equal(server.requests.length, 2);
    assert.deepEqual(server.signedKeys, [KEY, secondKey]);
    assert.equal(server.objectBody('rotate/object.txt')?.toString('utf8'), 'rotate-payload');

    const before = server.requests.length;
    const invalidProvider = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
      endpoint,
      credentials: () => ({ accountKey: 'bad!!' }),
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

test('azure backend speaks HTTPS with a private CA and reports health failures', async () => {
  const server = new FakeAzureServer({
    ...CREDS,
    account: ACCOUNT,
    container: CONTAINER,
    tls: { key: TEST_TLS_KEY, cert: TEST_TLS_CERT },
  });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-azure-tls-'));
  try {
    const backend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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

    const untrusted = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
      endpoint,
      credentials: CREDS,
      retryBaseDelayMs: 0,
    });
    const untrustedHealth = await untrusted.health();
    assert.equal(untrustedHealth.ok, false);
    assert.match(untrustedHealth.message ?? '', /self-signed|certificate/i);

    const wrongContainer = new AzureObjectStoreBackend({
      account: server.account,
      container: 'other-container',
      endpoint,
      credentials: CREDS,
      tlsCa: TEST_TLS_CERT,
      retryBaseDelayMs: 0,
    });
    const wrongHealth = await wrongContainer.health();
    assert.equal(wrongHealth.ok, false);
    assert.match(wrongHealth.message ?? '', /HTTP 404/);
    assert.match(wrongHealth.message ?? '', /ContainerNotFound/);
    assert.match(wrongHealth.message ?? '', /specified container does not exist/);

    const errorProvider = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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

    const stringProvider = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
      endpoint,
      credentials: () => Promise.reject('raw-provider-failure'),
      tlsCa: TEST_TLS_CERT,
      retryBaseDelayMs: 0,
    });
    const stringHealth = await stringProvider.health();
    assert.equal(stringHealth.ok, false);
    assert.equal(stringHealth.message, 'raw-provider-failure');

    const closed = new FakeAzureServer({ ...CREDS, account: ACCOUNT, container: CONTAINER });
    const closedEndpoint = await closed.start();
    await closed.close();
    const closedBackend = new AzureObjectStoreBackend({
      account: closed.account,
      container: closed.container,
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
        assert.ok(error instanceof AzureObjectStoreError);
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

test('azure backend retries HTTP, transport and timeout failures with bounded delays', async () => {
  const server = new FakeAzureServer({ ...CREDS, account: ACCOUNT, container: CONTAINER });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-azure-retries-'));
  try {
    const source = join(base, 'source.txt');
    writeFileSync(source, 'retry-payload');
    const backend = (options: Partial<ConstructorParameters<typeof AzureObjectStoreBackend>[0]> = {}) =>
      new AzureObjectStoreBackend({
        account: server.account,
        container: server.container,
        endpoint,
        credentials: CREDS,
        retryBaseDelayMs: 0,
        ...options,
      });

    let remaining = 2;
    server.fault = (request, response) => {
      if (request.method !== 'PUT' || remaining === 0) return false;
      remaining -= 1;
      const headers: Record<string, string> = { 'content-type': 'application/xml' };
      headers['retry-after'] = remaining === 1 ? '0' : 'later';
      response.writeHead(503, headers);
      response.end('<Error><Code>ServerBusy</Code><Message>slow down</Message></Error>');
      return true;
    };
    await backend({ maxAttempts: 3, retryBaseDelayMs: 1, retryMaxDelayMs: 25 }).upload(
      source,
      'retry/object.txt',
    );
    assert.equal(remaining, 0);
    assert.equal(server.objectBody('retry/object.txt')?.toString('utf8'), 'retry-payload');

    for (const status of [408, 429]) {
      let failOnce = true;
      server.fault = (request, response) => {
        if (request.method === 'PUT' && failOnce) {
          failOnce = false;
          response.writeHead(status, { 'content-type': 'text/plain' });
          response.end('busy');
          return true;
        }
        return false;
      };
      await backend({ maxAttempts: 2, retryBaseDelayMs: 1 }).upload(
        source,
        `status-${status}/object.txt`,
      );
      assert.equal(
        server.objectBody(`status-${status}/object.txt`)?.toString('utf8'),
        'retry-payload',
      );
    }

    const errorCases: ReadonlyArray<{
      readonly body: string;
      readonly headerCode?: string;
      readonly code: string | null;
      readonly detail: string | null;
    }> = [
      { body: 'not xml', code: null, detail: null },
      { body: '', code: null, detail: null },
      { body: '<Error><Message>boom</Message></Error>', code: null, detail: 'boom' },
      { body: '<Error><Code></Code><Message>x</Message></Error>', code: null, detail: 'x' },
      { body: '<Error><Code>Bad</Code></Error>', code: 'Bad', detail: null },
      {
        body: '<Error><Code>Bad</Code><Message>a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;</Message></Error>',
        code: 'Bad',
        detail: `a & b <c> "d" 'e'`,
      },
      {
        body: '<Error><Code>Bad</Code><Message>&#x41;&#66;</Message></Error>',
        code: 'Bad',
        detail: 'AB',
      },
      {
        body: '<Error><Code>Bad</Code><Message>&#x110000;&#99999999;&unknown;</Message></Error>',
        code: 'Bad',
        detail: '&#x110000;&#99999999;&unknown;',
      },
      {
        body: '<Error><Message></Message></Error>',
        code: null,
        detail: '',
      },
      {
        body: 'oops',
        headerCode: 'HeaderCode',
        code: 'HeaderCode',
        detail: null,
      },
      {
        body: '<Error><Code>BodyCode</Code><Message>x</Message></Error>',
        headerCode: 'HeaderCode',
        code: 'BodyCode',
        detail: 'x',
      },
      {
        body: '<Error><Code></Code><Message>x</Message></Error>',
        headerCode: 'HeaderCode',
        code: 'HeaderCode',
        detail: 'x',
      },
      {
        body: '<Error><Code>BodyCode',
        headerCode: 'HeaderCode',
        code: 'HeaderCode',
        detail: null,
      },
    ];
    for (const [index, errorCase] of errorCases.entries()) {
      server.fault = (request, response) => {
        if (request.method !== 'PUT') return false;
        const headers: Record<string, string> = { 'content-type': 'application/xml' };
        if (errorCase.headerCode !== undefined) headers['x-ms-error-code'] = errorCase.headerCode;
        response.writeHead(400, headers);
        response.end(errorCase.body);
        return true;
      };
      const before = server.requests.length;
      await assert.rejects(
        backend().upload(source, `matrix/${index}.txt`),
        (error: unknown) => {
          assert.ok(error instanceof AzureObjectStoreError);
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
      if (request.method === 'PUT') {
        response.writeHead(500);
        response.end();
        return true;
      }
      return false;
    };
    const beforeExhausted = server.requests.length;
    await assert.rejects(
      backend({ maxAttempts: 2, retryBaseDelayMs: 1 }).upload(source, 'exhausted/object.txt'),
      (error: unknown) => {
        assert.ok(error instanceof AzureObjectStoreError);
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
    await backend({ maxAttempts: 2, retryBaseDelayMs: 1 }).upload(source, 'reset/object.txt');
    assert.equal(server.objectBody('reset/object.txt')?.toString('utf8'), 'retry-payload');

    server.fault = null;
    await backend().upload(source, 'download/truncated.txt');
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
    await backend({ maxAttempts: 2, retryBaseDelayMs: 1 }).download(
      'download/truncated.txt',
      destination,
    );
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
    await backend({
      maxAttempts: 2,
      requestTimeoutMs: 30,
      retryBaseDelayMs: 1,
    }).upload(source, 'timeout/recovered.txt');
    assert.equal(
      server.objectBody('timeout/recovered.txt')?.toString('utf8'),
      'retry-payload',
    );

    server.fault = async (request) => {
      if (request.method === 'GET') {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    };
    await assert.rejects(
      backend({ maxAttempts: 1, requestTimeoutMs: 20 }).getUsageBytes(),
      (error: unknown) => {
        assert.ok(error instanceof AzureObjectStoreError);
        assert.equal(error.status, null);
        assert.equal(error.code, 'ETIMEDOUT');
        assert.match(error.message, /timed out after 20 ms/);
        return true;
      },
    );
    server.fault = (request, response) => {
      if (request.method === 'PUT') {
        response.writeHead(503, { 'retry-after': '999' });
        response.end('<Error><Code>ServerBusy</Code><Message>slow</Message></Error>');
        return true;
      }
      return false;
    };
    await assert.rejects(
      backend({ maxAttempts: 2, retryBaseDelayMs: 5, retryMaxDelayMs: 5 }).upload(
        source,
        'capped/object.txt',
      ),
      (error: unknown) => error instanceof AzureObjectStoreError && error.status === 503,
    );
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('azure backend paginates listings, rejects malformed XML and detects marker loops', async () => {
  const server = new FakeAzureServer({
    ...CREDS,
    account: ACCOUNT,
    container: CONTAINER,
    pageSize: 2,
  });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-azure-list-'));
  try {
    const backend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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
    assert.equal(listRequests[0]!.url.includes(`maxresults=${AZURE_MAX_LIST_RESULTS}`), true);
    assert.equal(listRequests[0]!.url.includes('prefix=dir%2F'), true);
    assert.equal(listRequests[0]!.url.includes('marker='), false);
    assert.equal(listRequests[1]!.url.includes('marker=marker-2'), true);
    assert.equal(listRequests[2]!.url.includes('marker=marker-4'), true);
    assert.equal(listRequests.every((request) => request.url.includes('comp=list')), true);
    assert.equal(
      listRequests.every((request) => request.url.includes('restype=container')),
      true,
    );

    const beforeEmptyPrefix = server.requests.length;
    const all = await backend.list('');
    assert.equal(all.length, 6);
    assert.equal(server.requests[beforeEmptyPrefix]!.url.includes('prefix='), false);

    const blob = (inner: string): string => `<Blob>${inner}</Blob>`;
    const properties = (length = '5', modified = 'Mon, 01 Jan 2024 00:00:00 GMT'): string =>
      `<Properties><Last-Modified>${modified}</Last-Modified><Content-Length>${length}</Content-Length></Properties>`;
    const malformedResponses = [
      'not xml',
      '<EnumerationResults></EnumerationResults>',
      '<EnumerationResults><Blobs>',
      listXml('<Blobs><Blob><Name>k</Name></Blobs><NextMarker />'),
      listXml(`<Blobs>${blob('<Name></Name>')}</Blobs><NextMarker />`),
      listXml(`<Blobs>${blob('<Name>k</Name>')}</Blobs><NextMarker />`),
      listXml(`<Blobs>${blob(`<Name>k</Name><Properties><Content-Length>5</Content-Length></Properties>`)}</Blobs><NextMarker />`),
      listXml(`<Blobs>${blob(`<Name>k</Name>${properties('abc')}`)}</Blobs><NextMarker />`),
      listXml(`<Blobs>${blob(`<Name>k</Name>${properties('99999999999999999999')}`)}</Blobs><NextMarker />`),
      listXml(`<Blobs>${blob(`<Name>k</Name><Properties><Content-Length>5</Content-Length></Properties>`)}</Blobs><NextMarker />`),
      listXml(`<Blobs>${blob(`<Name>k</Name>${properties('5', '')}`)}</Blobs><NextMarker />`),
      listXml('<Blobs />'),
      listXml('<Blobs /><NextMarker>unterminated'),
    ];
    for (const body of malformedResponses) {
      server.fault = (request, response, context) => {
        if (context.method !== 'GET') return false;
        response.writeHead(200, { 'content-type': 'application/xml' });
        response.end(body);
        return true;
      };
      const before = server.requests.length;
      await assert.rejects(
        backend.list(''),
        (error: unknown) => {
          assert.ok(error instanceof AzureObjectStoreError);
          assert.equal(error.code, 'MalformedListResponse');
          return true;
        },
      );
      assert.equal(server.requests.length - before, 1);
    }

    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(
        listXml(
          `<Blobs>${blob(`<Name>&#x41;&#66;&amp;c&lt;d&gt;&quot;e&apos;f&#x110000;&unknown;</Name>${properties('7')}`)}` +
            `${blob(`<Name>z</Name>${properties('4')}`)}</Blobs><NextMarker></NextMarker>`,
        ),
      );
      return true;
    };
    const decoded = await backend.list('');
    assert.deepEqual(decoded, [
      {
        key: `AB&c<d>"e'f&#x110000;&unknown;`,
        size: 7,
        lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
      },
      { key: 'z', size: 4, lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    ]);

    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(listXml('<Blobs /><NextMarker />'));
      return true;
    };
    assert.deepEqual(await backend.list(''), []);

    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(listXml('<Blobs></Blobs><NextMarker></NextMarker>'));
      return true;
    };
    assert.deepEqual(await backend.list(''), []);

    let loopRequests = 0;
    server.fault = (request, response, context) => {
      if (context.method !== 'GET') return false;
      loopRequests += 1;
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(listXml('<Blobs /><NextMarker>same</NextMarker>'));
      return true;
    };
    await assert.rejects(
      backend.list(''),
      (error: unknown) => {
        assert.ok(error instanceof AzureObjectStoreError);
        assert.equal(error.code, 'ListPaginationLoop');
        assert.equal(error.status, null);
        return true;
      },
    );
    assert.equal(loopRequests, 2);
    const loopRequestsLog = server.requests.slice(-2);
    assert.equal(loopRequestsLog[1]!.url.includes('marker=same'), true);
  } finally {
    server.fault = null;
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('azure backend enforces the request concurrency budget', async () => {
  const server = new FakeAzureServer({ ...CREDS, account: ACCOUNT, container: CONTAINER });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-azure-concurrency-'));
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
    const backend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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

test('azure backend treats delete of an absent blob as idempotent success', async () => {
  const server = new FakeAzureServer({ ...CREDS, account: ACCOUNT, container: CONTAINER });
  const endpoint = await server.start();
  try {
    const backend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
      endpoint,
      credentials: CREDS,
      retryBaseDelayMs: 0,
    });
    await backend.delete('missing/blob.txt');
    server.deleteMissingStatus = 202;
    await backend.delete('missing/blob.txt');
    assert.equal(server.requests.length, 2);
    assert.equal(server.authFailures, 0);

    server.fault = (request, response) => {
      if (request.method !== 'DELETE') return false;
      response.writeHead(403, { 'content-type': 'application/xml' });
      response.end('<Error><Code>AuthorizationFailure</Code><Message>forbidden</Message></Error>');
      return true;
    };
    await assert.rejects(
      backend.delete('forbidden/blob.txt'),
      (error: unknown) => {
        assert.ok(error instanceof AzureObjectStoreError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'AuthorizationFailure');
        return true;
      },
    );
  } finally {
    server.fault = null;
    await server.close();
  }
});

test('azure backend cancels uploads through AbortSignal without retrying', async () => {
  const server = new FakeAzureServer({ ...CREDS });
  const endpoint = await server.start();
  const base = mkdtempSync(join(tmpdir(), 'novadb-azure-abort-'));
  try {
    const source = join(base, 'source.txt');
    writeFileSync(source, 'cancel-payload');
    const backend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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
    const backoffBackend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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
    const credentialBackend = new AzureObjectStoreBackend({
      account: server.account,
      container: server.container,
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
