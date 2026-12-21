import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHLC, hlcToKey } from '@agentix-e/db-federation';
import type { FederationConfig, FederationEnvelope } from '@agentix-e/novadb-specs';
import { NovaError } from '@agentix-e/novadb-node';
import {
  FederationConfigError,
  bucketForKey,
  bucketDigests,
  bucketsDiffering,
  cdcChangeDigest,
  cdcObjectUri,
  collectBucketKeys,
  compareStamps,
  computeRepairs,
  createEntryEnvelope,
  createRepairEnvelope,
  envelopeId,
  federationErrorCode,
  federationErrorText,
  isFederationId,
  isFederationRequestId,
  isRetryableFederationCode,
  keyWatermarkId,
  matchGroupDigests,
  parseBucketKeysResult,
  parseDigestResult,
  parseEnvelope,
  parseFederationConfig,
  parseIngestResult,
  parseStamp,
  parseWatermarkResult,
  positionKey,
  pruneQuotaWindow,
  remoteStatusError,
  sha256Hex,
  validateBucketKeysReply,
  validateIngestReply,
  valueDigest,
  type RepairSourceState,
} from '../src/federation.ts';
import {
  FederationInboxStore,
  FederationOutboxStore,
  FederationStoreError,
  emptyInboxState,
  emptyOutboxLinkState,
  parseInboxState,
  parseOutboxLinkState,
} from '../src/federation-store.ts';
import {
  ClusterNode,
  type AppliedOutcome,
  type ClusterNodeConfig,
  type RaftConfig,
  type RaftKvLogEntry,
  type RaftLogEntry,
} from '@agentix-e/novadb-cluster';

interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown> | null;
}

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 150,
  heartbeatIntervalMs: 30,
  leaseDurationMs: 100,
  rpcTimeoutMs: 300,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 10,
};

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

function isNova(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof NovaError && error.code === code;
}

function isFederationConfigError(error: unknown): boolean {
  return error instanceof FederationConfigError;
}

function isStoreError(error: unknown): boolean {
  return error instanceof FederationStoreError;
}

function stampAt(wall: number, logical = 0, node = 'home'): string {
  return hlcToKey(makeHLC(BigInt(wall), logical, node));
}

function entryEnvelope(
  op: RaftKvLogEntry['command']['op'],
  index: number,
  term: number,
  key: string,
  value = 'v',
  stamp = stampAt(1000 + index),
): FederationEnvelope {
  const command: RaftKvLogEntry['command'] =
    op === 'SET'
      ? { op: 'SET', key, value }
      : op === 'DELETE'
        ? { op: 'DELETE', key }
        : op === 'CAS'
          ? { op: 'CAS', key, expected: null, value }
          : { op: 'NOOP' };
  const entry: RaftLogEntry = { index, term, command };
  const outcome: AppliedOutcome = {
    ok: true,
    value: op === 'SET' || op === 'CAS' ? value : null,
    previous: null,
    applied: index,
    term,
    duplicate: false,
  };
  return createEntryEnvelope('home', '1', entry, outcome, stamp);
}

function stateOf(
  kv: Record<string, string>,
  stamps: Record<string, string> = {},
  fallbackStamp = stampAt(9000),
): RepairSourceState {
  return { kv, commitIndex: 5, term: 2, stamps, fallbackStamp };
}

test('federation configuration parsing enforces every boundary', () => {
  const defaults = parseFederationConfig({
    clusterId: 'home',
    authToken: 'secret',
    peers: [{ clusterId: 'm1', url: 'http://127.0.0.1:4101/' }],
  });
  assert.equal(defaults.topology, 'primary-standby');
  assert.equal(defaults.acceptLocalWrites, true);
  assert.equal(defaults.peers[0]?.authToken, 'secret');
  assert.equal(defaults.peers[0]?.url, 'http://127.0.0.1:4101');
  assert.equal(defaults.timeoutMs, 600);
  assert.equal(defaults.quotaPerMinute, 1000);
  assert.equal(defaults.maxAttempts, 3);
  assert.equal(defaults.dispatchIntervalMs, 50);
  assert.equal(defaults.antiEntropyIntervalMs, 500);
  assert.equal(defaults.buckets, 16);
  assert.equal(defaults.batchSize, 64);
  assert.deepEqual(defaults.allow, ['m1']);

  const mirror = parseFederationConfig({
    clusterId: 'm1',
    authToken: 't',
    acceptLocalWrites: false,
    allow: ['home'],
  });
  assert.equal(mirror.topology, 'primary-standby');
  assert.equal(mirror.acceptLocalWrites, false);
  assert.deepEqual(mirror.allow, ['home']);
  assert.deepEqual(mirror.peers, []);

  const standby = parseFederationConfig({
    clusterId: 'm1',
    authToken: 't',
    acceptLocalWrites: false,
    peers: [{ clusterId: 'home', url: 'http://h' }],
  });
  assert.equal(standby.acceptLocalWrites, false);
  assert.deepEqual(standby.allow, ['home']);
  assert.equal(standby.peers[0]?.clusterId, 'home');

  const tuned = parseFederationConfig({
    clusterId: 'home',
    authToken: 'home-secret',
    topology: 'active-active',
    acceptLocalWrites: true,
    peers: [
      {
        clusterId: 'm1',
        url: 'https://mirror.example/base/',
        authToken: 'mirror-secret',
      },
    ],
    allow: ['other'],
    timeoutMs: 20,
    quotaPerMinute: 5,
    maxAttempts: 1,
    dispatchIntervalMs: 10,
    antiEntropyIntervalMs: 20,
    buckets: 4,
    batchSize: 2,
  });
  assert.equal(tuned.topology, 'active-active');
  assert.equal(tuned.acceptLocalWrites, true);
  assert.equal(tuned.peers[0]?.url, 'https://mirror.example/base');
  assert.equal(tuned.peers[0]?.authToken, 'mirror-secret');
  assert.equal(tuned.timeoutMs, 20);
  assert.equal(tuned.quotaPerMinute, 5);
  assert.equal(tuned.maxAttempts, 1);
  assert.equal(tuned.dispatchIntervalMs, 10);
  assert.equal(tuned.antiEntropyIntervalMs, 20);
  assert.equal(tuned.buckets, 4);
  assert.equal(tuned.batchSize, 2);
  assert.deepEqual(tuned.allow, ['other']);

  const bad: unknown[] = [
    null,
    [],
    'home',
    { authToken: 't', peers: [{ clusterId: 'm1', url: 'http://h' }] },
    { clusterId: '', authToken: 't', peers: [{ clusterId: 'm1', url: 'http://h' }] },
    { clusterId: 7, authToken: 't', peers: [{ clusterId: 'm1', url: 'http://h' }] },
    { clusterId: 'home', peers: [{ clusterId: 'm1', url: 'http://h' }] },
    { clusterId: 'home', authToken: '', peers: [{ clusterId: 'm1', url: 'http://h' }] },
    { clusterId: 'home', authToken: 5, peers: [{ clusterId: 'm1', url: 'http://h' }] },
    { clusterId: 'home', authToken: 't', topology: 'other', peers: [{ clusterId: 'm1', url: 'http://h' }] },
    { clusterId: 'home', authToken: 't', acceptLocalWrites: 'yes', peers: [{ clusterId: 'm1', url: 'http://h' }] },
    {
      clusterId: 'home',
      authToken: 't',
      topology: 'active-active',
      acceptLocalWrites: false,
      allow: ['m1'],
    },
    { clusterId: 'home', authToken: 't', peers: 'm1' },
    { clusterId: 'home', authToken: 't', peers: [null] },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'home', url: 'http://h' }] },
    {
      clusterId: 'home',
      authToken: 't',
      peers: [
        { clusterId: 'm1', url: 'http://h1' },
        { clusterId: 'm1', url: 'http://h2' },
      ],
    },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: '' }] },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: 'not a url' }] },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: 'ftp://h' }] },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: 'http://u:p@h' }] },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: 'http://h?x=1' }] },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: 'http://h#frag' }] },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: 'http://h', authToken: '' }] },
    { clusterId: 'home', authToken: 't', allow: 'home' },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: 'http://h' }], allow: [''] },
    { clusterId: 'home', authToken: 't', peers: [{ clusterId: 'm1', url: 'http://h' }], allow: ['home'] },
    {
      clusterId: 'home',
      authToken: 't',
      peers: [{ clusterId: 'm1', url: 'http://h' }],
      allow: ['x', 'x'],
    },
    { clusterId: 'home', authToken: 't' },
    {
      clusterId: 'home',
      authToken: 't',
      topology: 'active-active',
      peers: [{ clusterId: 'm1', url: 'http://h' }],
      allow: [],
    },
    { clusterId: 'm1', authToken: 't', acceptLocalWrites: false },
    { clusterId: 'm1', authToken: 't', acceptLocalWrites: false, allow: [] },
  ];
  for (const candidate of bad) {
    assert.throws(() => parseFederationConfig(candidate as FederationConfig), isFederationConfigError);
  }

  const numericKeys = [
    'timeoutMs',
    'quotaPerMinute',
    'maxAttempts',
    'dispatchIntervalMs',
    'antiEntropyIntervalMs',
    'buckets',
    'batchSize',
  ] as const;
  const bounds: Record<(typeof numericKeys)[number], readonly [number, number]> = {
    timeoutMs: [1, 600_000],
    quotaPerMinute: [1, 1_000_000],
    maxAttempts: [1, 50],
    dispatchIntervalMs: [5, 600_000],
    antiEntropyIntervalMs: [5, 600_000],
    buckets: [1, 256],
    batchSize: [1, 256],
  };
  for (const key of numericKeys) {
    const [min, max] = bounds[key];
    for (const value of [min - 1, max + 1, 1.5, String(min)]) {
      assert.throws(
        () =>
          parseFederationConfig({
            clusterId: 'home',
            authToken: 't',
            peers: [{ clusterId: 'm1', url: 'http://h' }],
            [key]: value,
          } as FederationConfig),
        isFederationConfigError,
      );
    }
  }
});

test('federation error catalog helpers classify codes and statuses', () => {
  assert.equal(isRetryableFederationCode('E_FEDERATION_UNAVAILABLE'), true);
  assert.equal(isRetryableFederationCode('E_FEDERATION_QUOTA_EXCEEDED'), true);
  assert.equal(isRetryableFederationCode('E_FEDERATION_FORBIDDEN'), false);
  assert.equal(isRetryableFederationCode('E_NOT_LEADER'), false);

  const statuses: readonly (readonly [number, string, number])[] = [
    [401, 'E_UNAUTHORIZED', 401],
    [403, 'E_FEDERATION_FORBIDDEN', 403],
    [404, 'E_NOT_FOUND', 404],
    [409, 'E_FEDERATION_ENVELOPE_CONFLICT', 409],
    [422, 'E_FEDERATION_ENVELOPE_INVALID', 422],
    [400, 'E_FEDERATION_PROTOCOL', 400],
    [413, 'E_PAYLOAD_TOO_LARGE', 413],
    [429, 'E_FEDERATION_QUOTA_EXCEEDED', 429],
    [500, 'E_FEDERATION_UNAVAILABLE', 503],
    [503, 'E_FEDERATION_UNAVAILABLE', 503],
    [418, 'E_FEDERATION_BAD_RESPONSE', 422],
  ];
  for (const [status, code, expectedStatus] of statuses) {
    const error = remoteStatusError(status, 'detail');
    assert.equal(error.code, code);
    assert.equal(error.status, expectedStatus);
  }

  assert.equal(sha256Hex('abc').length, 64);
  assert.notEqual(sha256Hex('abc'), sha256Hex('abd'));
  assert.equal(valueDigest('abc'), sha256Hex('abc'));

  assert.equal(federationErrorCode(new NovaError('E_NOT_FOUND', 'x')), 'E_NOT_FOUND');
  assert.equal(federationErrorCode(new Error('boom')), 'E_INTERNAL');
  assert.equal(federationErrorCode('boom'), 'E_INTERNAL');
  assert.equal(federationErrorText(new NovaError('E_NOT_FOUND', 'x')), 'E_NOT_FOUND: x');
  assert.equal(federationErrorText(new Error('boom')), 'E_INTERNAL: boom');
  assert.equal(federationErrorText('boom'), 'E_INTERNAL: boom');

  assert.equal(isFederationId('home-1'), true);
  assert.equal(isFederationId(''), false);
  assert.equal(isFederationId('-home'), false);
  assert.equal(isFederationId(5), false);

  const low = stampAt(100, 0, 'home');
  const high = stampAt(100, 1, 'home');
  assert.equal(compareStamps(low, high) < 0, true);
  assert.equal(compareStamps(high, low) > 0, true);
  assert.equal(compareStamps(low, low), 0);
  assert.equal(parseStamp(low)?.nodeId, 'home');
  assert.equal(parseStamp('not-a-stamp'), null);
  assert.equal(parseStamp(5), null);
  assert.equal(parseStamp(''), null);
  assert.equal(parseStamp(hlcToKey(makeHLC(1n, 0, '-bad'))), null);
  assert.equal(parseStamp('1:0:686f6d65'), null);
  assert.equal(parseStamp('ffffffffffffffff:00000000:686f6d65')?.nodeId, 'home');
  assert.equal(positionKey('home', '1', 7), 'home:1:7');
  assert.equal(keyWatermarkId('1', 'k'), JSON.stringify(['1', 'k']));
  assert.equal(isFederationRequestId('fed:home:1:2'), true);
  assert.equal(isFederationRequestId('fed-ae:home:1:SET:k:2:abc'), true);
  assert.equal(isFederationRequestId('local-1'), false);
  assert.equal(isFederationRequestId(undefined), false);
});

test('immutable envelopes round-trip and reject malformed shapes', () => {
  const entry: RaftLogEntry = { index: 3, term: 2, command: { op: 'SET', key: 'k', value: 'v' } };
  const outcome: AppliedOutcome = {
    ok: true,
    value: 'v',
    previous: null,
    applied: 3,
    term: 2,
    duplicate: false,
  };
  const set = createEntryEnvelope('home', '1', entry, outcome, stampAt(1003));
  assert.equal(set.kind, 'entry');
  assert.equal(set.op, 'SET');
  assert.equal(set.version, 3);
  assert.equal(set.term, 2);
  assert.equal(set.fencingToken, '2:3');
  assert.match(set.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(parseEnvelope(set), set);
  assert.equal(envelopeId(set), 'entry:home:1:3');

  const deleteEnvelope = createEntryEnvelope(
    'home',
    '1',
    { index: 4, term: 2, command: { op: 'DELETE', key: 'k' } },
    { ...outcome, applied: 4, value: null },
    stampAt(1004),
  );
  assert.equal(deleteEnvelope.op, 'DELETE');
  assert.equal(deleteEnvelope.key, 'k');
  assert.equal(deleteEnvelope.value, undefined);

  const casOk = createEntryEnvelope(
    'home',
    '1',
    { index: 5, term: 2, command: { op: 'CAS', key: 'k', expected: 'v', value: 'w' } },
    { ...outcome, applied: 5, value: 'w' },
    stampAt(1005),
  );
  assert.equal(casOk.op, 'SET');
  assert.equal(casOk.value, 'w');

  const casFail = createEntryEnvelope(
    'home',
    '1',
    { index: 6, term: 2, command: { op: 'CAS', key: 'k', expected: 'zzz', value: 'w' } },
    { ...outcome, ok: false, applied: 6, value: 'v' },
    stampAt(1006),
  );
  assert.equal(casFail.op, 'NOOP');
  assert.equal(casFail.key, '');
  assert.equal(casFail.value, undefined);

  const noop = createEntryEnvelope(
    'home',
    '1',
    { index: 7, term: 2, command: { op: 'NOOP' } },
    { ...outcome, ok: true, applied: 7, value: null },
    stampAt(1007),
  );
  assert.equal(noop.op, 'NOOP');
  assert.deepEqual(parseEnvelope(noop), noop);

  const repairSet = createRepairEnvelope('home', '1', 'SET', 'k', 'v', 9, 2, stampAt(1009));
  assert.equal(repairSet.kind, 'repair');
  assert.equal(repairSet.fencingToken, '2:9');
  assert.deepEqual(parseEnvelope(repairSet), repairSet);
  assert.equal(envelopeId(repairSet), `repair:home:1:SET:k:9:${repairSet.digest}`);
  const repairDelete = createRepairEnvelope('home', '1', 'DELETE', 'k', undefined, 9, 2, stampAt(1010));
  assert.equal(repairDelete.op, 'DELETE');
  assert.equal(repairDelete.value, undefined);
  assert.deepEqual(parseEnvelope(repairDelete), repairDelete);

  const valid = repairSet as unknown as Record<string, unknown>;
  const invalid: unknown[] = [
    null,
    [],
    'envelope',
    { ...valid, extra: true },
    { ...valid, protocol: 2 },
    { ...valid, kind: 'other' },
    { ...valid, origin: '' },
    { ...valid, origin: 9 },
    { ...valid, groupId: '-bad' },
    { ...valid, version: -1 },
    { ...valid, version: 1.5 },
    { ...valid, version: '1' },
    { ...valid, term: -1 },
    { ...valid, term: 1.5 },
    { ...valid, term: '1' },
    { ...valid, fencingToken: '9:1' },
    { ...valid, stamp: 'bad' },
    { ...valid, stamp: 5 },
    { ...valid, stamp: stampAt(1009, 0, 'other') },
    { ...set, stamp: stampAt(1003, 0, 'other') },
    { ...valid, op: 'UPSERT' },
    { ...valid, kind: 'repair', op: 'NOOP', key: '' },
    { ...noop, key: 'k' },
    { ...valid, op: 'NOOP', key: 'k', value: undefined },
    { ...valid, key: '' },
    { ...valid, key: 'k'.repeat(257) },
    { ...valid, key: 5 },
    { ...valid, op: 'SET', value: 5 },
    { ...valid, op: 'DELETE', value: 'v' },
    { ...valid, digest: 'xyz' },
    { ...valid, digest: 5 },
    { ...valid, value: 'tampered' },
  ];
  for (const candidate of invalid) {
    assert.throws(() => parseEnvelope(candidate), isNova('E_FEDERATION_ENVELOPE_INVALID'));
  }
  const noopWithValue = { ...noop, value: 'x' } as unknown;
  assert.throws(() => parseEnvelope(noopWithValue), isNova('E_FEDERATION_ENVELOPE_INVALID'));
  const badStampEntry = createEntryEnvelope('home', '1', entry, outcome, 'not-a-stamp');
  assert.throws(() => parseEnvelope(badStampEntry), isNova('E_FEDERATION_ENVELOPE_INVALID'));
  const foreignStampEntry = createEntryEnvelope(
    'home',
    '1',
    entry,
    outcome,
    stampAt(1003, 0, 'other'),
  );
  assert.throws(() => parseEnvelope(foreignStampEntry), isNova('E_FEDERATION_ENVELOPE_INVALID'));
});

test('bucket digests, key listings and quota windows are deterministic', () => {
  assert.equal(bucketForKey('k', 1), 0);
  assert.ok(bucketForKey('', 4) >= 0 && bucketForKey('', 4) < 4);
  for (const key of ['a', 'alpha', 'beta', 'gamma', 'delta']) {
    const bucket = bucketForKey(key, 8);
    assert.ok(bucket >= 0 && bucket < 8);
    assert.equal(bucketForKey(key, 8), bucket);
  }
  assert.equal(bucketForKey('a', 1), 0);

  const empty = bucketDigests({}, 4);
  assert.equal(empty.buckets.length, 4);
  assert.equal(new Set(empty.buckets).size, 1);
  assert.equal(empty.digest.length, 64);

  const forward = bucketDigests({ b: '2', a: '1' }, 4);
  const reverse = bucketDigests({ a: '1', b: '2' }, 4);
  assert.deepEqual(forward, reverse);
  const changed = bucketDigests({ a: '1', b: '3' }, 4);
  assert.notEqual(changed.digest, forward.digest);

  const keys = collectBucketKeys({ b: '2', a: '1', c: '3' }, 2, [0, 1]);
  assert.deepEqual(keys.map((entry) => entry.key), ['a', 'b', 'c']);
  const onlyA = collectBucketKeys({ b: '2', a: '1' }, 8, [bucketForKey('a', 8)]);
  assert.deepEqual(
    onlyA.map((entry) => entry.key),
    bucketForKey('b', 8) === bucketForKey('a', 8) ? ['a', 'b'] : ['a'],
  );
  assert.deepEqual(collectBucketKeys({ a: '1' }, 4, []), []);

  assert.deepEqual(bucketsDiffering(['a', 'b', 'c'], ['a', 'x', 'c']), [1]);
  assert.deepEqual(bucketsDiffering(['a'], ['a']), []);
  assert.throws(() => bucketsDiffering(['a'], ['a', 'b']), isNova('E_FEDERATION_BUCKET_MISMATCH'));

  assert.deepEqual(pruneQuotaWindow([100, 200], 250, 100), [200]);
  assert.deepEqual(pruneQuotaWindow([100], 200, 100), []);
  assert.deepEqual(pruneQuotaWindow([], 200), []);
  assert.deepEqual(pruneQuotaWindow([150], 200), [150]);
});

test('federation result parsers validate peer reply shapes', () => {
  const ingest = {
    origin: 'home',
    applied: 1,
    duplicates: 0,
    stale: 0,
    results: [{ id: 'entry:home:1:1', outcome: 'applied' }],
  };
  assert.deepEqual(parseIngestResult(ingest), ingest);
  assert.throws(() => parseIngestResult(null), isNova('E_FEDERATION_BAD_RESPONSE'));
  const badIngest: unknown[] = [
    { ...ingest, extra: 1 },
    { ...ingest, origin: '' },
    { ...ingest, applied: -1 },
    { ...ingest, applied: 1.5 },
    { ...ingest, duplicates: '0' },
    { ...ingest, stale: -1 },
    { ...ingest, results: 'none' },
    { ...ingest, results: [null] },
    { ...ingest, results: [{ id: 'x', outcome: 'applied', extra: 1 }] },
    { ...ingest, results: [{ id: '', outcome: 'applied' }] },
    { ...ingest, results: [{ id: 'x', outcome: 'other' }] },
  ];
  for (const candidate of badIngest) {
    assert.throws(() => parseIngestResult(candidate), isNova('E_FEDERATION_BAD_RESPONSE'));
  }
  const reply = parseIngestResult(ingest);
  assert.doesNotThrow(() => validateIngestReply(reply, 'home', new Set(['entry:home:1:1'])));
  assert.throws(
    () => validateIngestReply(reply, 'other', new Set(['entry:home:1:1'])),
    isNova('E_FEDERATION_BAD_RESPONSE'),
  );
  assert.throws(
    () => validateIngestReply(reply, 'home', new Set(['entry:home:1:2'])),
    isNova('E_FEDERATION_BAD_RESPONSE'),
  );

  const digestHash = sha256Hex('bucket');
  const group = {
    groupId: '1',
    commitIndex: 4,
    appliedIndex: 4,
    bucketCount: 2,
    digest: digestHash,
    buckets: [digestHash, digestHash],
  };
  const digest = { origin: 'm1', groups: [group] };
  assert.deepEqual(parseDigestResult(digest), digest);
  const badDigest: unknown[] = [
    null,
    { ...digest, extra: 1 },
    { ...digest, origin: '-x' },
    { ...digest, groups: {} },
    { ...digest, groups: [null] },
    { ...digest, groups: [{ ...group, extra: 1 }] },
    { ...digest, groups: [{ ...group, groupId: '' }] },
    { ...digest, groups: [{ ...group, commitIndex: -1 }] },
    { ...digest, groups: [{ ...group, appliedIndex: '4' }] },
    { ...digest, groups: [{ ...group, bucketCount: 0 }] },
    { ...digest, groups: [{ ...group, bucketCount: 257 }] },
    { ...digest, groups: [{ ...group, digest: 'short' }] },
    { ...digest, groups: [{ ...group, buckets: [] }] },
    { ...digest, groups: [{ ...group, buckets: [digestHash, 'bad'] }] },
  ];
  for (const candidate of badDigest) {
    assert.throws(() => parseDigestResult(candidate), isNova('E_FEDERATION_BAD_RESPONSE'));
  }
  const parsedDigest = parseDigestResult(digest);
  const matched = matchGroupDigests(parsedDigest, 'm1', ['1']);
  assert.equal(matched.get('1')?.groupId, '1');
  assert.throws(() => matchGroupDigests(parsedDigest, 'other', ['1']), isNova('E_FEDERATION_BAD_RESPONSE'));
  assert.throws(() => matchGroupDigests(parsedDigest, 'm1', ['2']), isNova('E_FEDERATION_BAD_RESPONSE'));
  assert.throws(() => matchGroupDigests(parsedDigest, 'm1', ['1', '2']), isNova('E_FEDERATION_BAD_RESPONSE'));
  const duplicateGroups = parseDigestResult({ origin: 'm1', groups: [group, group] });
  assert.throws(() => matchGroupDigests(duplicateGroups, 'm1', ['1']), isNova('E_FEDERATION_BAD_RESPONSE'));

  const stamp = stampAt(100, 0, 'home');
  const watermark = {
    origin: 'home',
    clock: stamp,
    groups: [
      { groupId: '1', appliedIndex: 3, commitIndex: 4, term: 2, role: 'leader', exportedIndex: 3 },
    ],
  };
  assert.deepEqual(parseWatermarkResult(watermark), watermark);
  const badWatermark: unknown[] = [
    null,
    { ...watermark, extra: 1 },
    { ...watermark, origin: '-bad' },
    { ...watermark, clock: null },
    { ...watermark, clock: 'not-a-stamp' },
    { ...watermark, groups: {} },
    { ...watermark, groups: [] },
    {
      ...watermark,
      groups: Array.from({ length: 1025 }, (_value, index) => ({
        groupId: String(index + 1),
        appliedIndex: 0,
        commitIndex: 0,
        term: 0,
        role: 'follower',
        exportedIndex: 0,
      })),
    },
    { ...watermark, groups: [null] },
    { ...watermark, groups: [{ ...watermark.groups[0], extra: 1 }] },
    { ...watermark, groups: [{ ...watermark.groups[0], groupId: '-bad' }] },
    { ...watermark, groups: [watermark.groups[0], watermark.groups[0]] },
    { ...watermark, groups: [{ ...watermark.groups[0], appliedIndex: -1 }] },
    { ...watermark, groups: [{ ...watermark.groups[0], exportedIndex: -1 }] },
    { ...watermark, groups: [{ ...watermark.groups[0], exportedIndex: '3' }] },
    { ...watermark, groups: [{ ...watermark.groups[0], commitIndex: '4' }] },
    { ...watermark, groups: [{ ...watermark.groups[0], term: -1 }] },
    { ...watermark, groups: [{ ...watermark.groups[0], role: 'other' }] },
  ];
  for (const candidate of badWatermark) {
    assert.throws(() => parseWatermarkResult(candidate), isNova('E_FEDERATION_BAD_RESPONSE'));
  }

  const bucketKeys = {
    origin: 'm1',
    groupId: '1',
    bucketCount: 2,
    keys: [{ key: 'k', digest: digestHash }],
  };
  assert.deepEqual(parseBucketKeysResult(bucketKeys), bucketKeys);
  const badBucketKeys: unknown[] = [
    null,
    { ...bucketKeys, extra: 1 },
    { ...bucketKeys, origin: '' },
    { ...bucketKeys, groupId: '' },
    { ...bucketKeys, bucketCount: 0 },
    { ...bucketKeys, bucketCount: 257 },
    { ...bucketKeys, keys: 'none' },
    { ...bucketKeys, keys: [null] },
    { ...bucketKeys, keys: [{ key: 'k', digest: digestHash, extra: 1 }] },
    { ...bucketKeys, keys: [{ key: '', digest: digestHash }] },
    { ...bucketKeys, keys: [{ key: 'k'.repeat(257), digest: digestHash }] },
    { ...bucketKeys, keys: [{ key: 'k', digest: 'bad' }] },
  ];
  for (const candidate of badBucketKeys) {
    assert.throws(() => parseBucketKeysResult(candidate), isNova('E_FEDERATION_BAD_RESPONSE'));
  }
  const parsedBuckets = parseBucketKeysResult(bucketKeys);
  assert.doesNotThrow(() => validateBucketKeysReply(parsedBuckets, 'm1', '1', 2));
  assert.throws(
    () => validateBucketKeysReply(parsedBuckets, 'other', '1', 2),
    isNova('E_FEDERATION_BAD_RESPONSE'),
  );
  assert.throws(
    () => validateBucketKeysReply(parsedBuckets, 'm1', '2', 2),
    isNova('E_FEDERATION_BAD_RESPONSE'),
  );
  assert.throws(
    () => validateBucketKeysReply(parsedBuckets, 'm1', '1', 4),
    isNova('E_FEDERATION_BUCKET_MISMATCH'),
  );
});

test('computeRepairs emits minimal SET and DELETE envelopes', () => {
  const local = stateOf({ a: '1', b: '2' });
  assert.deepEqual(computeRepairs('home', '1', local, 1, [], []), []);
  assert.deepEqual(
    computeRepairs('home', '1', stateOf({}), 1, [0], []),
    [],
  );
  const repairList = computeRepairs('home', '1', local, 1, [0], [
    { key: 'a', digest: valueDigest('1') },
    { key: 'b', digest: valueDigest('2') },
  ]);
  assert.deepEqual(repairList, []);

  const bStamp = stampAt(2000, 0, 'home');
  const differing = computeRepairs(
    'home',
    '1',
    stateOf({ a: '1', b: '2' }, { b: bStamp }, stampAt(3000, 0, 'home')),
    1,
    [0],
    [
      { key: 'a', digest: valueDigest('1') },
      { key: 'b', digest: valueDigest('old') },
      { key: 'stray', digest: valueDigest('x') },
    ],
  );
  assert.equal(differing.length, 2);
  const setRepair = differing.find((envelope) => envelope.op === 'SET');
  const deleteRepair = differing.find((envelope) => envelope.op === 'DELETE');
  assert.equal(setRepair?.key, 'b');
  assert.equal(setRepair?.value, '2');
  assert.equal(setRepair?.kind, 'repair');
  assert.equal(setRepair?.version, 5);
  assert.equal(setRepair?.term, 2);
  assert.equal(setRepair?.stamp, bStamp);
  assert.equal(deleteRepair?.key, 'stray');
  assert.equal(deleteRepair?.value, undefined);
  assert.equal(deleteRepair?.stamp, stampAt(3000, 0, 'home'));
  assert.ok(differing.every((envelope) => parseEnvelope(envelope).digest === envelope.digest));
  assert.deepEqual(
    computeRepairs('home', '1', stateOf({}), 1, [0], [{ key: 'onlyRemote', digest: valueDigest('z') }]).map(
      (envelope) => [envelope.op, envelope.key, envelope.version, envelope.stamp],
    ),
    [['DELETE', 'onlyRemote', 5, stampAt(9000)]],
  );
  assert.deepEqual(
    computeRepairs('home', '1', stateOf({ fresh: '3' }), 1, [0], [
      { key: 'fresh', digest: valueDigest('old') },
    ]).map((envelope) => [envelope.op, envelope.key, envelope.stamp]),
    [['SET', 'fresh', stampAt(9000)]],
  );
});

test('outbox and inbox stores persist atomically and reject corruption', () => {
  const dir = tempDir('novadb-fed-store-');
  try {
    assert.throws(() => new FederationOutboxStore(dir, '-bad'), isStoreError);
    const outbox = new FederationOutboxStore(dir, 'm1');
    const empty = outbox.load();
    assert.deepEqual(empty, emptyOutboxLinkState('m1'));
    const envelope = entryEnvelope('SET', 1, 1, 'k', 'v');
    const repair = createRepairEnvelope('home', '1', 'DELETE', 'k', undefined, 2, 1, stampAt(2002));
    const state = {
      ...empty,
      cursors: { '1': 2 },
      pending: [envelope, repair],
      deadLetters: [{ envelope, reason: 'E_FEDERATION_UNAVAILABLE: down', attempts: 2 }],
      attempts: 1,
      delivered: 3,
      duplicates: 1,
      repaired: 2,
      deadLettered: 1,
      rounds: 4,
      lastError: 'E_FEDERATION_UNAVAILABLE: down',
    };
    outbox.save(state);
    assert.deepEqual(outbox.load(), state);
    assert.ok(readFileSync(join(dir, 'm1.outbox.json'), 'utf8').endsWith('\n'));

    const badStates: unknown[] = [
      null,
      { ...state, formatVersion: 2 },
      { ...state, peerId: 'm2' },
      { ...state, cursors: [] },
      { ...state, cursors: { '1': -1 } },
      { ...state, cursors: { '-bad': 1 } },
      { ...state, pending: 'none' },
      { ...state, pending: [{ bad: true }] },
      { ...state, deadLetters: 'none' },
      { ...state, deadLetters: [null] },
      { ...state, deadLetters: [{ envelope: { bad: true }, reason: 'x', attempts: 1 }] },
      { ...state, deadLetters: [{ envelope, reason: '', attempts: 1 }] },
      { ...state, deadLetters: [{ envelope, reason: 'x', attempts: -1 }] },
      { ...state, attempts: -1 },
      { ...state, delivered: '3' },
      { ...state, duplicates: -1 },
      { ...state, repaired: 1.5 },
      { ...state, deadLettered: -1 },
      { ...state, rounds: -1 },
      { ...state, lastError: 5 },
    ];
    for (const candidate of badStates) {
      assert.throws(() => parseOutboxLinkState(candidate, 'm1'), isStoreError);
    }
    writeFileSync(join(dir, 'm1.outbox.json'), '{not json', 'utf8');
    assert.throws(() => outbox.load(), isStoreError);

    const inbox = new FederationInboxStore(dir);
    assert.deepEqual(inbox.load(), emptyInboxState());
    const inboxStamp = stampAt(4000, 0, 'home');
    const watermarkId = keyWatermarkId('1', 'k');
    const inboxState = {
      formatVersion: 2 as const,
      entries: { 'entry:home:1:1': { digest: sha256Hex('x'), status: 'applied' as const } },
      positions: { 'home:1:1': { groupId: '1', digest: sha256Hex('x') } },
      keyWatermarks: {
        [watermarkId]: { stamp: inboxStamp, origin: 'home', version: 1, valueDigest: sha256Hex('v') },
      },
      cdcWatermarks: {
        [JSON.stringify(['home', 'novadb://1/k'])]: {
          dc: 'home',
          uri: 'novadb://1/k',
          watermark: inboxStamp,
          digest: sha256Hex('c'),
        },
      },
      clock: inboxStamp,
      applied: 1,
      duplicates: 0,
      stale: 0,
    };
    inbox.save(inboxState);
    assert.deepEqual(inbox.load(), inboxState);
    assert.deepEqual(parseInboxState({ ...inboxState, cdcWatermarks: undefined }).cdcWatermarks, {});
    assert.deepEqual(parseInboxState({ ...inboxState, clock: null }).clock, null);
    const tombstoned = parseInboxState({
      ...inboxState,
      keyWatermarks: {
        [watermarkId]: { ...inboxState.keyWatermarks[watermarkId], valueDigest: null },
      },
    });
    assert.equal(tombstoned.keyWatermarks[watermarkId]?.valueDigest, null);

    const badInbox: unknown[] = [
      null,
      { ...inboxState, formatVersion: 1 },
      { ...inboxState, entries: [] },
      { ...inboxState, entries: { a: null } },
      { ...inboxState, entries: { a: { digest: 1, status: 'applied' } } },
      { ...inboxState, entries: { a: { digest: 'x', status: 'other' } } },
      { ...inboxState, positions: [] },
      { ...inboxState, positions: { p: null } },
      { ...inboxState, positions: { p: { groupId: '1', digest: 5 } } },
      { ...inboxState, positions: { p: { groupId: '-bad', digest: 'x' } } },
      { ...inboxState, keyWatermarks: [] },
      { ...inboxState, keyWatermarks: { [watermarkId]: null } },
      { ...inboxState, keyWatermarks: { [watermarkId]: { stamp: 'bad', origin: 'home', version: 1 } } },
      { ...inboxState, keyWatermarks: { [watermarkId]: { stamp: inboxStamp, origin: '-bad', version: 1 } } },
      { ...inboxState, keyWatermarks: { [watermarkId]: { stamp: inboxStamp, origin: 'home', version: -1 } } },
      { ...inboxState, keyWatermarks: { [watermarkId]: { stamp: inboxStamp, origin: 'home', version: 1 } } },
      {
        ...inboxState,
        keyWatermarks: {
          [watermarkId]: { stamp: inboxStamp, origin: 'home', version: 1, valueDigest: 'bad' },
        },
      },
      {
        ...inboxState,
        keyWatermarks: {
          [watermarkId]: { stamp: inboxStamp, origin: 'home', version: 1, valueDigest: 5 },
        },
      },
      {
        ...inboxState,
        keyWatermarks: { '{bad': { stamp: inboxStamp, origin: 'home', version: 1, valueDigest: null } },
      },
      {
        ...inboxState,
        keyWatermarks: { '{"a"}': { stamp: inboxStamp, origin: 'home', version: 1, valueDigest: null } },
      },
      {
        ...inboxState,
        keyWatermarks: { '[1,"k"]': { stamp: inboxStamp, origin: 'home', version: 1, valueDigest: null } },
      },
      {
        ...inboxState,
        keyWatermarks: { '["1",2]': { stamp: inboxStamp, origin: 'home', version: 1, valueDigest: null } },
      },
      { ...inboxState, clock: 5 },
      { ...inboxState, clock: 'bad' },
      { ...inboxState, applied: -1 },
      { ...inboxState, duplicates: -1 },
      { ...inboxState, stale: '0' },
      { ...inboxState, cdcWatermarks: [] },
      { ...inboxState, cdcWatermarks: { a: null } },
      {
        ...inboxState,
        cdcWatermarks: {
          a: { dc: '-bad', uri: 'novadb://1/k', watermark: inboxStamp, digest: sha256Hex('c') },
        },
      },
      {
        ...inboxState,
        cdcWatermarks: {
          a: { dc: 'home', uri: 'http://1/k', watermark: inboxStamp, digest: sha256Hex('c') },
        },
      },
      {
        ...inboxState,
        cdcWatermarks: {
          a: { dc: 'home', uri: 'novadb://1/k', watermark: 1, digest: sha256Hex('c') },
        },
      },
      {
        ...inboxState,
        cdcWatermarks: {
          a: { dc: 'home', uri: 'novadb://1/k', watermark: 'not-a-stamp', digest: sha256Hex('c') },
        },
      },
      {
        ...inboxState,
        cdcWatermarks: {
          a: { dc: 'home', uri: 'novadb://1/k', watermark: inboxStamp, digest: 'bad' },
        },
      },
      {
        ...inboxState,
        cdcWatermarks: {
          a: { dc: 'home', uri: 'novadb://1/k', watermark: inboxStamp, digest: sha256Hex('c') },
        },
      },
    ];
    for (const candidate of badInbox) {
      assert.throws(() => parseInboxState(candidate), isStoreError);
    }
    writeFileSync(join(dir, 'inbox.json'), '{bad', 'utf8');
    assert.throws(() => inbox.load(), isStoreError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CDC object URIs and change digests name (dc, uri, watermark) positions deterministically', () => {
  assert.equal(cdcObjectUri('1', 'alpha'), 'novadb://1/alpha');
  assert.equal(cdcObjectUri('g-2', 'a/b c?'), 'novadb://g-2/a%2Fb%20c%3F');
  const stamp = stampAt(3000, 0, 'home');
  const digest = cdcChangeDigest('home', 'novadb://1/k', stamp, 'SET', 'v');
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, cdcChangeDigest('home', 'novadb://1/k', stamp, 'SET', 'v'));
  assert.notEqual(digest, cdcChangeDigest('home', 'novadb://1/k', stamp, 'DELETE', null));
  assert.notEqual(digest, cdcChangeDigest('mirror', 'novadb://1/k', stamp, 'SET', 'v'));
  assert.notEqual(digest, cdcChangeDigest('home', 'novadb://1/k', stampAt(3001, 0, 'home'), 'SET', 'v'));
  assert.notEqual(digest, cdcChangeDigest('home', 'novadb://1/k', stamp, 'SET', 'w'));
});
