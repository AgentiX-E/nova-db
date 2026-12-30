import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import { createStorageAbortError } from '../src/http/storage-abort.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from '../src/http/storage-registry.ts';
import {
  UPLOAD_PART_CHECKSUM_HEADER,
  type StorageUploadsOptions,
} from '../src/http/storage-uploads.ts';

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

function digest(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  return asRecord(result.json?.['results'] ?? null);
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.equal(result.json?.['code'], code);
  assert.equal(result.json?.['engineWriteDelta'], 0);
}

async function jsonCall(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

async function rawCall(
  base: string,
  method: string,
  path: string,
  body: Buffer,
  headers: Record<string, string>,
): Promise<HttpResult> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/octet-stream', ...headers },
    body: new Uint8Array(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

class FaultyBackend implements IStorageBackend {
  readonly name = 'faulty-uploads';
  readonly inner: InMemoryStorageBackend;
  failUploadKey: string | null = null;
  failDeleteKey: string | null = null;

  constructor(inner: InMemoryStorageBackend) {
    this.inner = inner;
  }

  async upload(sourcePath: string, destKey: string): Promise<void> {
    if (this.failUploadKey !== null && destKey === this.failUploadKey) {
      throw new Error('simulated upload failure');
    }
    await this.inner.upload(sourcePath, destKey);
  }

  download(sourceKey: string, destPath: string): Promise<void> {
    return this.inner.download(sourceKey, destPath);
  }

  list(prefix: string): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    return this.inner.list(prefix);
  }

  async delete(key: string): Promise<void> {
    if (this.failDeleteKey !== null && key === this.failDeleteKey) {
      throw new Error('simulated delete failure');
    }
    await this.inner.delete(key);
  }

  health(): Promise<{ ok: boolean; message?: string }> {
    return this.inner.health();
  }

  getUsageBytes(): Promise<number> {
    return this.inner.getUsageBytes();
  }
}



class HangingSignalBackend implements IStorageBackend {
  readonly name = 'hanging-signal';
  readonly inner: InMemoryStorageBackend;
  started: (() => void) | null = null;
  lastSignal: AbortSignal | null = null;

  constructor(inner: InMemoryStorageBackend) {
    this.inner = inner;
  }

  upload(sourcePath: string, destKey: string, signal?: AbortSignal): Promise<void> {
    this.lastSignal = signal ?? null;
    this.started?.();
    return new Promise<void>((_resolve, reject) => {
      if (signal === undefined) {
        reject(new Error('missing cancellation signal'));
        return;
      }
      if (signal.aborted) {
        reject(createStorageAbortError('hanging upload'));
        return;
      }
      signal.addEventListener('abort', () => reject(createStorageAbortError('hanging upload')), {
        once: true,
      });
    });
  }

  download(sourceKey: string, destPath: string): Promise<void> {
    return this.inner.download(sourceKey, destPath);
  }

  list(prefix: string): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    return this.inner.list(prefix);
  }

  delete(key: string): Promise<void> {
    return this.inner.delete(key);
  }

  health(): Promise<{ ok: boolean; message?: string }> {
    return this.inner.health();
  }

  getUsageBytes(): Promise<number> {
    return this.inner.getUsageBytes();
  }
}

function registration(backend: IStorageBackend, name = 'uploads-mem'): ObjectStoreBackendRegistration {
  return {
    name,
    package: '@agentix-e/novadb-node',
    schemes: ['memory'],
    priority: 0,
    configEpoch: 0,
    globalEpoch: 0,
    backend,
  };
}

interface TestServer {
  base: string;
  root: string;
  server: ReturnType<typeof createNovaServer>;
  close(removeRoot?: boolean): Promise<void>;
}

async function startServer(
  root: string,
  registry: ObjectStoreRegistry,
  storageUploads?: Record<string, unknown>,
): Promise<TestServer> {
  const config = parseUserConfig({
    dataDir: root,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    objectStoreRegistry: registry,
    ...(storageUploads === undefined ? {} : { storageUploads }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    root,
    server,
    async close(removeRoot = true): Promise<void> {
      await server.close();
      if (removeRoot) rmSync(root, { recursive: true, force: true });
    },
  };
}

async function backendText(backend: IStorageBackend, key: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-upload-http-read-'));
  try {
    const path = join(dir, 'out.bin');
    await backend.download(key, path);
    return readFileSync(path, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('multipart upload lifecycle resumes across restarts and honours ETag preconditions', async () => {
  const inner = new InMemoryStorageBackend();
  const registry = (): ObjectStoreRegistry => new ObjectStoreRegistry([registration(inner)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-uploads-http-'));
  try {
    let server = await startServer(root, registry(), { sessionTtlMs: 60_000 });
    try {
      const created = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/doc.bin',
        partCount: 2,
        ifNoneMatch: true,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const view = resultsOf(created);
      assert.equal(view['uploadId'], 'u1');
      assert.equal(view['key'], 'archives/doc.bin');
      assert.equal(view['backendId'], 'uploads-mem');
      assert.deepEqual(view['missingParts'], [1, 2]);
      assert.equal(view['receivedParts'], 0);
      assert.equal(view['ifNoneMatch'], true);
      assert.equal(view['ready'], false);

      const part1 = Buffer.from('first-part-');
      const part2 = Buffer.from('second-part');
      const second = await rawCall(
        server.base,
        'PUT',
        '/admin/storage/uploads/u1/parts/2',
        part2,
        { [UPLOAD_PART_CHECKSUM_HEADER]: digest(part2) },
      );
      assert.equal(second.status, 200, JSON.stringify(second.json));
      const secondView = resultsOf(second);
      assert.equal(secondView['stored'], true);
      assert.deepEqual(secondView['missingParts'], [1]);
      assert.equal(secondView['receivedParts'], 1);
      assert.equal(secondView['receivedBytes'], part2.length);
      const parts = secondView['parts'] as Array<Record<string, unknown>>;
      assert.equal(parts[0]!['partNumber'], 2);
      assert.equal(parts[0]!['etag'], `"${digest(part2)}"`);

      const status = await jsonCall(server.base, 'GET', '/admin/storage/uploads/u1');
      assert.equal(status.status, 200);
      assert.deepEqual(resultsOf(status)['missingParts'], [1]);
      const listed = await jsonCall(server.base, 'GET', '/admin/storage/uploads');
      assert.equal(listed.status, 200);
      assert.equal((resultsOf(listed)['uploads'] as unknown[]).length, 1);
      await server.close(false);

      server = await startServer(root, registry(), { sessionTtlMs: 60_000 });
      const resumed = await jsonCall(server.base, 'GET', '/admin/storage/uploads/u1');
      assert.equal(resumed.status, 200);
      assert.equal(resultsOf(resumed)['receivedParts'], 1);
      assert.deepEqual(resultsOf(resumed)['missingParts'], [1]);

      const first = await rawCall(
        server.base,
        'PUT',
        '/admin/storage/uploads/u1/parts/1',
        part1,
        { [UPLOAD_PART_CHECKSUM_HEADER]: digest(part1) },
      );
      assert.equal(first.status, 200, JSON.stringify(first.json));
      const firstView = resultsOf(first);
      assert.equal(firstView['ready'], true);
      assert.deepEqual(firstView['missingParts'], []);
      assert.equal(firstView['receivedParts'], 2);
      const duplicate = await rawCall(
        server.base,
        'PUT',
        '/admin/storage/uploads/u1/parts/1',
        part1,
        { [UPLOAD_PART_CHECKSUM_HEADER]: digest(part1) },
      );
      assert.equal(duplicate.status, 200);
      assert.equal(resultsOf(duplicate)['stored'], false);

      const incompleteBody = await jsonCall(server.base, 'POST', '/admin/storage/uploads/u1/complete', {
        unexpected: true,
      });
      assertProblem(incompleteBody, 400, 'E_VALIDATION_FAILED');
      const completed = await jsonCall(server.base, 'POST', '/admin/storage/uploads/u1/complete');
      assert.equal(completed.status, 200, JSON.stringify(completed.json));
      const done = resultsOf(completed);
      const full = Buffer.concat([part1, part2]);
      assert.equal(done['uploadId'], 'u1');
      assert.equal(done['key'], 'archives/doc.bin');
      assert.equal(done['etag'], `"${digest(full)}"`);
      assert.equal(done['sha256'], digest(full));
      assert.equal(done['bytes'], full.length);
      assert.equal(done['parts'], 2);
      assert.equal(done['stagedDeleted'], true);
      assert.equal(await backendText(inner, 'archives/doc.bin'), 'first-part-second-part');
      assert.deepEqual(await inner.list('multipart-uploads/u1'), []);
      const gone = await jsonCall(server.base, 'GET', '/admin/storage/uploads/u1');
      assertProblem(gone, 404, 'E_NOT_FOUND');

      const oldEtag = `"${digest(full)}"`;
      const conditional = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/doc.bin',
        partCount: 1,
        ifMatch: oldEtag,
      });
      assert.equal(conditional.status, 200);
      const conditionalId = resultsOf(conditional)['uploadId'] as string;
      const v2 = Buffer.from('version-2');
      const v2Part = await rawCall(
        server.base,
        'PUT',
        `/admin/storage/uploads/${conditionalId}/parts/1`,
        v2,
        { [UPLOAD_PART_CHECKSUM_HEADER]: digest(v2) },
      );
      assert.equal(v2Part.status, 200);
      const replaced = await jsonCall(
        server.base,
        'POST',
        `/admin/storage/uploads/${conditionalId}/complete`,
      );
      assert.equal(replaced.status, 200, JSON.stringify(replaced.json));
      const newEtag = `"${digest(v2)}"`;
      assert.equal(resultsOf(replaced)['etag'], newEtag);
      assert.equal(await backendText(inner, 'archives/doc.bin'), 'version-2');

      const stale = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/doc.bin',
        partCount: 1,
        ifMatch: oldEtag,
      });
      const staleId = resultsOf(stale)['uploadId'] as string;
      await rawCall(server.base, 'PUT', `/admin/storage/uploads/${staleId}/parts/1`, v2, {
        [UPLOAD_PART_CHECKSUM_HEADER]: digest(v2),
      });
      const staleComplete = await jsonCall(
        server.base,
        'POST',
        `/admin/storage/uploads/${staleId}/complete`,
      );
      assertProblem(staleComplete, 412, 'E_PRECONDITION_FAILED');
      assert.equal(staleComplete.json?.['context'] !== undefined, true);
      assert.equal(await backendText(inner, 'archives/doc.bin'), 'version-2');
      const staleStatus = await jsonCall(server.base, 'GET', `/admin/storage/uploads/${staleId}`);
      assert.equal(staleStatus.status, 200);
      assert.equal(resultsOf(staleStatus)['receivedParts'], 1);

      const createOnly = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/doc.bin',
        partCount: 1,
        ifNoneMatch: true,
      });
      const createOnlyId = resultsOf(createOnly)['uploadId'] as string;
      await rawCall(server.base, 'PUT', `/admin/storage/uploads/${createOnlyId}/parts/1`, v2, {
        [UPLOAD_PART_CHECKSUM_HEADER]: digest(v2),
      });
      const createOnlyComplete = await jsonCall(
        server.base,
        'POST',
        `/admin/storage/uploads/${createOnlyId}/complete`,
      );
      assertProblem(createOnlyComplete, 412, 'E_PRECONDITION_FAILED');

      const absentMatch = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/absent.bin',
        partCount: 1,
        ifMatch: oldEtag,
      });
      const absentId = resultsOf(absentMatch)['uploadId'] as string;
      await rawCall(server.base, 'PUT', `/admin/storage/uploads/${absentId}/parts/1`, v2, {
        [UPLOAD_PART_CHECKSUM_HEADER]: digest(v2),
      });
      const absentComplete = await jsonCall(
        server.base,
        'POST',
        `/admin/storage/uploads/${absentId}/complete`,
      );
      assertProblem(absentComplete, 412, 'E_PRECONDITION_FAILED');
      const absentContext = asRecord(absentComplete.json?.['context']);
      assert.equal(absentContext['currentEtag'], null);

      const raceA = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/race.bin',
        partCount: 1,
        ifNoneMatch: true,
      });
      const raceB = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/race.bin',
        partCount: 1,
        ifNoneMatch: true,
      });
      const raceIdA = resultsOf(raceA)['uploadId'] as string;
      const raceIdB = resultsOf(raceB)['uploadId'] as string;
      await rawCall(server.base, 'PUT', `/admin/storage/uploads/${raceIdA}/parts/1`, Buffer.from('race-a'), {
        [UPLOAD_PART_CHECKSUM_HEADER]: digest('race-a'),
      });
      await rawCall(server.base, 'PUT', `/admin/storage/uploads/${raceIdB}/parts/1`, Buffer.from('race-b'), {
        [UPLOAD_PART_CHECKSUM_HEADER]: digest('race-b'),
      });
      const [raceResultA, raceResultB] = await Promise.all([
        jsonCall(server.base, 'POST', `/admin/storage/uploads/${raceIdA}/complete`),
        jsonCall(server.base, 'POST', `/admin/storage/uploads/${raceIdB}/complete`),
      ]);
      const statuses = [raceResultA.status, raceResultB.status].sort((left, right) => left - right);
      assert.deepEqual(statuses, [200, 412]);
      const raceText = await backendText(inner, 'archives/race.bin');
      assert.ok(raceText === 'race-a' || raceText === 'race-b');
    } finally {
      await server.close(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('multipart upload routes validate requests, isolate tenants and survive backend faults', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new FaultyBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-uploads-http-errors-'));
  try {
    const config = parseUserConfig({
      dataDir: root,
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    assert.throws(
      () => createNovaServer(config, { storageUploads: { sessionTtlMs: 1 } }),
      (error: unknown) => error instanceof ConfigError && error.path === 'storageUploads.sessionTtlMs',
    );
    assert.throws(
      () => createNovaServer(config, {
        storageUploads: { extra: true } as unknown as StorageUploadsOptions,
      }),
      (error: unknown) => error instanceof ConfigError && error.path === 'storageUploads',
    );
    const server = await startServer(root, registry);
    try {
      assertProblem(
        await jsonCall(server.base, 'POST', '/admin/storage/uploads', []),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
          backendId: 'uploads-mem',
          key: 'archives/object.bin',
          extra: true,
        }),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
          backendId: 'ghost',
          key: 'archives/object.bin',
        }),
        503,
        'E_UPLOAD_BACKEND_UNAVAILABLE',
      );
      assertProblem(
        await jsonCall(server.base, 'GET', '/admin/storage/uploads?limit=1'),
        400,
        'E_VALIDATION_FAILED',
      );

      const created = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/object.bin',
        partCount: 2,
      });
      assert.equal(created.status, 200);
      const uploadId = resultsOf(created)['uploadId'] as string;
      const body = Buffer.from('payload');

      assertProblem(
        await jsonCall(server.base, 'PUT', `/admin/storage/uploads/${uploadId}/parts/1`, {
          data: 'json',
        }),
        415,
        'E_UPLOAD_UNSUPPORTED_MEDIA',
      );
      assertProblem(
        await rawCall(server.base, 'PUT', `/admin/storage/uploads/${uploadId}/parts/1`, body, {}),
        400,
        'E_VALIDATION_FAILED',
      );
      const badChecksum = await rawCall(
        server.base,
        'PUT',
        `/admin/storage/uploads/${uploadId}/parts/1`,
        body,
        { [UPLOAD_PART_CHECKSUM_HEADER]: digest('other') },
      );
      assertProblem(badChecksum, 409, 'E_UPLOAD_CHECKSUM_MISMATCH');
      assertProblem(
        await rawCall(
          server.base,
          'PUT',
          `/admin/storage/uploads/${uploadId}/parts/bad`,
          body,
          { [UPLOAD_PART_CHECKSUM_HEADER]: digest(body) },
        ),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await rawCall(
          server.base,
          'PUT',
          `/admin/storage/uploads/${uploadId}/parts/3`,
          body,
          { [UPLOAD_PART_CHECKSUM_HEADER]: digest(body) },
        ),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await rawCall(
          server.base,
          'PUT',
          `/admin/storage/uploads/u404/parts/1`,
          body,
          { [UPLOAD_PART_CHECKSUM_HEADER]: digest(body) },
        ),
        404,
        'E_NOT_FOUND',
      );
      const emptyBody = await fetch(`${server.base}/admin/storage/uploads/${uploadId}/parts/1`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          [UPLOAD_PART_CHECKSUM_HEADER]: digest(''),
        },
      });
      const emptyJson = (await emptyBody.json()) as Record<string, unknown>;
      assert.equal(emptyBody.status, 400);
      assert.equal(emptyJson['code'], 'E_VALIDATION_FAILED');

      backend.failUploadKey = `multipart-uploads/${uploadId}/part-00001`;
      assertProblem(
        await rawCall(
          server.base,
          'PUT',
          `/admin/storage/uploads/${uploadId}/parts/1`,
          body,
          { [UPLOAD_PART_CHECKSUM_HEADER]: digest(body) },
        ),
        502,
        'E_UPLOAD_WRITE_FAILED',
      );
      backend.failUploadKey = null;

      assertProblem(
        await jsonCall(server.base, 'POST', `/admin/storage/uploads/${uploadId}/complete`),
        409,
        'E_UPLOAD_INCOMPLETE',
      );
      const uploaded = await rawCall(
        server.base,
        'PUT',
        `/admin/storage/uploads/${uploadId}/parts/1`,
        body,
        { [UPLOAD_PART_CHECKSUM_HEADER]: digest(body) },
      );
      assert.equal(uploaded.status, 200);

      const betaGet = await jsonCall(server.base, 'GET', `/admin/storage/uploads/${uploadId}`, undefined, {
        'x-nova-tenant': 'beta',
      });
      assertProblem(betaGet, 404, 'E_NOT_FOUND');
      const betaPart = await rawCall(
        server.base,
        'PUT',
        `/admin/storage/uploads/${uploadId}/parts/2`,
        body,
        {
          [UPLOAD_PART_CHECKSUM_HEADER]: digest(body),
          'x-nova-tenant': 'beta',
        },
      );
      assertProblem(betaPart, 404, 'E_NOT_FOUND');
      const betaList = await jsonCall(server.base, 'GET', '/admin/storage/uploads', undefined, {
        'x-nova-tenant': 'beta',
      });
      assert.deepEqual(resultsOf(betaList)['uploads'], []);
      const betaAbort = await jsonCall(
        server.base,
        'DELETE',
        `/admin/storage/uploads/${uploadId}`,
        undefined,
        { 'x-nova-tenant': 'beta' },
      );
      assertProblem(betaAbort, 404, 'E_NOT_FOUND');

      assertProblem(
        await jsonCall(server.base, 'POST', '/admin/storage/uploads/recycle?x=1'),
        400,
        'E_VALIDATION_FAILED',
      );
      assertProblem(
        await jsonCall(server.base, 'POST', '/admin/storage/uploads/recycle', { extra: true }),
        400,
        'E_VALIDATION_FAILED',
      );
      backend.failDeleteKey = `multipart-uploads/${uploadId}/part-00001`;
      assertProblem(
        await jsonCall(server.base, 'DELETE', `/admin/storage/uploads/${uploadId}`),
        502,
        'E_UPLOAD_CLEANUP_FAILED',
      );
      backend.failDeleteKey = null;
      const aborted = await jsonCall(server.base, 'DELETE', `/admin/storage/uploads/${uploadId}`);
      assert.equal(aborted.status, 200, JSON.stringify(aborted.json));
      assert.equal(resultsOf(aborted)['aborted'], true);
      assert.equal(resultsOf(aborted)['removedParts'], 1);
      assertProblem(
        await jsonCall(server.base, 'DELETE', `/admin/storage/uploads/${uploadId}`),
        404,
        'E_NOT_FOUND',
      );

      const tolerant = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key: 'archives/tolerant.bin',
      });
      const tolerantId = resultsOf(tolerant)['uploadId'] as string;
      await rawCall(server.base, 'PUT', `/admin/storage/uploads/${tolerantId}/parts/1`, body, {
        [UPLOAD_PART_CHECKSUM_HEADER]: digest(body),
      });
      backend.failDeleteKey = `multipart-uploads/${tolerantId}/part-00001`;
      const tolerated = await jsonCall(
        server.base,
        'POST',
        `/admin/storage/uploads/${tolerantId}/complete`,
      );
      assert.equal(tolerated.status, 200, JSON.stringify(tolerated.json));
      assert.equal(resultsOf(tolerated)['stagedDeleted'], false);
      backend.failDeleteKey = null;
    } finally {
      await server.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('expired upload sessions answer 410 and recycle cleans staging with failure reporting', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new FaultyBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend)]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-uploads-http-expiry-'));
  const server = await startServer(root, registry, { sessionTtlMs: 1000 });
  try {
    const body = Buffer.from('stale-data');
    const create = async (key: string): Promise<string> => {
      const result = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-mem',
        key,
      });
      assert.equal(result.status, 200, JSON.stringify(result.json));
      return resultsOf(result)['uploadId'] as string;
    };
    const id1 = await create('archives/expire-1.bin');
    await rawCall(server.base, 'PUT', `/admin/storage/uploads/${id1}/parts/1`, body, {
      [UPLOAD_PART_CHECKSUM_HEADER]: digest(body),
    });
    const id2 = await create('archives/expire-2.bin');
    const id3 = await create('archives/expire-3.bin');
    await rawCall(server.base, 'PUT', `/admin/storage/uploads/${id3}/parts/1`, body, {
      [UPLOAD_PART_CHECKSUM_HEADER]: digest(body),
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));

    assertProblem(
      await jsonCall(server.base, 'GET', `/admin/storage/uploads/${id1}`),
      410,
      'E_UPLOAD_EXPIRED',
    );
    assertProblem(
      await rawCall(server.base, 'PUT', `/admin/storage/uploads/${id1}/parts/2`, body, {
        [UPLOAD_PART_CHECKSUM_HEADER]: digest(body),
      }),
      410,
      'E_UPLOAD_EXPIRED',
    );
    assertProblem(
      await jsonCall(server.base, 'POST', `/admin/storage/uploads/${id1}/complete`),
      410,
      'E_UPLOAD_EXPIRED',
    );
    const aborted = await jsonCall(server.base, 'DELETE', `/admin/storage/uploads/${id1}`);
    assert.equal(aborted.status, 200, JSON.stringify(aborted.json));
    assert.equal(resultsOf(aborted)['aborted'], true);
    assert.deepEqual(await inner.list(`multipart-uploads/${id1}`), []);

    backend.failDeleteKey = `multipart-uploads/${id3}/part-00001`;
    const partial = await jsonCall(server.base, 'POST', '/admin/storage/uploads/recycle');
    assert.equal(partial.status, 200, JSON.stringify(partial.json));
    const partialResults = resultsOf(partial);
    assert.deepEqual(partialResults['recycled'], [id2]);
    const failures = partialResults['failed'] as Array<Record<string, unknown>>;
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!['uploadId'], id3);
    assert.equal(failures[0]!['code'], 'E_UPLOAD_CLEANUP_FAILED');
    assert.equal(
      (await jsonCall(server.base, 'GET', `/admin/storage/uploads/${id3}`)).status,
      410,
    );
    backend.failDeleteKey = null;
    const retried = await jsonCall(server.base, 'POST', '/admin/storage/uploads/recycle');
    assert.equal(retried.status, 200);
    assert.deepEqual(resultsOf(retried)['recycled'], [id3]);
    assert.deepEqual(resultsOf(retried)['failed'], []);
    assert.deepEqual(await inner.list(`multipart-uploads/${id3}`), []);
    const list = await jsonCall(server.base, 'GET', '/admin/storage/uploads');
    assert.deepEqual(resultsOf(list)['uploads'], []);

    const ghost = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
      backendId: 'uploads-mem',
      key: 'archives/ghost.bin',
    });
    const ghostId = resultsOf(ghost)['uploadId'] as string;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const recycleAfter = await jsonCall(server.base, 'POST', '/admin/storage/uploads/recycle');
    assert.deepEqual(resultsOf(recycleAfter)['recycled'], [ghostId]);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('multipart upload parts cancel in-flight backend writes when the client disconnects', async () => {
  const inner = new InMemoryStorageBackend();
  const backend = new HangingSignalBackend(inner);
  const registry = new ObjectStoreRegistry([registration(backend, 'uploads-signal')]);
  const root = mkdtempSync(join(tmpdir(), 'novadb-uploads-disconnect-'));
  try {
    const server = await startServer(root, registry, { sessionTtlMs: 60_000 });
    try {
      const created = await jsonCall(server.base, 'POST', '/admin/storage/uploads', {
        backendId: 'uploads-signal',
        key: 'archives/disconnect.bin',
        partCount: 1,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const uploadId = String(resultsOf(created)['uploadId']);
      const body = Buffer.from('disconnect-part');
      let notifyStarted!: () => void;
      const uploadStarted = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      backend.started = notifyStarted;
      const url = new URL(`${server.base}/admin/storage/uploads/${uploadId}/parts/1`);
      const request = http.request({
        hostname: url.hostname,
        port: Number(url.port),
        method: 'PUT',
        path: `${url.pathname}${url.search}`,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(body.length),
          [UPLOAD_PART_CHECKSUM_HEADER]: digest(body),
        },
      });
      request.on('error', () => {});
      request.end(body);
      await uploadStarted;
      const aborted = new Promise<void>((resolve) => {
        const signal = backend.lastSignal;
        if (signal?.aborted === true) resolve();
        else signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      request.destroy();
      await aborted;
      assert.equal(backend.lastSignal?.aborted, true);
      const session = await jsonCall(server.base, 'GET', `/admin/storage/uploads/${uploadId}`);
      assert.equal(session.status, 200);
      assert.equal(resultsOf(session)['receivedParts'], 0);
      assert.deepEqual(resultsOf(session)['missingParts'], [1]);
      assert.deepEqual(await inner.list('multipart-uploads/'), []);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
