import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  DEFAULT_STORAGE_WRITE_LEDGER_CAPACITY,
  DEFAULT_STORAGE_WRITE_LEDGER_LIST_LIMIT,
  MAX_STORAGE_WRITE_COMMIT_OPS,
  MAX_STORAGE_WRITE_LEDGER_CAPACITY,
  MAX_STORAGE_WRITE_KEY_LENGTH,
  MAX_STORAGE_WRITE_LEDGER_LIST_LIMIT,
  MIN_STORAGE_WRITE_LEDGER_CAPACITY,
  ObjectWriteLedger,
  STORAGE_WRITE_LEDGER_FILE,
  STORAGE_WRITE_LEDGER_SCHEMA,
  STORAGE_WRITE_TARGET_PATTERN,
  compareStorageWriteEntries,
  formatStorageWriteEtag,
  parseStorageWriteCommitBody,
  parseStorageWriteLedgerHeadQuery,
  parseStorageWriteLedgerListQuery,
  parseStorageWriteLedgerOptions,
  type StorageWriteCommitOperation,
  type StorageWriteLedgerEntry,
  type StorageWriteLedgerOptions,
} from '../src/http/storage-write-ledger.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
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

function assertProblem(result: HttpResult, status: number, code: string, needle?: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  if (needle !== undefined) {
    assert.ok(JSON.stringify(result.json).includes(needle), JSON.stringify(result.json));
  }
}

function expectConfigError(fn: () => unknown, path: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.path, path, error.message);
    return true;
  });
}

function assertValidation(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_VALIDATION_FAILED');
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function assertPrecondition(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_PRECONDITION_FAILED');
    assert.equal(error.status, 412);
    assert.equal(error.retryable, false);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function assertStateFailed(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_STORAGE_WRITE_LEDGER_STATE_FAILED');
    assert.equal(error.status, 500);
    assert.equal(error.retryable, true);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function operation(
  fields: Partial<StorageWriteCommitOperation> & {
    target: string;
    key: string;
    sha256: string;
  },
): StorageWriteCommitOperation {
  return Object.freeze({
    size: 10,
    ifMatch: null,
    ifNoneMatch: false,
    expectedGeneration: null,
    ...fields,
  });
}

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

async function startNode(
  dataDir: string,
  options: { readonly storageWriteLedger?: StorageWriteLedgerOptions } = {},
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    snapshotSchedules: { now: () => BASE_MS, autoTickMs: null },
    ...(options.storageWriteLedger === undefined
      ? {}
      : { storageWriteLedger: options.storageWriteLedger }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

test('write ledger formats etags, tracks generations and lists by identity', () => {
  assert.equal(STORAGE_WRITE_LEDGER_FILE, 'storage-write-ledger.json');
  assert.equal(STORAGE_WRITE_LEDGER_SCHEMA, 1);
  assert.equal(STORAGE_WRITE_TARGET_PATTERN.test('bucket-1.internal'), true);
  assert.equal(STORAGE_WRITE_TARGET_PATTERN.test('bad target'), false);
  assert.equal(formatStorageWriteEtag(SHA_A), `"${SHA_A}"`);
  assert.equal(MAX_STORAGE_WRITE_KEY_LENGTH, 1024);
  const ranked: StorageWriteLedgerEntry = {
    target: 'b1',
    key: 'k1',
    generation: 1,
    sha256: SHA_A,
    size: 1,
    etag: formatStorageWriteEtag(SHA_A),
    updatedAt: '2026-12-30T00:00:00.000Z',
  };
  const sameIdentity: StorageWriteLedgerEntry = { ...ranked };
  const otherKey: StorageWriteLedgerEntry = { ...ranked, key: 'k2' };
  const otherTarget: StorageWriteLedgerEntry = { ...ranked, target: 'b2' };
  assert.equal(compareStorageWriteEntries(ranked, sameIdentity), 0);
  assert.equal(compareStorageWriteEntries(ranked, otherKey), -1);
  assert.equal(compareStorageWriteEntries(otherKey, ranked), 1);
  assert.equal(compareStorageWriteEntries(otherTarget, ranked), 1);
  assert.equal(compareStorageWriteEntries(ranked, otherTarget), -1);

  const ledger = new ObjectWriteLedger({ now: () => BASE_MS });
  assert.equal(ledger.head('b1', 'data/one'), null);
  assert.deepEqual(ledger.list({ target: null, prefix: null, limit: 10 }), {
    entries: [],
    total: 0,
  });

  const first = ledger.commit(
    [operation({ target: 'b1', key: 'data/one', sha256: SHA_A, size: 12, ifNoneMatch: true })],
    BASE_MS,
  );
  assert.equal(first.entries, 1);
  assert.equal(first.committed.length, 1);
  assert.deepEqual(first.committed[0], {
    target: 'b1',
    key: 'data/one',
    generation: 1,
    sha256: SHA_A,
    size: 12,
    etag: `"${SHA_A}"`,
    updatedAt: '2026-12-30T00:00:00.000Z',
  });
  assert.deepEqual(ledger.head('b1', 'data/one'), first.committed[0]);

  const second = ledger.commit(
    [
      operation({
        target: 'b1',
        key: 'data/one',
        sha256: SHA_B,
        size: 20,
        ifMatch: formatStorageWriteEtag(SHA_A),
        expectedGeneration: 1,
      }),
    ],
    BASE_MS + 1000,
  );
  assert.equal(second.committed[0]!.generation, 2);
  assert.equal(second.committed[0]!.etag, `"${SHA_B}"`);
  assert.equal(second.committed[0]!.updatedAt, '2026-12-30T00:00:01.000Z');
  assert.equal(second.entries, 1);

  ledger.commit(
    [
      operation({ target: 'b1', key: 'data/two', sha256: SHA_C, size: 1 }),
      operation({ target: 'a0', key: 'other', sha256: SHA_D, size: 2 }),
    ],
    BASE_MS + 2000,
  );
  const all = ledger.list({ target: null, prefix: null, limit: 10 });
  assert.equal(all.total, 3);
  assert.deepEqual(
    all.entries.map((entry) => `${entry.target}/${entry.key}`),
    ['a0/other', 'b1/data/one', 'b1/data/two'],
  );
  const byTarget = ledger.list({ target: 'b1', prefix: 'data/', limit: 1 });
  assert.equal(byTarget.total, 2);
  assert.equal(byTarget.entries.length, 1);
  assert.equal(byTarget.entries[0]!.key, 'data/one');
  assert.equal(ledger.list({ target: 'b1', prefix: 'missing/', limit: 10 }).total, 0);
  assert.deepEqual(ledger.list({ target: 'nope', prefix: null, limit: 10 }), {
    entries: [],
    total: 0,
  });
});

test('write ledger trims the stalest entries first at capacity', () => {
  const ledger = new ObjectWriteLedger({
    capacity: MIN_STORAGE_WRITE_LEDGER_CAPACITY,
    now: () => BASE_MS,
  });
  for (let index = 0; index < MIN_STORAGE_WRITE_LEDGER_CAPACITY; index += 1) {
    const key = `k${String(index).padStart(2, '0')}`;
    ledger.commit([operation({ target: 'b1', key, sha256: SHA_A, size: index })], BASE_MS);
  }
  assert.equal(ledger.list({ target: null, prefix: null, limit: 100 }).total, 16);
  assert.equal(ledger.head('b1', 'k00')!.generation, 1);

  // All sixteen entries share the first commit instant, so the eviction breaks
  // the tie by identity: k00 and k01 carry the smallest target and key.
  const overflow = ledger.commit(
    [operation({ target: 'b1', key: 'k99', sha256: SHA_B, size: 99 })],
    BASE_MS + 5000,
  );
  assert.equal(overflow.entries, 16);
  assert.equal(ledger.head('b1', 'k00'), null);
  assert.equal(ledger.head('b1', 'k01')!.generation, 1);
  assert.equal(ledger.head('b1', 'k99')!.generation, 1);

  // A late write for an evicted key starts again at generation 1 and evicts
  // the next stalest entry instead of the fresh one.
  const revived = ledger.commit(
    [operation({ target: 'b1', key: 'k00', sha256: SHA_C, size: 7 })],
    BASE_MS + 6000,
  );
  assert.equal(revived.committed[0]!.generation, 1);
  assert.equal(ledger.head('b1', 'k01'), null);
  assert.equal(ledger.head('b1', 'k00')!.sha256, SHA_C);
  assert.equal(ledger.list({ target: null, prefix: null, limit: 100 }).total, 16);
});

test('write ledger enforces ifMatch, ifNoneMatch and expectedGeneration preconditions', () => {
  const ledger = new ObjectWriteLedger({ now: () => BASE_MS });

  // Creating with ifNoneMatch succeeds once and then conflicts.
  ledger.commit(
    [operation({ target: 'b1', key: 'obj', sha256: SHA_A, size: 1, ifNoneMatch: true })],
    BASE_MS,
  );
  assertPrecondition(
    () =>
      ledger.commit([
        operation({ target: 'b1', key: 'obj', sha256: SHA_B, size: 1, ifNoneMatch: true }),
      ]),
    /precondition failed for b1\/obj: object already exists/,
  );

  // If-Match compares the quoted ETag and conflicts on absent objects too.
  assertPrecondition(
    () =>
      ledger.commit([
        operation({
          target: 'b1',
          key: 'obj',
          sha256: SHA_B,
          size: 1,
          ifMatch: formatStorageWriteEtag(SHA_B),
        }),
      ]),
    /precondition failed for b1\/obj: etag does not match/,
  );
  assertPrecondition(
    () =>
      ledger.commit([
        operation({
          target: 'b1',
          key: 'ghost',
          sha256: SHA_B,
          size: 1,
          ifMatch: formatStorageWriteEtag(SHA_A),
        }),
      ]),
    /precondition failed for b1\/ghost: etag does not match/,
  );

  // Generation compare-and-swap treats an absent object as generation 0.
  assertPrecondition(
    () =>
      ledger.commit([
        operation({
          target: 'b1',
          key: 'obj',
          sha256: SHA_B,
          size: 1,
          expectedGeneration: 5,
        }),
      ]),
    /precondition failed for b1\/obj: generation 1 does not match 5/,
  );
  assertPrecondition(
    () =>
      ledger.commit([
        operation({
          target: 'b1',
          key: 'ghost',
          sha256: SHA_B,
          size: 1,
          expectedGeneration: 3,
        }),
      ]),
    /precondition failed for b1\/ghost: generation 0 does not match 3/,
  );
  const cas = ledger.commit(
    [
      operation({
        target: 'b1',
        key: 'obj',
        sha256: SHA_B,
        size: 2,
        expectedGeneration: 1,
      }),
      operation({
        target: 'b1',
        key: 'fresh',
        sha256: SHA_C,
        size: 3,
        expectedGeneration: 0,
      }),
    ],
    BASE_MS,
  );
  assert.equal(cas.committed[0]!.generation, 2);
  assert.equal(cas.committed[1]!.generation, 1);

  // A batch with one conflicting operation writes nothing at all.
  assertPrecondition(
    () =>
      ledger.commit([
        operation({ target: 'b1', key: 'staged', sha256: SHA_D, size: 1 }),
        operation({
          target: 'b1',
          key: 'obj',
          sha256: SHA_D,
          size: 1,
          expectedGeneration: 1,
        }),
      ]),
    /generation 2 does not match 1/,
  );
  assert.equal(ledger.head('b1', 'staged'), null);

  // Direct class callers may repeat a key inside one batch; preconditions
  // still compare against the pre-commit snapshot, while unconditional
  // operations apply in order on top of each other.
  assertPrecondition(
    () =>
      ledger.commit([
        operation({ target: 'b1', key: 'chain', sha256: SHA_A, size: 1 }),
        operation({
          target: 'b1',
          key: 'chain',
          sha256: SHA_B,
          size: 2,
          expectedGeneration: 1,
        }),
      ]),
    /precondition failed for b1\/chain: generation 0 does not match 1/,
  );
  assert.equal(ledger.head('b1', 'chain'), null);
  const repeated = ledger.commit([
    operation({ target: 'b1', key: 'chain', sha256: SHA_A, size: 1 }),
    operation({ target: 'b1', key: 'chain', sha256: SHA_B, size: 2 }),
  ]);
  assert.deepEqual(
    repeated.committed.map((entry) => entry.generation),
    [1, 2],
  );
  assert.equal(ledger.head('b1', 'chain')!.sha256, SHA_B);

  // The injected clock drives commit instants and rejects non-finite or
  // negative readings before anything changes.
  assertValidation(
    () => ledger.commit([operation({ target: 'b1', key: 'clock', sha256: SHA_A, size: 1 })], Number.NaN),
    /clock must be a finite non-negative millisecond value/,
  );
  assertValidation(
    () => ledger.commit([operation({ target: 'b1', key: 'clock', sha256: SHA_A, size: 1 })], -1),
    /clock must be a finite non-negative millisecond value/,
  );
  assert.equal(ledger.head('b1', 'clock'), null);

  const rejectedClock = new ObjectWriteLedger({
    now: () => {
      throw new NovaError('E_VALIDATION_FAILED', 'clock offline');
    },
  });
  assertValidation(
    () => rejectedClock.commit([operation({ target: 'b1', key: 'k', sha256: SHA_A, size: 1 })]),
    /clock offline/,
  );
});

test('write ledger persists entries, reloads after restart and ignores damaged documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-write-ledger-'));
  try {
    const file = join(dir, STORAGE_WRITE_LEDGER_FILE);
    const writer = new ObjectWriteLedger({ file, now: () => BASE_MS });
    const committed = writer.commit(
      [
        operation({ target: 'b1', key: 'data/one', sha256: SHA_A, size: 5, ifNoneMatch: true }),
        operation({ target: 'b2', key: 'data/two', sha256: SHA_B, size: 6 }),
      ],
      BASE_MS,
    );
    assert.equal(committed.entries, 2);
    const document = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(document['schema'], STORAGE_WRITE_LEDGER_SCHEMA);
    assert.equal(Array.isArray(document['entries']) && document['entries'].length, 2);

    // A fresh instance (process restart) reloads the committed state.
    const reader = new ObjectWriteLedger({ file, now: () => BASE_MS + 10_000 });
    assert.deepEqual(reader.head('b1', 'data/one'), committed.committed[0]);
    const continued = reader.commit(
      [
        operation({
          target: 'b1',
          key: 'data/one',
          sha256: SHA_C,
          size: 8,
          expectedGeneration: 1,
        }),
      ],
      BASE_MS + 10_000,
    );
    assert.equal(continued.committed[0]!.generation, 2);
    assert.equal(continued.entries, 2);
    assert.equal(writer.head('b1', 'data/one')!.generation, 2);

    const baseEntry = {
      target: 'b1',
      key: 'data/one',
      generation: 1,
      sha256: SHA_A,
      size: 5,
      updatedAt: '2026-12-30T00:00:00.000Z',
    };
    const damaged: unknown[] = [
      'not json',
      '[]',
      { schema: 2, entries: [] },
      { schema: 1, entries: {} },
      { schema: 1, entries: ['entry'] },
      { schema: 1, entries: [{ ...baseEntry, target: 'bad target' }] },
      { schema: 1, entries: [{ ...baseEntry, key: '' }] },
      { schema: 1, entries: [{ ...baseEntry, key: 'bad\u0001key' }] },
      { schema: 1, entries: [{ ...baseEntry, key: 'x'.repeat(MAX_STORAGE_WRITE_KEY_LENGTH + 1) }] },
      { schema: 1, entries: [{ ...baseEntry, generation: 0 }] },
      { schema: 1, entries: [{ ...baseEntry, generation: 1.5 }] },
      { schema: 1, entries: [{ ...baseEntry, sha256: 'not-a-digest' }] },
      { schema: 1, entries: [{ ...baseEntry, size: -1 }] },
      { schema: 1, entries: [{ ...baseEntry, size: 1.5 }] },
      { schema: 1, entries: [{ ...baseEntry, updatedAt: 'yesterday' }] },
      { schema: 1, entries: [baseEntry, { ...baseEntry }] },
    ];
    for (const candidate of damaged) {
      writeFileSync(file, typeof candidate === 'string' ? candidate : JSON.stringify(candidate));
      const reloaded = new ObjectWriteLedger({ file });
      assert.equal(reloaded.head('b1', 'data/one'), null, JSON.stringify(candidate));
      assert.equal(reloaded.list({ target: null, prefix: null, limit: 10 }).total, 0);
    }

    // An unreadable document path (a directory) loads as an empty ledger.
    const directoryPath = join(dir, 'not-a-file');
    mkdirSync(directoryPath);
    assert.equal(new ObjectWriteLedger({ file: directoryPath }).head('b1', 'data/one'), null);

    // A state file that cannot be replaced answers the retryable store error
    // and cleans up its temporary sibling without changing the document.
    const blocked = new ObjectWriteLedger({ file: directoryPath, now: () => BASE_MS });
    assertStateFailed(
      () =>
        blocked.commit(
          [operation({ target: 'b1', key: 'data/one', sha256: SHA_A, size: 1 })],
          BASE_MS,
        ),
    );
    assert.equal(
      readdirSync(dir).filter((name) => name.endsWith('.tmp')).length,
      0,
    );

    // Rewrite a valid document after the damaged cases, then prove a fresh
    // foreign lock fails with the ledger store error instead of writing
    // around another process holder.
    const restored = new ObjectWriteLedger({ file, now: () => BASE_MS });
    restored.commit(
      [operation({ target: 'b1', key: 'data/one', sha256: SHA_A, size: 5 })],
      BASE_MS,
    );
    writeFileSync(`${file}.lock`, '1\n');
    const locked = new ObjectWriteLedger({
      file,
      now: () => BASE_MS,
      lockTimeoutMs: 1,
      lockStaleMs: 60_000,
    });
    assertStateFailed(
      () =>
        locked.commit(
          [operation({ target: 'b1', key: 'locked', sha256: SHA_A, size: 1 })],
          BASE_MS,
        ),
      /was not released in time/,
    );
    rmSync(`${file}.lock`, { force: true });
    assert.equal(locked.head('b1', 'data/one')!.generation, 1);
    assert.equal(locked.head('b1', 'locked'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('write ledger option and request parsers enforce closed contracts', () => {
  assert.equal(parseStorageWriteLedgerOptions(undefined), null);
  assert.equal(parseStorageWriteLedgerOptions(null), null);
  expectConfigError(() => parseStorageWriteLedgerOptions('x'), 'storageWriteLedger');
  expectConfigError(() => parseStorageWriteLedgerOptions({ nope: 1 }), 'storageWriteLedger.nope');
  expectConfigError(
    () => parseStorageWriteLedgerOptions({ stateFile: '' }),
    'storageWriteLedger.stateFile',
  );
  expectConfigError(
    () => parseStorageWriteLedgerOptions({ stateFile: 7 }),
    'storageWriteLedger.stateFile',
  );
  expectConfigError(
    () => parseStorageWriteLedgerOptions({ capacity: MIN_STORAGE_WRITE_LEDGER_CAPACITY - 1 }),
    'storageWriteLedger.capacity',
  );
  expectConfigError(
    () => parseStorageWriteLedgerOptions({ capacity: MAX_STORAGE_WRITE_LEDGER_CAPACITY + 1 }),
    'storageWriteLedger.capacity',
  );
  expectConfigError(
    () => parseStorageWriteLedgerOptions({ capacity: 16.5 }),
    'storageWriteLedger.capacity',
  );
  expectConfigError(
    () => parseStorageWriteLedgerOptions({ capacity: '16' }),
    'storageWriteLedger.capacity',
  );
  expectConfigError(() => parseStorageWriteLedgerOptions({ now: 'x' }), 'storageWriteLedger.now');
  expectConfigError(
    () => parseStorageWriteLedgerOptions({ lockTimeoutMs: 0 }),
    'storageWriteLedger.lockTimeoutMs',
  );
  expectConfigError(
    () => parseStorageWriteLedgerOptions({ lockStaleMs: 600_001 }),
    'storageWriteLedger.lockStaleMs',
  );
  const defaults = parseStorageWriteLedgerOptions({});
  assert.deepEqual(defaults, {
    stateFile: null,
    capacity: DEFAULT_STORAGE_WRITE_LEDGER_CAPACITY,
    now: null,
    lockTimeoutMs: 2000,
    lockStaleMs: 10_000,
  });
  assert.equal(Object.isFrozen(defaults), true);
  const reader = (): number => BASE_MS;
  const resolved = parseStorageWriteLedgerOptions({
    stateFile: '/tmp/ledger.json',
    capacity: MIN_STORAGE_WRITE_LEDGER_CAPACITY,
    now: reader,
    lockTimeoutMs: 25,
    lockStaleMs: 500,
  });
  assert.equal(resolved!.stateFile, '/tmp/ledger.json');
  assert.equal(resolved!.capacity, MIN_STORAGE_WRITE_LEDGER_CAPACITY);
  assert.equal(resolved!.now, reader);
  assert.equal(resolved!.lockTimeoutMs, 25);
  assert.equal(resolved!.lockStaleMs, 500);

  assert.deepEqual(parseStorageWriteLedgerListQuery(new URL('http://x.test/ledger')), {
    target: null,
    prefix: null,
    limit: DEFAULT_STORAGE_WRITE_LEDGER_LIST_LIMIT,
  });
  assert.deepEqual(
    parseStorageWriteLedgerListQuery(
      new URL('http://x.test/ledger?target=b1&prefix=data%2F&limit=5'),
    ),
    { target: 'b1', prefix: 'data/', limit: 5 },
  );
  assertValidation(
    () => parseStorageWriteLedgerListQuery(new URL('http://x.test/ledger?nope=1')),
    /query parameter nope is not supported here/,
  );
  assertValidation(
    () => parseStorageWriteLedgerListQuery(new URL('http://x.test/ledger?target=bad%20target')),
    /query target must be an object namespace identifier/,
  );
  assertValidation(
    () => parseStorageWriteLedgerListQuery(new URL('http://x.test/ledger?prefix=')),
    /query prefix must be 1 to 1024 characters/,
  );
  assertValidation(
    () =>
      parseStorageWriteLedgerListQuery(
        new URL(`http://x.test/ledger?prefix=${'a'.repeat(MAX_STORAGE_WRITE_KEY_LENGTH + 1)}`),
      ),
    /query prefix must be 1 to 1024 characters/,
  );
  assertValidation(
    () => parseStorageWriteLedgerListQuery(new URL('http://x.test/ledger?prefix=a%01b')),
    /query prefix contains a forbidden character/,
  );
  for (const limit of ['0', '501', '1.5', 'abc']) {
    assertValidation(
      () => parseStorageWriteLedgerListQuery(new URL(`http://x.test/ledger?limit=${limit}`)),
      /query limit must be an integer in \[1, 500\]/,
    );
  }
  assertValidation(
    () =>
      parseStorageWriteLedgerListQuery(
        new URL(`http://x.test/ledger?limit=${MAX_STORAGE_WRITE_LEDGER_LIST_LIMIT + 1}`),
      ),
    /query limit must be an integer in \[1, 500\]/,
  );

  assert.deepEqual(
    parseStorageWriteLedgerHeadQuery(new URL('http://x.test/head?target=b1&key=data%2Fone')),
    { target: 'b1', key: 'data/one' },
  );
  assertValidation(
    () => parseStorageWriteLedgerHeadQuery(new URL('http://x.test/head?nope=1&target=b1&key=k')),
    /query parameter nope is not supported here/,
  );
  assertValidation(
    () => parseStorageWriteLedgerHeadQuery(new URL('http://x.test/head?key=k')),
    /query target must be an object namespace identifier/,
  );
  assertValidation(
    () => parseStorageWriteLedgerHeadQuery(new URL('http://x.test/head?target=bad%20target&key=k')),
    /query target must be an object namespace identifier/,
  );
  assertValidation(
    () => parseStorageWriteLedgerHeadQuery(new URL('http://x.test/head?target=b1')),
    /query key must be 1 to 1024 characters/,
  );
  assertValidation(
    () => parseStorageWriteLedgerHeadQuery(new URL('http://x.test/head?target=b1&key=')),
    /query key must be 1 to 1024 characters/,
  );
  assertValidation(
    () =>
      parseStorageWriteLedgerHeadQuery(
        new URL(`http://x.test/head?target=b1&key=${'a'.repeat(MAX_STORAGE_WRITE_KEY_LENGTH + 1)}`),
      ),
    /query key must be 1 to 1024 characters/,
  );
  assertValidation(
    () => parseStorageWriteLedgerHeadQuery(new URL('http://x.test/head?target=b1&key=a%01b')),
    /query key must be 1 to 1024 characters/,
  );

  assertValidation(() => parseStorageWriteCommitBody(null), /body must be a JSON object/);
  assertValidation(
    () => parseStorageWriteCommitBody({ extra: 1 }),
    /body.extra is not supported here/,
  );
  assertValidation(() => parseStorageWriteCommitBody({}), /body.ops must be an array/);
  assertValidation(
    () => parseStorageWriteCommitBody({ ops: [] }),
    /body.ops must contain 1 to 64 operations/,
  );
  assertValidation(
    () =>
      parseStorageWriteCommitBody({
        ops: Array.from({ length: MAX_STORAGE_WRITE_COMMIT_OPS + 1 }, (_, index) => ({
          target: 'b1',
          key: `k${index}`,
          sha256: SHA_A,
          size: 1,
        })),
      }),
    /body.ops must contain 1 to 64 operations/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody({ ops: ['x'] }),
    /body.ops\[0\] must be a JSON object/,
  );
  const one = (entry: Record<string, unknown>): unknown => ({ ops: [entry] });
  const validOp = { target: 'b1', key: 'k', sha256: SHA_A, size: 1 };
  assertValidation(
    () =>
      parseStorageWriteCommitBody(
        one({ ...validOp, lifetime: 'forever' }),
      ),
    /body.ops\[0\]\.lifetime is not a supported field/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, target: 'bad target' })),
    /body.ops\[0\]\.target must be an object namespace identifier/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, key: '' })),
    /body.ops\[0\]\.key must be 1 to 1024 characters/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, key: 'a\u0001b' })),
    /body.ops\[0\]\.key must be 1 to 1024 characters/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, sha256: 'A'.repeat(64) })),
    /body.ops\[0\]\.sha256 must be a lowercase SHA-256 hex digest/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, size: -1 })),
    /body.ops\[0\]\.size must be a non-negative safe integer/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, size: 1.5 })),
    /body.ops\[0\]\.size must be a non-negative safe integer/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, ifMatch: SHA_A })),
    /body.ops\[0\]\.ifMatch must be a quoted lowercase SHA-256 ETag/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, ifNoneMatch: 'yes' })),
    /body.ops\[0\]\.ifNoneMatch must be a boolean/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, expectedGeneration: -1 })),
    /body.ops\[0\]\.expectedGeneration must be a non-negative safe integer/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, expectedGeneration: 1.5 })),
    /body.ops\[0\]\.expectedGeneration must be a non-negative safe integer/,
  );
  assertValidation(
    () =>
      parseStorageWriteCommitBody(
        one({
          ...validOp,
          ifNoneMatch: true,
          ifMatch: formatStorageWriteEtag(SHA_A),
        }),
      ),
    /cannot combine ifNoneMatch with ifMatch or expectedGeneration/,
  );
  assertValidation(
    () =>
      parseStorageWriteCommitBody(
        one({ ...validOp, ifNoneMatch: true, expectedGeneration: 0 }),
      ),
    /cannot combine ifNoneMatch with ifMatch or expectedGeneration/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody({ ops: [validOp, { ...validOp }] }),
    /body.ops\[1\] duplicates b1\/k/,
  );
  assertValidation(
    () => parseStorageWriteCommitBody(one({ ...validOp, ifMatch: 'unterminated' })),
    /ifMatch must be a quoted lowercase SHA-256 ETag/,
  );
  const parsed = parseStorageWriteCommitBody({
    ops: [
      validOp,
      {
        target: 'b1',
        key: 'k2',
        sha256: SHA_B,
        size: 5,
        ifMatch: formatStorageWriteEtag(SHA_B),
        expectedGeneration: 3,
        ifNoneMatch: false,
      },
      { target: 'b1', key: 'k3', sha256: SHA_C, size: 0, ifNoneMatch: true },
    ],
  });
  assert.equal(parsed.length, 3);
  assert.equal(Object.isFrozen(parsed), true);
  assert.deepEqual(parsed[0], {
    target: 'b1',
    key: 'k',
    sha256: SHA_A,
    size: 1,
    ifMatch: null,
    ifNoneMatch: false,
    expectedGeneration: null,
  });
  assert.equal(parsed[1]!.ifMatch, formatStorageWriteEtag(SHA_B));
  assert.equal(parsed[1]!.expectedGeneration, 3);
  assert.equal(parsed[2]!.ifNoneMatch, true);
});

test('storage write ledger routes answer 404 until configured and commit over HTTP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-write-ledger-http-'));
  const unconfigured = await startNode(root);
  try {
    for (const [method, path, body] of [
      ['GET', '/storage/object-ledger', undefined],
      ['GET', '/storage/object-ledger/head?target=b1&key=k', undefined],
      [
        'POST',
        '/storage/object-ledger/commit',
        { ops: [{ target: 'b1', key: 'k', sha256: SHA_A, size: 1 }] },
      ],
    ] as const) {
      const result = await call(unconfigured.base, method, path, body);
      assertProblem(result, 404, 'E_NOT_FOUND', 'storage write ledger is not configured');
    }
  } finally {
    await unconfigured.close();
  }

  const configured = await startNode(root, {
    storageWriteLedger: { now: () => BASE_MS },
  });
  try {
    const created = await call(configured.base, 'POST', '/storage/object-ledger/commit', {
      ops: [
        {
          target: 'b1',
          key: 'data/one',
          sha256: SHA_A,
          size: 12,
          ifNoneMatch: true,
        },
      ],
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const createdResults = created.json!['results'] as Record<string, unknown>;
    assert.equal(createdResults['entries'], 1);
    const committed = createdResults['committed'] as Array<Record<string, unknown>>;
    assert.equal(committed.length, 1);
    assert.equal(committed[0]!['generation'], 1);
    assert.equal(committed[0]!['etag'], `"${SHA_A}"`);
    assert.equal(committed[0]!['updatedAt'], '2026-12-30T00:00:00.000Z');

    const head = await call(
      configured.base,
      'GET',
      '/storage/object-ledger/head?target=b1&key=data%2Fone',
    );
    assert.equal(head.status, 200, JSON.stringify(head.json));
    assert.deepEqual(
      (head.json!['results'] as Record<string, unknown>)['entry'],
      committed[0],
    );
    const missingHead = await call(
      configured.base,
      'GET',
      '/storage/object-ledger/head?target=b1&key=absent',
    );
    assert.equal(missingHead.status, 200);
    assert.equal(
      (missingHead.json!['results'] as Record<string, unknown>)['entry'],
      null,
    );

    const listed = await call(
      configured.base,
      'GET',
      '/storage/object-ledger?target=b1&prefix=data%2F&limit=5',
    );
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    const listResults = listed.json!['results'] as Record<string, unknown>;
    assert.equal(listResults['total'], 1);
    assert.equal((listResults['entries'] as unknown[]).length, 1);

    const conflict = await call(configured.base, 'POST', '/storage/object-ledger/commit', {
      ops: [
        {
          target: 'b1',
          key: 'data/one',
          sha256: SHA_B,
          size: 1,
          ifNoneMatch: true,
        },
      ],
    });
    assertProblem(conflict, 412, 'E_PRECONDITION_FAILED', 'object already exists');

    const updated = await call(configured.base, 'POST', '/storage/object-ledger/commit', {
      ops: [
        {
          target: 'b1',
          key: 'data/one',
          sha256: SHA_B,
          size: 20,
          ifMatch: formatStorageWriteEtag(SHA_A),
          expectedGeneration: 1,
        },
      ],
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    const updatedCommitted = (updated.json!['results'] as Record<string, unknown>)[
      'committed'
    ] as Array<Record<string, unknown>>;
    assert.equal(updatedCommitted[0]!['generation'], 2);

    assertProblem(
      await call(configured.base, 'GET', '/storage/object-ledger?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(configured.base, 'GET', '/storage/object-ledger/head?target=b1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(configured.base, 'POST', '/storage/object-ledger/commit?x=1', { ops: [] }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(configured.base, 'POST', '/storage/object-ledger/commit', { ops: [] }),
      400,
      'E_VALIDATION_FAILED',
      'body.ops must contain 1 to 64 operations',
    );
    // The commit is visible from the persisted document after a fresh node
    // boots from the same data directory.
    const content = JSON.parse(
      readFileSync(join(root, STORAGE_WRITE_LEDGER_FILE), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(content['schema'], STORAGE_WRITE_LEDGER_SCHEMA);
  } finally {
    await configured.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cross-process conditional commits serialize under the ledger lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-write-ledger-xproc-'));
  try {
    const file = join(dir, STORAGE_WRITE_LEDGER_FILE);
    const moduleUrl = new URL('../src/http/storage-write-ledger.ts', import.meta.url).href;
    const script = `
      const { ObjectWriteLedger } = await import(${JSON.stringify(moduleUrl)});
      const ledger = new ObjectWriteLedger({
        file: process.env.NOVA_LEDGER_FILE,
        lockTimeoutMs: 20000,
        lockStaleMs: 60000,
      });
      const rounds = Number(process.env.NOVA_LEDGER_ROUNDS);
      const sha = 'd'.repeat(64);
      let won = 0;
      for (let round = 0; round < rounds; round += 1) {
        let committed = false;
        for (let attempt = 0; attempt < 500 && !committed; attempt += 1) {
          const current = ledger.head('b1', 'counter');
          const generation = current === null ? 0 : current.generation;
          try {
            ledger.commit([
              {
                target: 'b1',
                key: 'counter',
                sha256: sha,
                size: 1,
                ifMatch: null,
                ifNoneMatch: false,
                expectedGeneration: generation,
              },
            ]);
            committed = true;
            won += 1;
          } catch (error) {
            if (!error || error.code !== 'E_PRECONDITION_FAILED') throw error;
          }
        }
        if (!committed) process.exit(2);
      }
      console.log(JSON.stringify({ won }));
    `;
    const runChild = (): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          ['--conditions=development', '--input-type=module', '-e', script],
          {
            env: {
              ...process.env,
              NOVA_LEDGER_FILE: file,
              NOVA_LEDGER_ROUNDS: '6',
            },
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      });
    const results = await Promise.all([runChild(), runChild()]);
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.trim()) as Record<string, unknown>, { won: 6 });
    }
    const ledger = new ObjectWriteLedger({ file });
    assert.equal(ledger.head('b1', 'counter')!.generation, 12);
    assert.equal(ledger.list({ target: null, prefix: null, limit: 10 }).total, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
