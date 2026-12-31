import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  ClusterClock,
  type ClusterClockOptions,
} from '../src/http/cluster-clock.ts';
import {
  CLUSTER_REPLICATION_CONFLICT_ID_PATTERN,
  CLUSTER_REPLICATION_CONFLICT_QUERY_KEYS,
  CLUSTER_REPLICATION_FILE,
  CLUSTER_REPLICATION_KEY_MAX_LENGTH,
  CLUSTER_REPLICATION_LIST_QUERY_KEYS,
  CLUSTER_REPLICATION_MERGE_BODY_KEYS,
  CLUSTER_REPLICATION_OPTION_KEYS,
  CLUSTER_REPLICATION_RECORD_KEYS,
  CLUSTER_REPLICATION_RESOLVE_BODY_KEYS,
  CLUSTER_REPLICATION_RESOLVE_DECISIONS,
  CLUSTER_REPLICATION_SCHEMA,
  CLUSTER_REPLICATION_SHA256_PATTERN,
  CLUSTER_REPLICATION_TARGET_PATTERN,
  CLUSTER_REPLICATION_WRITE_BODY_KEYS,
  ClusterReplicationLedger,
  DEFAULT_CLUSTER_REPLICATION_CAPACITY,
  DEFAULT_CLUSTER_REPLICATION_CONFLICT_CAPACITY,
  DEFAULT_CLUSTER_REPLICATION_CONFLICT_LIMIT,
  DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT,
  MAX_CLUSTER_REPLICATION_CAPACITY,
  MAX_CLUSTER_REPLICATION_CONFLICT_CAPACITY,
  MAX_CLUSTER_REPLICATION_LIST_LIMIT,
  MAX_CLUSTER_REPLICATION_MERGE_RECORDS,
  MIN_CLUSTER_REPLICATION_CAPACITY,
  MIN_CLUSTER_REPLICATION_CONFLICT_CAPACITY,
  parseClusterReplicationConflictId,
  parseClusterReplicationConflictQuery,
  parseClusterReplicationListQuery,
  parseClusterReplicationMergeBody,
  parseClusterReplicationOptions,
  parseClusterReplicationRecord,
  parseClusterReplicationResolveBody,
  parseClusterReplicationWriteBody,
  type ClusterReplicationLedgerOptions,
  type ClusterReplicationOptions,
  type ClusterReplicationRecord,
} from '../src/http/cluster-replication.ts';

const BASE_MS = Date.parse('2026-12-30T00:00:00.000Z');
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);
const H4 = 'd'.repeat(64);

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

function assertStateFailed(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_CLUSTER_REPLICATION_STATE_FAILED');
    return true;
  });
}

function assertNotFound(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_NOT_FOUND');
    return true;
  });
}

function record(overrides: Record<string, unknown> = {}): ClusterReplicationRecord {
  return {
    target: 'bucket',
    key: 'obj',
    sha256: H1,
    size: 12,
    deleted: false,
    origin: 'node-a',
    stamp: `${BASE_MS}-1-node-a`,
    floor: `${BASE_MS}-0-node-a`,
    ...overrides,
  } as ClusterReplicationRecord;
}

function makeLedger(
  root: string | null,
  nodeId: string,
  options: {
    readonly now?: number | (() => number);
    readonly capacity?: number;
    readonly conflictCapacity?: number;
    readonly replicationNow?: () => number;
    readonly stateFile?: string | null;
  } = {},
): ClusterReplicationLedger {
  const physical = options.now === undefined ? BASE_MS : options.now;
  const nowFn = typeof physical === 'function' ? physical : (): number => physical;
  const clock = new ClusterClock({ nodeId, stateFile: null, now: nowFn });
  const ledgerOptions: ClusterReplicationLedgerOptions = {
    clock,
    stateFile:
      root === null
        ? (options.stateFile ?? null)
        : (options.stateFile ?? join(root, CLUSTER_REPLICATION_FILE)),
    ...(options.capacity === undefined ? {} : { capacity: options.capacity }),
    ...(options.conflictCapacity === undefined
      ? {}
      : { conflictCapacity: options.conflictCapacity }),
    ...(options.replicationNow === undefined ? {} : { now: options.replicationNow }),
  };
  return new ClusterReplicationLedger(ledgerOptions);
}

test('cluster replication parsers enforce closed contracts for options, records, bodies and queries', () => {
  assert.equal(CLUSTER_REPLICATION_FILE, 'cluster-replication.json');
  assert.equal(CLUSTER_REPLICATION_SCHEMA, 1);
  assert.deepEqual([...CLUSTER_REPLICATION_OPTION_KEYS].sort(), [
    'capacity',
    'conflictCapacity',
    'now',
    'stateFile',
  ]);
  assert.deepEqual([...CLUSTER_REPLICATION_WRITE_BODY_KEYS].sort(), [
    'deleted',
    'key',
    'sha256',
    'size',
    'target',
  ]);
  assert.deepEqual([...CLUSTER_REPLICATION_MERGE_BODY_KEYS].sort(), ['peerId', 'records']);
  assert.deepEqual([...CLUSTER_REPLICATION_RECORD_KEYS].sort(), [
    'deleted',
    'floor',
    'key',
    'origin',
    'sha256',
    'size',
    'stamp',
    'target',
  ]);
  assert.deepEqual([...CLUSTER_REPLICATION_LIST_QUERY_KEYS].sort(), ['limit', 'prefix', 'target']);
  assert.deepEqual([...CLUSTER_REPLICATION_CONFLICT_QUERY_KEYS].sort(), ['key', 'limit', 'target']);
  assert.equal(CLUSTER_REPLICATION_CONFLICT_ID_PATTERN.test('c1'), true);
  assert.equal(CLUSTER_REPLICATION_CONFLICT_ID_PATTERN.test('c0'), false);
  assert.equal(CLUSTER_REPLICATION_TARGET_PATTERN.test('bucket'), true);
  assert.equal(CLUSTER_REPLICATION_TARGET_PATTERN.test('-bucket'), false);
  assert.equal(CLUSTER_REPLICATION_SHA256_PATTERN.test(H1), true);
  assert.equal(CLUSTER_REPLICATION_SHA256_PATTERN.test('A'.repeat(64)), false);
  assert.equal(CLUSTER_REPLICATION_KEY_MAX_LENGTH, 1024);

  // Options: undefined and null disable the feature, partial objects resolve defaults.
  assert.equal(parseClusterReplicationOptions(undefined), null);
  assert.equal(parseClusterReplicationOptions(null), null);
  const defaults = {
    stateFile: null,
    capacity: DEFAULT_CLUSTER_REPLICATION_CAPACITY,
    conflictCapacity: DEFAULT_CLUSTER_REPLICATION_CONFLICT_CAPACITY,
    now: null,
  };
  assert.deepEqual(parseClusterReplicationOptions({}), defaults);
  assert.deepEqual(parseClusterReplicationOptions({ stateFile: null, now: null }), defaults);
  const now = (): number => BASE_MS;
  assert.deepEqual(
    parseClusterReplicationOptions({
      stateFile: '/tmp/replication.json',
      capacity: MIN_CLUSTER_REPLICATION_CAPACITY,
      conflictCapacity: MAX_CLUSTER_REPLICATION_CONFLICT_CAPACITY,
      now,
    }),
    {
      stateFile: '/tmp/replication.json',
      capacity: MIN_CLUSTER_REPLICATION_CAPACITY,
      conflictCapacity: MAX_CLUSTER_REPLICATION_CONFLICT_CAPACITY,
      now,
    },
  );
  for (const bad of ['x', 5, []]) {
    expectConfigError(() => parseClusterReplicationOptions(bad), 'clusterReplication');
  }
  expectConfigError(() => parseClusterReplicationOptions({ extra: 1 }), 'clusterReplication.extra');
  for (const stateFile of ['', 5]) {
    expectConfigError(
      () => parseClusterReplicationOptions({ stateFile }),
      'clusterReplication.stateFile',
    );
  }
  for (const capacity of [0, -1, MAX_CLUSTER_REPLICATION_CAPACITY + 1, 1.5, '4']) {
    expectConfigError(
      () => parseClusterReplicationOptions({ capacity }),
      'clusterReplication.capacity',
    );
  }
  for (const conflictCapacity of [0, -1, MAX_CLUSTER_REPLICATION_CONFLICT_CAPACITY + 1, 1.5, '4']) {
    expectConfigError(
      () => parseClusterReplicationOptions({ conflictCapacity }),
      'clusterReplication.conflictCapacity',
    );
  }
  expectConfigError(() => parseClusterReplicationOptions({ now: 'x' }), 'clusterReplication.now');

  // Records: closed fields, identity, stamps, causal order and payload variants.
  const valid = record({});
  const parsedRecord = parseClusterReplicationRecord(valid);
  assert.deepEqual(parsedRecord, valid);
  assert.equal(Object.isFrozen(parsedRecord), true);
  const tombstone = record({ sha256: null, size: 0, deleted: true });
  assert.deepEqual(parseClusterReplicationRecord(tombstone), tombstone);
  const invalidRecords: unknown[] = [
    null,
    [],
    'x',
    { ...valid, extra: 1 },
    { ...valid, target: 'bad target' },
    { ...valid, key: '' },
    { ...valid, key: 'k'.repeat(CLUSTER_REPLICATION_KEY_MAX_LENGTH + 1) },
    { ...valid, key: 'a\\b' },
    { ...valid, origin: 'bad origin' },
    { ...valid, stamp: 5 },
    { ...valid, stamp: 'bad' },
    { ...valid, stamp: `${BASE_MS}-1-node-b` },
    { ...valid, floor: 5 },
    { ...valid, floor: 'bad' },
    { ...valid, floor: `${BASE_MS}-0-node-b` },
    { ...valid, floor: valid.stamp },
    { ...valid, floor: `${BASE_MS}-2-node-a` },
    { ...valid, deleted: 'no' },
    { ...valid, deleted: true },
    { ...valid, sha256: null },
    { ...valid, sha256: 'BAD' },
    { ...valid, size: -1 },
    { ...valid, size: 1.5 },
    { ...valid, size: '5' },
    { ...tombstone, sha256: H1 },
    { ...tombstone, size: 1 },
  ];
  for (const bad of invalidRecords) {
    assertValidation(() => parseClusterReplicationRecord(bad), /record/);
  }

  // Write bodies: put and tombstone variants.
  assert.deepEqual(
    parseClusterReplicationWriteBody({ target: 'bucket', key: 'obj', sha256: H1, size: 0 }),
    { target: 'bucket', key: 'obj', sha256: H1, size: 0, deleted: false },
  );
  assert.deepEqual(
    parseClusterReplicationWriteBody({
      target: 'bucket',
      key: 'obj',
      sha256: H1,
      size: 5,
      deleted: false,
    }),
    { target: 'bucket', key: 'obj', sha256: H1, size: 5, deleted: false },
  );
  assert.deepEqual(parseClusterReplicationWriteBody({ target: 'bucket', key: 'k', deleted: true }), {
    target: 'bucket',
    key: 'k',
    sha256: null,
    size: 0,
    deleted: true,
  });
  assert.deepEqual(
    parseClusterReplicationWriteBody({
      target: 'bucket',
      key: 'k',
      deleted: true,
      sha256: null,
      size: 0,
    }),
    { target: 'bucket', key: 'k', sha256: null, size: 0, deleted: true },
  );
  const invalidWrites: unknown[] = [
    null,
    [],
    { target: 'bucket', key: 'k', sha256: H1, size: 1, extra: 1 },
    { target: 'bad target', key: 'k', sha256: H1, size: 1 },
    { target: 'bucket', key: '', sha256: H1, size: 1 },
    { target: 'bucket', key: 'k', sha256: H1, size: 1, deleted: 'yes' },
    { target: 'bucket', key: 'k', deleted: true, sha256: H1 },
    { target: 'bucket', key: 'k', deleted: true, size: 2 },
    { target: 'bucket', key: 'k', size: 1 },
    { target: 'bucket', key: 'k', sha256: 'bad', size: 1 },
    { target: 'bucket', key: 'k', sha256: H1 },
    { target: 'bucket', key: 'k', sha256: H1, size: -1 },
    { target: 'bucket', key: 'k', sha256: H1, size: 1.5 },
    { target: 'bucket', key: 'k', sha256: H1, size: '1' },
  ];
  for (const bad of invalidWrites) {
    assertValidation(() => parseClusterReplicationWriteBody(bad), /body/);
  }

  // Merge bodies: closed fields, bounded batch and record validation.
  const emptyMerge = parseClusterReplicationMergeBody({ peerId: 'node-b', records: [] });
  assert.deepEqual(emptyMerge, { peerId: 'node-b', records: [] });
  const merged = parseClusterReplicationMergeBody({ peerId: 'node-b', records: [valid, tombstone] });
  assert.equal(merged.records.length, 2);
  assert.deepEqual(merged.records[0], valid);
  const tooMany = Array.from({ length: MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 1 }, () => null);
  const invalidMerges: unknown[] = [
    null,
    [],
    { records: [] },
    { peerId: 'bad peer', records: [] },
    { peerId: 'node-b' },
    { peerId: 'node-b', records: 'x' },
    { peerId: 'node-b', records: [null] },
    { peerId: 'node-b', records: [], extra: 1 },
    { peerId: 'node-b', records: tooMany },
  ];
  for (const bad of invalidMerges) {
    assertValidation(() => parseClusterReplicationMergeBody(bad), /body/);
  }

  // List query contract.
  const listUrl = (query: string): URL =>
    new URL(`http://localhost/cluster/replication/records${query}`);
  assert.deepEqual(parseClusterReplicationListQuery(listUrl('')), {
    target: null,
    prefix: null,
    limit: DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT,
  });
  assert.deepEqual(parseClusterReplicationListQuery(listUrl('?target=bucket&prefix=obj&limit=5')), {
    target: 'bucket',
    prefix: 'obj',
    limit: 5,
  });
  for (const query of [
    '?extra=1',
    '?target=bad%20target',
    '?prefix=',
    `?prefix=${'k'.repeat(CLUSTER_REPLICATION_KEY_MAX_LENGTH + 1)}`,
    '?prefix=a%5Cb',
    '?limit=0',
    '?limit=abc',
    `?limit=${MAX_CLUSTER_REPLICATION_LIST_LIMIT + 1}`,
    '?limit=1.5',
    '?limit=-1',
  ]) {
    assertValidation(() => parseClusterReplicationListQuery(listUrl(query)), /query/);
  }

  // Conflict query contract.
  const conflictUrl = (query: string): URL =>
    new URL(`http://localhost/cluster/replication/conflicts${query}`);
  assert.deepEqual(parseClusterReplicationConflictQuery(conflictUrl('')), {
    target: null,
    key: null,
    limit: DEFAULT_CLUSTER_REPLICATION_CONFLICT_LIMIT,
  });
  assert.deepEqual(
    parseClusterReplicationConflictQuery(conflictUrl('?target=bucket&key=obj&limit=7')),
    { target: 'bucket', key: 'obj', limit: 7 },
  );
  for (const query of [
    '?extra=1',
    '?target=bad%20target',
    '?key=',
    `?key=${'k'.repeat(CLUSTER_REPLICATION_KEY_MAX_LENGTH + 1)}`,
    '?key=a%5Cb',
    '?limit=0',
    `?limit=${MAX_CLUSTER_REPLICATION_LIST_LIMIT + 1}`,
  ]) {
    assertValidation(() => parseClusterReplicationConflictQuery(conflictUrl(query)), /query/);
  }
});

test('cluster replication ledger resolves causal, concurrent and duplicate versions deterministically', () => {
  const replicateNow = (): number => BASE_MS + 5;
  const ledgerA = makeLedger(null, 'node-a', { replicationNow: replicateNow });

  // Local writes stamp monotonically and causally overwrite the previous version.
  const first = ledgerA.write({
    target: 'bucket',
    key: 'obj',
    sha256: H1,
    size: 12,
    deleted: false,
  });
  assert.equal(first.conflict, null);
  assert.equal(first.records, 1);
  assert.equal(first.conflicts, 0);
  assert.deepEqual(first.record, {
    target: 'bucket',
    key: 'obj',
    sha256: H1,
    size: 12,
    deleted: false,
    origin: 'node-a',
    stamp: `${BASE_MS}-1-node-a`,
    floor: `${BASE_MS}-0-node-a`,
  });
  const second = ledgerA.write({
    target: 'bucket',
    key: 'obj',
    sha256: H2,
    size: 20,
    deleted: false,
  });
  assert.equal(second.conflict, null);
  assert.equal(second.records, 1);
  assert.equal(second.record.stamp, `${BASE_MS}-2-node-a`);
  assert.equal(second.record.floor, `${BASE_MS}-1-node-a`);

  // Merging the superseded version is a silent causal loss.
  const stale = ledgerA.merge({ peerId: 'node-b', records: [first.record] });
  assert.deepEqual(stale, {
    peerId: 'node-b',
    accepted: 1,
    applied: 0,
    unchanged: 1,
    conflicts: [],
    records: 1,
    totalConflicts: 0,
  });

  // Merging a new remote key applies it and folds its stamp into the clock.
  const remoteGone = record({
    key: 'gone',
    sha256: null,
    size: 0,
    deleted: true,
    origin: 'node-b',
    stamp: `${BASE_MS}-5-node-b`,
    floor: `${BASE_MS}-4-node-b`,
  });
  const appliedGone = ledgerA.merge({ peerId: 'node-b', records: [remoteGone] });
  assert.equal(appliedGone.applied, 1);
  assert.equal(appliedGone.records, 2);
  const clockObserver = makeLedger(null, 'node-a', { replicationNow: replicateNow });
  clockObserver.merge({ peerId: 'node-b', records: [remoteGone] });
  const observedTick = clockObserver.write({
    target: 'bucket',
    key: 'tick',
    sha256: H1,
    size: 1,
    deleted: false,
  });
  assert.equal(observedTick.record.floor, `${BASE_MS}-6-node-a`);
  assert.equal(observedTick.record.stamp, `${BASE_MS}-7-node-a`);
  assert.deepEqual(ledgerA.merge({ peerId: 'node-b', records: [remoteGone] }), {
    peerId: 'node-b',
    accepted: 1,
    applied: 0,
    unchanged: 1,
    conflicts: [],
    records: 2,
    totalConflicts: 0,
  });
  // A batch already behind the local clock merges without advancing it.
  const slowA = record({
    target: 'alpha',
    key: 'a',
    origin: 'node-c',
    stamp: `${BASE_MS}-1-node-c`,
    floor: `${BASE_MS}-0-node-c`,
    size: 1,
  });
  const slowB = record({
    target: 'alpha',
    key: 'b',
    origin: 'node-c',
    sha256: H2,
    stamp: `${BASE_MS}-2-node-c`,
    floor: `${BASE_MS}-1-node-c`,
    size: 2,
  });
  const batch = ledgerA.merge({ peerId: 'node-c', records: [slowA, slowB] });
  assert.equal(batch.accepted, 2);
  assert.equal(batch.applied, 2);
  assert.equal(batch.records, 4);

  // Listing, filtering and export are sorted by identity and bounded by the limit.
  const all = ledgerA.list({ target: null, prefix: null, limit: DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT });
  assert.equal(all.total, 4);
  assert.deepEqual(
    all.records.map((entry) => `${entry.target}/${entry.key}`),
    ['alpha/a', 'alpha/b', 'bucket/gone', 'bucket/obj'],
  );
  const filtered = ledgerA.list({ target: 'bucket', prefix: null, limit: 100 });
  assert.equal(filtered.total, 2);
  assert.deepEqual(
    filtered.records.map((entry) => entry.key),
    ['gone', 'obj'],
  );
  const prefixed = ledgerA.list({ target: null, prefix: 'o', limit: 100 });
  assert.equal(prefixed.total, 1);
  assert.equal(prefixed.records[0]!.key, 'obj');
  const limited = ledgerA.list({ target: null, prefix: null, limit: 2 });
  assert.equal(limited.total, 4);
  assert.equal(limited.records.length, 2);
  const emptyList = ledgerA.list({ target: 'missing', prefix: null, limit: 10 });
  assert.equal(emptyList.total, 0);
  const exported = ledgerA.export();
  assert.equal(exported.nodeId, 'node-a');
  assert.deepEqual(exported.records, all.records);

  // Concurrent differing payloads: deterministic stamp winner and a recorded conflict.
  const ledgerC = makeLedger(null, 'node-c', { replicationNow: replicateNow });
  const ledgerD = makeLedger(null, 'node-d', { replicationNow: replicateNow });
  const recordC = ledgerC.write({
    target: 'bucket',
    key: 'shared',
    sha256: H1,
    size: 1,
    deleted: false,
  }).record;
  const recordD = ledgerD.write({
    target: 'bucket',
    key: 'shared',
    sha256: H2,
    size: 2,
    deleted: false,
  }).record;
  assert.equal(recordC.stamp, `${BASE_MS}-1-node-c`);
  assert.equal(recordD.stamp, `${BASE_MS}-1-node-d`);
  const loserMerge = ledgerD.merge({ peerId: 'node-c', records: [recordC] });
  assert.deepEqual(loserMerge, {
    peerId: 'node-c',
    accepted: 1,
    applied: 0,
    unchanged: 1,
    conflicts: ['c1'],
    records: 1,
    totalConflicts: 1,
  });
  assert.deepEqual(ledgerD.conflicts({ target: null, key: null, limit: 100 }), {
    conflicts: [
      {
        id: 'c1',
        target: 'bucket',
        key: 'shared',
        winner: {
          origin: 'node-d',
          stamp: `${BASE_MS}-1-node-d`,
          sha256: H2,
          size: 2,
          deleted: false,
        },
        loser: {
          origin: 'node-c',
          stamp: `${BASE_MS}-1-node-c`,
          sha256: H1,
          size: 1,
          deleted: false,
        },
        rule: 'stamp',
        at: new Date(BASE_MS + 5).toISOString(),
      },
    ],
    total: 1,
  });
  const dedup = ledgerD.merge({ peerId: 'node-c', records: [recordC] });
  assert.deepEqual(dedup.conflicts, []);
  assert.equal(dedup.unchanged, 1);
  assert.equal(dedup.totalConflicts, 1);
  const winnerMerge = ledgerC.merge({ peerId: 'node-d', records: [recordD] });
  assert.deepEqual(winnerMerge, {
    peerId: 'node-d',
    accepted: 1,
    applied: 1,
    unchanged: 0,
    conflicts: ['c1'],
    records: 1,
    totalConflicts: 1,
  });
  assert.deepEqual(ledgerC.export().records, ledgerD.export().records);
  const convergedAgain = ledgerC.merge({ peerId: 'node-d', records: [recordD] });
  assert.deepEqual(convergedAgain, {
    peerId: 'node-d',
    accepted: 1,
    applied: 0,
    unchanged: 1,
    conflicts: [],
    records: 1,
    totalConflicts: 1,
  });
  const loserBack = ledgerC.merge({ peerId: 'node-c', records: [recordC] });
  assert.equal(loserBack.applied, 0);
  assert.deepEqual(loserBack.conflicts, []);
  assert.equal(loserBack.totalConflicts, 1);

  // Concurrent identical payloads converge on the newer metadata without a conflict.
  const ledgerE = makeLedger(null, 'node-e', { replicationNow: replicateNow });
  const ledgerF = makeLedger(null, 'node-f', { replicationNow: replicateNow });
  const recordE = ledgerE.write({
    target: 'bucket',
    key: 'same',
    sha256: H1,
    size: 7,
    deleted: false,
  }).record;
  const recordF = ledgerF.write({
    target: 'bucket',
    key: 'same',
    sha256: H1,
    size: 7,
    deleted: false,
  }).record;
  const eMergesF = ledgerE.merge({ peerId: 'node-f', records: [recordF] });
  assert.equal(eMergesF.applied, 1);
  assert.deepEqual(eMergesF.conflicts, []);
  assert.equal(eMergesF.totalConflicts, 0);
  const fMergesE = ledgerF.merge({ peerId: 'node-e', records: [recordE] });
  assert.equal(fMergesE.applied, 0);
  assert.equal(fMergesE.unchanged, 1);
  assert.deepEqual(fMergesE.conflicts, []);
  assert.deepEqual(ledgerE.export().records, ledgerF.export().records);
  assert.equal(ledgerE.export().records[0]!.origin, 'node-f');

  // Identical payload and stamp converge by floor deterministically in both directions.
  const highFloor = record({
    key: 'dup',
    sha256: H1,
    size: 3,
    origin: 'node-g',
    stamp: `${BASE_MS}-5-node-g`,
    floor: `${BASE_MS}-4-node-g`,
  });
  const lowFloor = record({
    key: 'dup',
    sha256: H1,
    size: 3,
    origin: 'node-g',
    stamp: `${BASE_MS}-5-node-g`,
    floor: `${BASE_MS}-3-node-g`,
  });
  const ledgerG1 = makeLedger(null, 'node-g', { replicationNow: replicateNow });
  const g1 = ledgerG1.merge({ peerId: 'node-g', records: [lowFloor, highFloor] });
  assert.equal(g1.applied, 2);
  assert.equal(ledgerG1.export().records[0]!.floor, `${BASE_MS}-4-node-g`);
  const ledgerG2 = makeLedger(null, 'node-g', { replicationNow: replicateNow });
  const g2 = ledgerG2.merge({ peerId: 'node-g', records: [highFloor, lowFloor] });
  assert.equal(g2.applied, 1);
  assert.equal(ledgerG2.export().records[0]!.floor, `${BASE_MS}-4-node-g`);
  assert.deepEqual(ledgerG1.export().records, ledgerG2.export().records);

  // A corrupted pair that reuses one stamp resolves by payload digest.
  const digestA = record({
    key: 'dig',
    sha256: H1,
    size: 5,
    origin: 'node-h',
    stamp: `${BASE_MS}-10-node-h`,
    floor: `${BASE_MS}-9-node-h`,
  });
  const digestB = record({
    key: 'dig',
    sha256: H2,
    size: 5,
    origin: 'node-h',
    stamp: `${BASE_MS}-10-node-h`,
    floor: `${BASE_MS}-9-node-h`,
  });
  const digestSize = record({
    key: 'dig',
    sha256: H1,
    size: 6,
    origin: 'node-h',
    stamp: `${BASE_MS}-10-node-h`,
    floor: `${BASE_MS}-9-node-h`,
  });
  const ledgerH1 = makeLedger(null, 'node-h', { replicationNow: replicateNow });
  const h1 = ledgerH1.merge({ peerId: 'node-h', records: [digestA, digestB] });
  assert.equal(h1.applied, 2);
  assert.deepEqual(h1.conflicts, ['c1']);
  const conflictH = ledgerH1.conflicts({ target: null, key: null, limit: 10 });
  assert.equal(conflictH.conflicts[0]!.rule, 'digest');
  assert.equal(conflictH.conflicts[0]!.winner.sha256, H2);
  const ledgerH2 = makeLedger(null, 'node-h', { replicationNow: replicateNow });
  const h2 = ledgerH2.merge({ peerId: 'node-h', records: [digestB, digestA] });
  assert.equal(h2.applied, 1);
  assert.equal(ledgerH2.conflicts({ target: null, key: null, limit: 10 }).conflicts[0]!.winner.sha256, H2);
  assert.deepEqual(ledgerH1.export().records, ledgerH2.export().records);
  const ledgerH3 = makeLedger(null, 'node-h', { replicationNow: replicateNow });
  const h3 = ledgerH3.merge({ peerId: 'node-h', records: [digestA, digestSize] });
  assert.equal(h3.applied, 2);
  assert.equal(ledgerH3.export().records[0]!.size, 6);
  assert.equal(ledgerH3.conflicts({ target: null, key: null, limit: 10 }).conflicts[0]!.rule, 'digest');
  const ledgerH4 = makeLedger(null, 'node-h', { replicationNow: replicateNow });
  const h4 = ledgerH4.merge({ peerId: 'node-h', records: [digestSize, digestA] });
  assert.equal(h4.applied, 1);
  assert.equal(ledgerH4.export().records[0]!.size, 6);

  // Tombstone payloads use the empty digest in digest tie-breaks and signatures.
  const putJ = record({
    key: 'del',
    sha256: H1,
    size: 2,
    origin: 'node-j',
    stamp: `${BASE_MS}-20-node-j`,
    floor: `${BASE_MS}-19-node-j`,
  });
  const tombJ = record({
    key: 'del',
    sha256: null,
    size: 0,
    deleted: true,
    origin: 'node-j',
    stamp: `${BASE_MS}-20-node-j`,
    floor: `${BASE_MS}-19-node-j`,
  });
  const ledgerJ1 = makeLedger(null, 'node-j', { replicationNow: replicateNow });
  const j1 = ledgerJ1.merge({ peerId: 'node-j', records: [putJ, tombJ] });
  assert.equal(j1.applied, 1);
  assert.deepEqual(j1.conflicts, ['c1']);
  const conflictJ = ledgerJ1.conflicts({ target: null, key: null, limit: 10 }).conflicts[0]!;
  assert.equal(conflictJ.rule, 'digest');
  assert.equal(conflictJ.winner.deleted, false);
  assert.equal(conflictJ.loser.deleted, true);
  const ledgerJ2 = makeLedger(null, 'node-j', { replicationNow: replicateNow });
  const j2 = ledgerJ2.merge({ peerId: 'node-j', records: [tombJ, putJ] });
  assert.equal(j2.applied, 2);
  assert.equal(ledgerJ2.export().records[0]!.deleted, false);

  // A newer tombstone from another node wins a stamp conflict and dedups re-merges.
  const ledgerZ = makeLedger(null, 'node-a', { replicationNow: replicateNow });
  const putZ = ledgerZ.write({
    target: 'bucket',
    key: 'del',
    sha256: H1,
    size: 1,
    deleted: false,
  }).record;
  const tombZ = record({
    key: 'del',
    sha256: null,
    size: 0,
    deleted: true,
    origin: 'node-z',
    stamp: `${BASE_MS}-30-node-z`,
    floor: `${BASE_MS}-0-node-z`,
  });
  const zMerge = ledgerZ.merge({ peerId: 'node-z', records: [tombZ] });
  assert.equal(zMerge.applied, 1);
  assert.deepEqual(zMerge.conflicts, ['c1']);
  assert.equal(ledgerZ.export().records[0]!.deleted, true);
  const putBack = ledgerZ.merge({ peerId: 'node-a', records: [putZ] });
  assert.equal(putBack.applied, 0);
  assert.deepEqual(putBack.conflicts, []);
  assert.equal(putBack.totalConflicts, 1);

  // Tombstone writes are stored with a null digest and zero size.
  const tombWrite = ledgerZ.write({
    target: 'bucket',
    key: 'tomb',
    sha256: null,
    size: 0,
    deleted: true,
  });
  assert.equal(tombWrite.record.sha256, null);
  assert.equal(tombWrite.record.size, 0);
  assert.equal(tombWrite.record.deleted, true);

  // Capacity evicts the oldest stamp first; ties break by target and then key.
  const ledgerV = makeLedger(null, 'node-v', {
    capacity: 2,
    replicationNow: replicateNow,
  });
  for (const key of ['k1', 'k2', 'k3']) {
    ledgerV.write({ target: 'bucket', key, sha256: H1, size: 1, deleted: false });
  }
  assert.deepEqual(
    ledgerV.export().records.map((entry) => entry.key),
    ['k2', 'k3'],
  );
  const tieRecord = (target: string, key: string): ClusterReplicationRecord =>
    record({
      target,
      key,
      sha256: H1,
      size: 1,
      origin: 'node-t',
      stamp: `${BASE_MS}-50-node-t`,
      floor: `${BASE_MS}-0-node-t`,
    });
  const ledgerT = makeLedger(null, 'node-t', {
    capacity: 1,
    replicationNow: replicateNow,
  });
  const tMerge = ledgerT.merge({
    peerId: 'node-t',
    records: [tieRecord('b', 'k'), tieRecord('a', 'k'), tieRecord('c', 'k')],
  });
  assert.equal(tMerge.applied, 3);
  assert.equal(ledgerT.export().records[0]!.target, 'c');
  const ledgerK = makeLedger(null, 'node-t', {
    capacity: 1,
    replicationNow: replicateNow,
  });
  ledgerK.merge({
    peerId: 'node-t',
    records: [
      tieRecord('same', 'k2'),
      tieRecord('same', 'k1'),
      tieRecord('same', 'k3'),
    ],
  });
  assert.equal(ledgerK.export().records[0]!.key, 'k3');

  // Conflict capacity evicts the oldest conflict identifier.
  const ledgerW = makeLedger(null, 'node-w', {
    conflictCapacity: 1,
    replicationNow: replicateNow,
  });
  ledgerW.write({ target: 'bucket', key: 'k1', sha256: H2, size: 1, deleted: false });
  ledgerW.write({ target: 'bucket', key: 'k2', sha256: H2, size: 1, deleted: false });
  const rx1 = record({
    key: 'k1',
    sha256: H1,
    size: 1,
    origin: 'node-x',
    stamp: `${BASE_MS}-5-node-x`,
    floor: `${BASE_MS}-0-node-x`,
  });
  const rx2 = record({
    key: 'k2',
    sha256: H1,
    size: 1,
    origin: 'node-x',
    stamp: `${BASE_MS}-6-node-x`,
    floor: `${BASE_MS}-0-node-x`,
  });
  const w1 = ledgerW.merge({ peerId: 'node-x', records: [rx1] });
  assert.deepEqual(w1.conflicts, ['c1']);
  const w2 = ledgerW.merge({ peerId: 'node-x', records: [rx2] });
  assert.deepEqual(w2.conflicts, ['c2']);
  const wConflicts = ledgerW.conflicts({ target: null, key: null, limit: 10 });
  assert.equal(wConflicts.total, 1);
  assert.equal(wConflicts.conflicts[0]!.id, 'c2');
  const wFiltered = ledgerW.conflicts({ target: 'bucket', key: 'k2', limit: 10 });
  assert.equal(wFiltered.total, 1);
  const wMissTarget = ledgerW.conflicts({ target: 'other', key: null, limit: 10 });
  assert.equal(wMissTarget.total, 0);
  const wMissKey = ledgerW.conflicts({ target: null, key: 'other', limit: 10 });
  assert.equal(wMissKey.total, 0);

  // Identity ordering compares both directions for keys and namespaces.
  const orderedKeys = (
    entries: readonly ClusterReplicationRecord[],
  ): ClusterReplicationLedger => {
    const ledger = makeLedger(null, 'node-o', { replicationNow: replicateNow });
    ledger.merge({ peerId: 'node-o', records: entries });
    return ledger;
  };
  const keyAsc = orderedKeys([
    record({ target: 'bucket', key: 'a', origin: 'node-o', stamp: `${BASE_MS}-1-node-o`, floor: `${BASE_MS}-0-node-o` }),
    record({ target: 'bucket', key: 'b', origin: 'node-o', stamp: `${BASE_MS}-2-node-o`, floor: `${BASE_MS}-1-node-o` }),
  ]);
  assert.deepEqual(
    keyAsc.export().records.map((entry) => entry.key),
    ['a', 'b'],
  );
  const keyDesc = orderedKeys([
    record({ target: 'bucket', key: 'b', origin: 'node-o', stamp: `${BASE_MS}-2-node-o`, floor: `${BASE_MS}-1-node-o` }),
    record({ target: 'bucket', key: 'a', origin: 'node-o', stamp: `${BASE_MS}-1-node-o`, floor: `${BASE_MS}-0-node-o` }),
  ]);
  assert.deepEqual(
    keyDesc.export().records.map((entry) => entry.key),
    ['a', 'b'],
  );
  const targetAsc = orderedKeys([
    record({ target: 'alpha', key: 'k', origin: 'node-o', stamp: `${BASE_MS}-1-node-o`, floor: `${BASE_MS}-0-node-o` }),
    record({ target: 'beta', key: 'k', origin: 'node-o', stamp: `${BASE_MS}-2-node-o`, floor: `${BASE_MS}-1-node-o` }),
  ]);
  assert.deepEqual(
    targetAsc.export().records.map((entry) => entry.target),
    ['alpha', 'beta'],
  );
  const targetDesc = orderedKeys([
    record({ target: 'beta', key: 'k', origin: 'node-o', stamp: `${BASE_MS}-2-node-o`, floor: `${BASE_MS}-1-node-o` }),
    record({ target: 'alpha', key: 'k', origin: 'node-o', stamp: `${BASE_MS}-1-node-o`, floor: `${BASE_MS}-0-node-o` }),
  ]);
  assert.deepEqual(
    targetDesc.export().records.map((entry) => entry.target),
    ['alpha', 'beta'],
  );
});

test('cluster replication ledger persists, validates documents and keeps failed writes atomic', () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-replication-'));
  try {
    const stateFile = join(root, 'nested', CLUSTER_REPLICATION_FILE);
    const ledger = makeLedger(null, 'node-p', {
      stateFile,
      capacity: 4,
      conflictCapacity: 2,
      replicationNow: (): number => BASE_MS + 5,
    });
    const local = ledger.write({
      target: 'bucket',
      key: 'p1',
      sha256: H1,
      size: 9,
      deleted: false,
    });
    assert.equal(local.records, 1);
    const firstDoc = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(firstDoc['schema'], CLUSTER_REPLICATION_SCHEMA);
    assert.equal(firstDoc['nodeId'], 'node-p');
    assert.equal(firstDoc['nextConflictSeq'], 1);
    assert.deepEqual(firstDoc['records'], [{ ...local.record, revision: 1 }]);
    assert.deepEqual(firstDoc['conflicts'], []);

    const remoteQ = record({
      key: 'p1',
      sha256: H2,
      size: 4,
      origin: 'node-q',
      stamp: `${BASE_MS}-9-node-q`,
      floor: `${BASE_MS}-0-node-q`,
    });
    const merged = ledger.merge({ peerId: 'node-q', records: [remoteQ] });
    assert.equal(merged.applied, 1);
    assert.deepEqual(merged.conflicts, ['c1']);
    const secondDoc = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(secondDoc['nextConflictSeq'], 2);
    assert.deepEqual(secondDoc['records'], [{ ...remoteQ, revision: 2 }]);
    const persistedConflicts = secondDoc['conflicts'] as Record<string, unknown>[];
    assert.equal(persistedConflicts.length, 1);
    assert.equal(persistedConflicts[0]!['id'], 'c1');
    assert.equal(persistedConflicts[0]!['rule'], 'stamp');
    assert.equal(persistedConflicts[0]!['at'], new Date(BASE_MS + 5).toISOString());

    // Reload restores the register, the conflict log and the next conflict sequence.
    const reloadRoot = join(root, 'reload');
    mkdirSync(reloadRoot, { recursive: true });
    const reloadFile = join(reloadRoot, CLUSTER_REPLICATION_FILE);
    writeFileSync(reloadFile, readFileSync(stateFile, 'utf8'));
    const reloaded = makeLedger(null, 'node-p', {
      stateFile: reloadFile,
      capacity: 4,
      conflictCapacity: 2,
      replicationNow: (): number => BASE_MS + 6,
    });
    assert.deepEqual(reloaded.export(), ledger.export());
    assert.deepEqual(
      reloaded.conflicts({ target: null, key: null, limit: 10 }),
      ledger.conflicts({ target: null, key: null, limit: 10 }),
    );
    const remoteR = record({
      key: 'p1',
      sha256: H3,
      size: 3,
      origin: 'node-r',
      stamp: `${BASE_MS}-20-node-r`,
      floor: `${BASE_MS}-0-node-r`,
    });
    const nextConflict = reloaded.merge({ peerId: 'node-r', records: [remoteR] });
    assert.deepEqual(nextConflict.conflicts, ['c2']);
    assert.equal(nextConflict.totalConflicts, 2);
    const reloadedAgain = makeLedger(null, 'node-p', {
      stateFile: reloadFile,
      capacity: 4,
      conflictCapacity: 2,
      replicationNow: (): number => BASE_MS + 7,
    });
    const listedConflicts = reloadedAgain.conflicts({ target: null, key: null, limit: 10 });
    assert.deepEqual(
      listedConflicts.conflicts.map((conflict) => conflict.id),
      ['c2', 'c1'],
    );
    assert.equal(listedConflicts.total, 2);
    assert.equal(reloadedAgain.export().records[0]!.sha256, H3);

    // Document loading ignores every malformed, foreign or out-of-bounds shape.
    const documentRecord = record({});
    const documentVersion = {
      origin: 'node-p',
      stamp: `${BASE_MS}-2-node-p`,
      sha256: H2,
      size: 5,
      deleted: false,
    };
    const documentLoser = {
      origin: 'node-q',
      stamp: `${BASE_MS}-1-node-q`,
      sha256: H1,
      size: 4,
      deleted: false,
    };
    const conflictOne = {
      id: 'c1',
      target: 'bucket',
      key: 'obj',
      winner: documentVersion,
      loser: documentLoser,
      rule: 'stamp',
      at: new Date(BASE_MS).toISOString(),
    };
    const conflictTwo = {
      ...conflictOne,
      id: 'c2',
      winner: { ...documentVersion, stamp: `${BASE_MS}-3-node-p` },
    };
    const baseDoc = {
      schema: CLUSTER_REPLICATION_SCHEMA,
      nodeId: 'node-p',
      nextConflictSeq: 3,
      records: [documentRecord],
      conflicts: [conflictOne],
    };
    const matrixRoot = join(root, 'matrix');
    mkdirSync(matrixRoot, { recursive: true });
    const matrixFile = join(matrixRoot, CLUSTER_REPLICATION_FILE);
    const loadMatrix = (): ClusterReplicationLedger =>
      makeLedger(null, 'node-p', {
        stateFile: matrixFile,
        capacity: 1,
        conflictCapacity: 1,
      });
    writeFileSync(matrixFile, JSON.stringify(baseDoc));
    const loadedBase = loadMatrix();
    assert.equal(loadedBase.list({ target: null, prefix: null, limit: 10 }).total, 1);
    assert.equal(loadedBase.conflicts({ target: null, key: null, limit: 10 }).total, 1);

    writeFileSync(
      matrixFile,
      JSON.stringify({
        ...baseDoc,
        conflicts: [
          {
            ...conflictOne,
            winner: {
              origin: 'node-p',
              stamp: `${BASE_MS}-2-node-p`,
              sha256: null,
              size: 0,
              deleted: true,
            },
          },
        ],
      }),
    );
    const loadedTombstoneConflict = loadMatrix();
    assert.equal(loadedTombstoneConflict.conflicts({ target: null, key: null, limit: 10 }).total, 1);
    const tombstoneWinner = loadedTombstoneConflict
      .conflicts({ target: null, key: null, limit: 10 })
      .conflicts[0]!;
    assert.equal(tombstoneWinner.winner.deleted, true);

    writeFileSync(
      matrixFile,
      JSON.stringify({
        ...baseDoc,
        nextConflictSeq: 4,
        conflicts: [conflictTwo, conflictOne],
      }),
    );
    const loadedOutOfOrder = makeLedger(null, 'node-p', {
      stateFile: matrixFile,
      capacity: 1,
      conflictCapacity: 2,
    });
    assert.deepEqual(
      loadedOutOfOrder.conflicts({ target: null, key: null, limit: 10 }).conflicts.map(
        (conflict) => conflict.id,
      ),
      ['c2', 'c1'],
    );

    const malformedDocs: unknown[] = [
      'not json',
      '[]',
      { ...baseDoc, schema: 2 },
      { ...baseDoc, nodeId: 'other' },
      { ...baseDoc, nextConflictSeq: 0 },
      { ...baseDoc, nextConflictSeq: 1.5 },
      { ...baseDoc, nextConflictSeq: '3' },
      { ...baseDoc, records: 'x' },
      { ...baseDoc, records: [documentRecord, { ...documentRecord, key: 'other' }] },
      { ...baseDoc, records: [{ ...documentRecord, extra: 1 }] },
      { ...baseDoc, records: [documentRecord, documentRecord] },
      { ...baseDoc, conflicts: {} },
      { ...baseDoc, conflicts: [conflictOne, conflictTwo] },
      { ...baseDoc, conflicts: [null] },
      { ...baseDoc, conflicts: [{ ...conflictOne, id: 'x' }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, id: 'c3' }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, target: 'bad target' }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, key: '' }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, winner: 5 }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, winner: { ...documentVersion, origin: 'bad origin' } }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, winner: { ...documentVersion, stamp: 5 } }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, winner: { ...documentVersion, stamp: 'bad' } }] },
      {
        ...baseDoc,
        conflicts: [
          {
            ...conflictOne,
            winner: { ...documentVersion, stamp: `${BASE_MS}-2-node-q` },
          },
        ],
      },
      {
        ...baseDoc,
        conflicts: [{ ...conflictOne, winner: { ...documentVersion, deleted: 'no' } }],
      },
      {
        ...baseDoc,
        conflicts: [
          {
            ...conflictOne,
            winner: { ...documentVersion, sha256: H1, size: 0, deleted: true },
          },
        ],
      },
      {
        ...baseDoc,
        conflicts: [
          {
            ...conflictOne,
            winner: { ...documentVersion, sha256: null, size: 0, deleted: true, stamp: `${BASE_MS}-2-node-p`, origin: 'node-p' },
          },
          conflictTwo,
        ],
      },
      {
        ...baseDoc,
        conflicts: [
          {
            ...conflictOne,
            winner: { ...documentVersion, sha256: null, size: 1, deleted: true },
          },
        ],
      },
      {
        ...baseDoc,
        conflicts: [{ ...conflictOne, winner: { ...documentVersion, sha256: 'BAD' } }],
      },
      {
        ...baseDoc,
        conflicts: [{ ...conflictOne, winner: { ...documentVersion, size: -1 } }],
      },
      { ...baseDoc, conflicts: [{ ...conflictOne, winner: { ...documentVersion, origin: 5 } }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, winner: { ...documentVersion, sha256: null } }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, winner: { ...documentVersion, size: '5' } }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, id: 5 }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, loser: null }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, rule: 'later' }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, at: 5 }] },
      { ...baseDoc, conflicts: [{ ...conflictOne, at: 'not-a-date' }] },
      {
        ...baseDoc,
        conflicts: [conflictOne, { ...conflictOne, winner: { ...documentVersion, sha256: H3 } }],
      },
    ];
    for (const bad of malformedDocs) {
      writeFileSync(matrixFile, typeof bad === 'string' ? bad : JSON.stringify(bad));
      const empty = loadMatrix();
      assert.equal(empty.list({ target: null, prefix: null, limit: 10 }).total, 0);
      assert.equal(empty.conflicts({ target: null, key: null, limit: 10 }).total, 0);
    }
    const wideMatrix = (): ClusterReplicationLedger =>
      makeLedger(null, 'node-p', {
        stateFile: matrixFile,
        capacity: 2,
        conflictCapacity: 2,
      });
    for (const bad of [
      { ...baseDoc, records: [documentRecord, documentRecord] },
      {
        ...baseDoc,
        conflicts: [conflictOne, { ...conflictOne, winner: { ...documentVersion, sha256: H3 } }],
      },
    ]) {
      writeFileSync(matrixFile, JSON.stringify(bad));
      const ignored = wideMatrix();
      assert.equal(ignored.list({ target: null, prefix: null, limit: 10 }).total, 0);
      assert.equal(ignored.conflicts({ target: null, key: null, limit: 10 }).total, 0);
    }

    // A failed persistence leaves memory untouched and removes the temporary file.
    const failRoot = join(root, 'fail');
    mkdirSync(failRoot, { recursive: true });
    const blockedPath = join(failRoot, CLUSTER_REPLICATION_FILE);
    mkdirSync(blockedPath);
    const failing = makeLedger(null, 'node-p', { stateFile: blockedPath });
    assertStateFailed(() =>
      failing.write({ target: 'bucket', key: 'obj', sha256: H1, size: 1, deleted: false }),
    );
    assert.equal(failing.list({ target: null, prefix: null, limit: 10 }).total, 0);
    assert.deepEqual(readdirSync(failRoot), [CLUSTER_REPLICATION_FILE]);
    rmSync(blockedPath, { recursive: true });
    const temporaryName = `${CLUSTER_REPLICATION_FILE}.${process.pid}.2.tmp`;
    mkdirSync(join(failRoot, temporaryName));
    assertStateFailed(() =>
      failing.write({ target: 'bucket', key: 'obj', sha256: H1, size: 1, deleted: false }),
    );
    assert.deepEqual(readdirSync(failRoot), [temporaryName]);
    rmSync(join(failRoot, temporaryName), { recursive: true });
    const recovered = failing.write({
      target: 'bucket',
      key: 'obj',
      sha256: H1,
      size: 1,
      deleted: false,
    });
    assert.equal(recovered.records, 1);

    const failMergeRoot = join(root, 'fail-merge');
    mkdirSync(failMergeRoot, { recursive: true });
    const blockedMergePath = join(failMergeRoot, CLUSTER_REPLICATION_FILE);
    mkdirSync(blockedMergePath);
    const failingMerge = makeLedger(null, 'node-p', { stateFile: blockedMergePath });
    assertStateFailed(() =>
      failingMerge.merge({ peerId: 'node-q', records: [remoteQ] }),
    );
    assert.equal(failingMerge.list({ target: null, prefix: null, limit: 10 }).total, 0);

    // An invalid conflict clock fails before any state changes.
    let tick = Number.NaN;
    const badClock = makeLedger(null, 'node-p', { replicationNow: (): number => tick });
    badClock.write({ target: 'bucket', key: 'obj', sha256: H1, size: 1, deleted: false });
    const conflicting = record({
      key: 'obj',
      sha256: H2,
      size: 2,
      origin: 'node-q',
      stamp: `${BASE_MS}-5-node-q`,
      floor: `${BASE_MS}-0-node-q`,
    });
    assertValidation(() => badClock.merge({ peerId: 'node-q', records: [conflicting] }), /clock/);
    assert.equal(badClock.conflicts({ target: null, key: null, limit: 10 }).total, 0);
    tick = -1;
    assertValidation(() => badClock.merge({ peerId: 'node-q', records: [conflicting] }), /clock/);
    tick = BASE_MS + 7;
    const resolved = badClock.merge({ peerId: 'node-q', records: [conflicting] });
    assert.deepEqual(resolved.conflicts, ['c1']);
    const resolvedConflict = badClock.conflicts({ target: null, key: null, limit: 10 }).conflicts[0]!;
    assert.equal(resolvedConflict.at, new Date(BASE_MS + 7).toISOString());

    // Writing a key already covered by a loaded future stamp reports the winner.
    const futureRoot = join(root, 'future');
    mkdirSync(futureRoot, { recursive: true });
    const futureFile = join(futureRoot, CLUSTER_REPLICATION_FILE);
    const futureRecord = record({
      key: 'future',
      sha256: H1,
      size: 1,
      origin: 'node-z',
      stamp: `${BASE_MS + 10_000}-1-node-z`,
      floor: `${BASE_MS}-0-node-z`,
    });
    writeFileSync(
      futureFile,
      JSON.stringify({
        schema: CLUSTER_REPLICATION_SCHEMA,
        nodeId: 'node-f',
        nextConflictSeq: 1,
        records: [futureRecord],
        conflicts: [],
      }),
    );
    const futureLedger = makeLedger(null, 'node-f', {
      stateFile: futureFile,
      capacity: 1,
      replicationNow: (): number => BASE_MS + 5,
    });
    const conflictWrite = futureLedger.write({
      target: 'bucket',
      key: 'future',
      sha256: H2,
      size: 2,
      deleted: false,
    });
    assert.equal(conflictWrite.record.origin, 'node-z');
    assert.equal(conflictWrite.conflict?.id, 'c1');
    assert.equal(conflictWrite.conflicts, 1);

    const evictRoot = join(root, 'evict-write');
    mkdirSync(evictRoot, { recursive: true });
    const evictFile = join(evictRoot, CLUSTER_REPLICATION_FILE);
    writeFileSync(
      evictFile,
      JSON.stringify({
        schema: CLUSTER_REPLICATION_SCHEMA,
        nodeId: 'node-f',
        nextConflictSeq: 1,
        records: [futureRecord],
        conflicts: [],
      }),
    );
    const evictLedger = makeLedger(null, 'node-f', { stateFile: evictFile, capacity: 1 });
    const evictedWrite = evictLedger.write({
      target: 'bucket',
      key: 'fresh',
      sha256: H2,
      size: 2,
      deleted: false,
    });
    assert.equal(evictedWrite.record.key, 'fresh');
    assert.equal(evictedWrite.record.origin, 'node-f');
    assert.equal(evictedWrite.records, 1);
    assert.equal(evictLedger.export().records[0]!.key, 'future');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  const results = result.json['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results));
  return results as Record<string, unknown>;
}

function assertOk(result: HttpResult): HttpResult {
  assert.equal(result.status, 200, JSON.stringify(result.json));
  return result;
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, JSON.stringify(result.json));
  assert.match(result.headers.get('content-type') ?? '', /^application\/problem\+json/);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
}

interface NodeHandle {
  readonly base: string;
  close(): Promise<void>;
}

async function startNode(
  dataDir: string,
  options: {
    readonly clusterClock?: ClusterClockOptions;
    readonly clusterReplication?: ClusterReplicationOptions;
  } = {},
): Promise<NodeHandle> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    ...(options.clusterClock === undefined ? {} : { clusterClock: options.clusterClock }),
    ...(options.clusterReplication === undefined
      ? {}
      : { clusterReplication: options.clusterReplication }),
  });
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

test('cluster replication serves bidirectional merge and conflicts across two nodes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-replication-http-'));
  const clockNow = (): number => BASE_MS;
  const replicationNow = (): number => BASE_MS + 5;
  const unconfigured = await startNode(join(root, 'unconfigured'), {
    clusterClock: { nodeId: 'node-u', now: clockNow },
  });
  let nodeA = await startNode(join(root, 'a'), {
    clusterClock: { nodeId: 'node-a', now: clockNow },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicationNow },
  });
  let nodeB = await startNode(join(root, 'b'), {
    clusterClock: { nodeId: 'node-b', now: clockNow },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicationNow },
  });
  const defaultNode = await startNode(join(root, 'defaults'), {
    clusterClock: { nodeId: 'node-d', now: clockNow },
    clusterReplication: {},
  });
  try {
    for (const [method, path] of [
      ['POST', '/cluster/replication/records'],
      ['GET', '/cluster/replication/records'],
      ['GET', '/cluster/replication/export'],
      ['POST', '/cluster/replication/merge'],
      ['GET', '/cluster/replication/conflicts'],
    ] as const) {
      const result = await call(unconfigured.base, method, path, method === 'GET' ? undefined : {});
      assertProblem(result, 404, 'E_NOT_FOUND');
      assert.ok(JSON.stringify(result.json).includes('cluster replication is not configured'));
    }

    const invalidConfig = parseUserConfig({
      dataDir: join(root, 'invalid'),
      listen: { host: '127.0.0.1', port: 0 },
      storage: { fsync: false },
    });
    expectConfigError(
      () => createNovaServer(invalidConfig, { clusterReplication: {} }),
      'clusterReplication',
    );

    const defaultWrite = await call(defaultNode.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'default',
      sha256: H1,
      size: 3,
    });
    assert.equal(defaultWrite.status, 201, JSON.stringify(defaultWrite.json));
    assert.equal(
      (resultsOf(defaultWrite)['record'] as Record<string, unknown>)['origin'],
      'node-d',
    );

    // Node A writes a manifest and a tombstone.
    const writtenA = await call(nodeA.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'obj',
      sha256: H1,
      size: 12,
    });
    assert.equal(writtenA.status, 201, JSON.stringify(writtenA.json));
    const firstWrite = resultsOf(writtenA);
    assert.equal(firstWrite['conflict'], null);
    assert.equal(firstWrite['records'], 1);
    assert.equal(firstWrite['conflicts'], 0);
    assert.deepEqual(firstWrite['record'], {
      target: 'bucket',
      key: 'obj',
      sha256: H1,
      size: 12,
      deleted: false,
      origin: 'node-a',
      stamp: `${BASE_MS}-1-node-a`,
      floor: `${BASE_MS}-0-node-a`,
    });
    const goneWrite = await call(nodeA.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'gone',
      deleted: true,
    });
    assert.equal(goneWrite.status, 201);
    assert.equal((resultsOf(goneWrite)['record'] as Record<string, unknown>)['deleted'], true);
    assert.equal((resultsOf(goneWrite)['record'] as Record<string, unknown>)['sha256'], null);

    for (const body of [
      null,
      [],
      { target: 'bucket', key: 'k', sha256: H1, size: 1, extra: 1 },
      { target: 'bad target', key: 'k', sha256: H1, size: 1 },
      { target: 'bucket', key: '', sha256: H1, size: 1 },
      { target: 'bucket', key: 'k', sha256: 'bad', size: 1 },
      { target: 'bucket', key: 'k', sha256: H1, size: -1 },
      { target: 'bucket', key: 'k', sha256: H1, size: 1, deleted: 'yes' },
      { target: 'bucket', key: 'k', deleted: true, sha256: H1 },
      { target: 'bucket', key: 'k', deleted: true, size: 2 },
    ]) {
      const bad = await call(nodeA.base, 'POST', '/cluster/replication/records', body);
      assertProblem(bad, 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/replication/records?extra=1', {
        target: 'bucket',
        key: 'k',
        deleted: true,
      }),
      400,
      'E_VALIDATION_FAILED',
    );

    // Node B writes a competing version of the same key.
    const writtenB = await call(nodeB.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'obj',
      sha256: H2,
      size: 20,
    });
    assert.equal(writtenB.status, 201);
    assert.equal(
      (resultsOf(writtenB)['record'] as Record<string, unknown>)['stamp'],
      `${BASE_MS}-1-node-b`,
    );

    // Node B merges node A's export: the competing key conflicts, the tombstone applies.
    const exportedA = assertOk(await call(nodeA.base, 'GET', '/cluster/replication/export'));
    const exportAResults = resultsOf(exportedA);
    assert.equal(exportAResults['nodeId'], 'node-a');
    const exportARecords = exportAResults['records'] as Record<string, unknown>[];
    assert.equal(exportARecords.length, 2);
    assertProblem(
      await call(nodeA.base, 'GET', '/cluster/replication/export?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    const mergeOnB = assertOk(
      await call(nodeB.base, 'POST', '/cluster/replication/merge', {
        peerId: 'node-a',
        records: exportARecords,
      }),
    );
    assert.deepEqual(resultsOf(mergeOnB), {
      peerId: 'node-a',
      accepted: 2,
      applied: 1,
      unchanged: 1,
      conflicts: ['c1'],
      records: 2,
      totalConflicts: 1,
    });
    const conflictsB = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/conflicts')),
    );
    assert.equal(conflictsB['total'], 1);
    const conflictB = (conflictsB['conflicts'] as Record<string, unknown>[])[0]!;
    assert.equal(conflictB['id'], 'c1');
    assert.equal(conflictB['rule'], 'stamp');
    assert.equal(conflictB['at'], new Date(BASE_MS + 5).toISOString());
    assert.deepEqual(conflictB['winner'], {
      origin: 'node-b',
      stamp: `${BASE_MS}-1-node-b`,
      sha256: H2,
      size: 20,
      deleted: false,
    });
    assert.deepEqual(conflictB['loser'], {
      origin: 'node-a',
      stamp: `${BASE_MS}-1-node-a`,
      sha256: H1,
      size: 12,
      deleted: false,
    });
    const clockB = resultsOf(assertOk(await call(nodeB.base, 'GET', '/cluster/clock')));
    assert.equal(clockB['clock'], `${BASE_MS}-4-node-b`);

    // Node A merges node B's export: same conflict, same winner, converged registers.
    const exportedB = assertOk(await call(nodeB.base, 'GET', '/cluster/replication/export'));
    const exportBRecords = resultsOf(exportedB)['records'] as Record<string, unknown>[];
    const mergeOnA = assertOk(
      await call(nodeA.base, 'POST', '/cluster/replication/merge', {
        peerId: 'node-b',
        records: exportBRecords,
      }),
    );
    assert.deepEqual(resultsOf(mergeOnA), {
      peerId: 'node-b',
      accepted: 2,
      applied: 1,
      unchanged: 1,
      conflicts: ['c1'],
      records: 2,
      totalConflicts: 1,
    });
    const recordsA = assertOk(await call(nodeA.base, 'GET', '/cluster/replication/records'));
    const recordsB = assertOk(await call(nodeB.base, 'GET', '/cluster/replication/records'));
    assert.deepEqual(resultsOf(recordsA), resultsOf(recordsB));
    assert.equal(resultsOf(recordsA)['total'], 2);
    assert.equal(
      ((resultsOf(recordsA)['records'] as Record<string, unknown>[])[1] as Record<string, unknown>)[
        'origin'
      ],
      'node-b',
    );

    // Replaying the same exports is idempotent and does not duplicate conflicts.
    const replayOnB = assertOk(
      await call(nodeB.base, 'POST', '/cluster/replication/merge', {
        peerId: 'node-a',
        records: (resultsOf(recordsA)['records'] as Record<string, unknown>[]),
      }),
    );
    assert.deepEqual(resultsOf(replayOnB), {
      peerId: 'node-a',
      accepted: 2,
      applied: 0,
      unchanged: 2,
      conflicts: [],
      records: 2,
      totalConflicts: 1,
    });
    const replayOnA = assertOk(
      await call(nodeA.base, 'POST', '/cluster/replication/merge', {
        peerId: 'node-b',
        records: exportBRecords,
      }),
    );
    assert.deepEqual(resultsOf(replayOnA), {
      peerId: 'node-b',
      accepted: 2,
      applied: 0,
      unchanged: 2,
      conflicts: [],
      records: 2,
      totalConflicts: 1,
    });

    // A local write after merging causally overwrites the peer winner without a conflict.
    const writtenA2 = await call(nodeA.base, 'POST', '/cluster/replication/records', {
      target: 'bucket',
      key: 'obj',
      sha256: H3,
      size: 30,
    });
    assert.equal(writtenA2.status, 201);
    assert.equal(resultsOf(writtenA2)['conflict'], null);
    assert.equal(
      (resultsOf(writtenA2)['record'] as Record<string, unknown>)['stamp'],
      `${BASE_MS}-3-node-a`,
    );
    const exportedA2 = assertOk(await call(nodeA.base, 'GET', '/cluster/replication/export'));
    const causalOnB = assertOk(
      await call(nodeB.base, 'POST', '/cluster/replication/merge', {
        peerId: 'node-a',
        records: resultsOf(exportedA2)['records'],
      }),
    );
    assert.deepEqual(resultsOf(causalOnB), {
      peerId: 'node-a',
      accepted: 2,
      applied: 1,
      unchanged: 1,
      conflicts: [],
      records: 2,
      totalConflicts: 1,
    });

    // Restart node B from its data directory: register, conflicts and clock survive.
    await nodeB.close();
    nodeB = await startNode(join(root, 'b'), {
      clusterClock: { nodeId: 'node-b', now: clockNow },
      clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicationNow },
    });
    const restartedRecords = assertOk(
      await call(nodeB.base, 'GET', '/cluster/replication/records'),
    );
    assert.equal(resultsOf(restartedRecords)['total'], 2);
    assert.equal(
      ((resultsOf(restartedRecords)['records'] as Record<string, unknown>[])[1] as Record<
        string,
        unknown
      >)['sha256'],
      H3,
    );
    const restartedConflicts = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/conflicts')),
    );
    assert.equal(restartedConflicts['total'], 1);
    const remoteC = record({
      key: 'obj',
      sha256: H4,
      size: 40,
      origin: 'node-c',
      stamp: `${BASE_MS}-9-node-c`,
      floor: `${BASE_MS}-0-node-c`,
    });
    const secondConflict = assertOk(
      await call(nodeB.base, 'POST', '/cluster/replication/merge', {
        peerId: 'node-c',
        records: [remoteC],
      }),
    );
    assert.deepEqual(resultsOf(secondConflict), {
      peerId: 'node-c',
      accepted: 1,
      applied: 1,
      unchanged: 0,
      conflicts: ['c2'],
      records: 2,
      totalConflicts: 2,
    });
    const allConflicts = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/conflicts')),
    );
    assert.deepEqual(
      (allConflicts['conflicts'] as Record<string, unknown>[]).map((conflict) => conflict['id']),
      ['c2', 'c1'],
    );
    const filteredConflicts = resultsOf(
      assertOk(
        await call(nodeB.base, 'GET', '/cluster/replication/conflicts?target=bucket&key=obj'),
      ),
    );
    assert.equal(filteredConflicts['total'], 2);
    const limitedConflicts = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/conflicts?limit=1')),
    );
    assert.equal((limitedConflicts['conflicts'] as unknown[]).length, 1);
    assert.equal(
      ((limitedConflicts['conflicts'] as Record<string, unknown>[])[0] as Record<string, unknown>)[
        'id'
      ],
      'c2',
    );
    assert.equal(
      resultsOf(
        assertOk(await call(nodeB.base, 'GET', '/cluster/replication/conflicts?target=other')),
      )['total'],
      0,
    );
    assert.equal(
      resultsOf(
        assertOk(await call(nodeB.base, 'GET', '/cluster/replication/conflicts?key=other')),
      )['total'],
      0,
    );
    for (const query of [
      '?extra=1',
      '?target=bad%20target',
      '?key=',
      '?limit=0',
      '?limit=501',
      '?limit=abc',
    ]) {
      assertProblem(
        await call(nodeB.base, 'GET', `/cluster/replication/conflicts${query}`),
        400,
        'E_VALIDATION_FAILED',
      );
    }

    // Record listing filters and limits over HTTP.
    const bucketRecords = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/records?target=bucket')),
    );
    assert.equal(bucketRecords['total'], 2);
    const prefixRecords = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/records?prefix=go')),
    );
    assert.equal(prefixRecords['total'], 1);
    const limitedRecords = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/records?limit=1')),
    );
    assert.equal(limitedRecords['total'], 2);
    assert.equal((limitedRecords['records'] as unknown[]).length, 1);
    for (const query of [
      '?extra=1',
      '?target=bad%20target',
      '?prefix=',
      '?limit=0',
      '?limit=501',
    ]) {
      assertProblem(
        await call(nodeB.base, 'GET', `/cluster/replication/records${query}`),
        400,
        'E_VALIDATION_FAILED',
      );
    }

    // Merge validation over HTTP and the empty no-op batch.
    const emptyMerge = assertOk(
      await call(nodeB.base, 'POST', '/cluster/replication/merge', {
        peerId: 'node-x',
        records: [],
      }),
    );
    assert.deepEqual(resultsOf(emptyMerge), {
      peerId: 'node-x',
      accepted: 0,
      applied: 0,
      unchanged: 0,
      conflicts: [],
      records: 2,
      totalConflicts: 2,
    });
    const tooMany = Array.from({ length: MAX_CLUSTER_REPLICATION_MERGE_RECORDS + 1 }, () => null);
    for (const body of [
      null,
      [],
      { records: [] },
      { peerId: 'bad peer', records: [] },
      { peerId: 'node-x' },
      { peerId: 'node-x', records: 'x' },
      { peerId: 'node-x', records: [null] },
      { peerId: 'node-x', records: [{ ...remoteC, extra: 1 }] },
      { peerId: 'node-x', records: [], extra: 1 },
      { peerId: 'node-x', records: tooMany },
    ]) {
      const bad = await call(nodeB.base, 'POST', '/cluster/replication/merge', body);
      assertProblem(bad, 400, 'E_VALIDATION_FAILED');
    }
    assertProblem(
      await call(nodeB.base, 'POST', '/cluster/replication/merge?extra=1', {
        peerId: 'node-x',
        records: [],
      }),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await unconfigured.close();
    await defaultNode.close();
    await nodeA.close();
    await nodeB.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication records audited reviewer decisions and applies adopted payloads', () => {
  assert.deepEqual([...CLUSTER_REPLICATION_RESOLVE_BODY_KEYS], ['decision']);
  assert.deepEqual([...CLUSTER_REPLICATION_RESOLVE_DECISIONS], ['winner', 'loser']);
  assert.equal(parseClusterReplicationConflictId('c12'), 'c12');
  for (const bad of [undefined, null, 17, '', 'c0', 'c01', 'x1', 'c1x', 'c1 ']) {
    assertValidation(() => parseClusterReplicationConflictId(bad), /conflict id/);
  }
  assert.deepEqual(parseClusterReplicationResolveBody({ decision: 'winner' }), { decision: 'winner' });
  assert.deepEqual(parseClusterReplicationResolveBody({ decision: 'loser' }), { decision: 'loser' });
  for (const body of [
    null,
    [],
    {},
    { decision: 'keep' },
    { decision: 1 },
    { decision: 'winner', extra: 1 },
  ]) {
    assertValidation(() => parseClusterReplicationResolveBody(body));
  }

  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-replication-resolve-'));
  try {
    const replicateNow = (): number => BASE_MS + 5;
    const ledger = makeLedger(root, 'node-a', {
      replicationNow: replicateNow,
      conflictCapacity: 2,
    });
    assert.equal(
      ledger.write({ target: 'bucket', key: 'obj', sha256: H1, size: 10, deleted: false }).record
        .stamp,
      `${BASE_MS}-1-node-a`,
    );
    const remote = record({
      origin: 'node-b',
      stamp: `${BASE_MS}-1-node-b`,
      floor: `${BASE_MS}-0-node-b`,
      sha256: H2,
      size: 20,
    });
    assert.deepEqual(ledger.merge({ peerId: 'node-b', records: [remote] }).conflicts, ['c1']);
    assertNotFound(() => ledger.resolve('c9', 'winner'));

    const kept = ledger.resolve('c1', 'winner');
    assert.deepEqual(kept.resolution, {
      id: 'c1',
      target: 'bucket',
      key: 'obj',
      winner: {
        origin: 'node-b',
        stamp: `${BASE_MS}-1-node-b`,
        sha256: H2,
        size: 20,
        deleted: false,
      },
      loser: {
        origin: 'node-a',
        stamp: `${BASE_MS}-1-node-a`,
        sha256: H1,
        size: 10,
        deleted: false,
      },
      rule: 'stamp',
      at: new Date(BASE_MS + 5).toISOString(),
      decision: 'winner',
      resolvedBy: null,
      resolvedAt: new Date(BASE_MS + 5).toISOString(),
    });
    assert.equal(kept.record?.origin, 'node-b');
    assert.equal(kept.records, 1);
    assert.equal(kept.conflicts, 0);
    assert.equal(kept.resolutions, 1);
    assert.deepEqual(ledger.conflicts({ target: null, key: null, limit: 100 }), {
      conflicts: [],
      total: 0,
    });
    assert.deepEqual(ledger.resolutions({ target: 'bucket', key: 'obj', limit: 100 }), {
      resolutions: [kept.resolution],
      total: 1,
    });
    assert.deepEqual(ledger.resolutions({ target: 'other', key: null, limit: 100 }), {
      resolutions: [],
      total: 0,
    });
    assert.deepEqual(ledger.resolutions({ target: null, key: 'other', limit: 100 }), {
      resolutions: [],
      total: 0,
    });
    assert.equal(ledger.resolutions({ target: null, key: null, limit: 100 }).total, 1);
    assertNotFound(() => ledger.resolve('c1', 'winner'));

    // A later local write observes the merged stamp, then a concurrent remote
    // write reopens the conflict; adopting the loser writes a causal successor.
    const secondLocal = ledger.write({
      target: 'bucket',
      key: 'k2',
      sha256: H3,
      size: 30,
      deleted: false,
    });
    assert.equal(secondLocal.record.floor, `${BASE_MS}-2-node-a`);
    assert.equal(secondLocal.record.stamp, `${BASE_MS}-3-node-a`);
    const remoteTwo = record({
      target: 'bucket',
      key: 'k2',
      origin: 'node-b',
      stamp: `${BASE_MS}-3-node-b`,
      floor: `${BASE_MS}-0-node-b`,
      sha256: H4,
      size: 40,
    });
    assert.deepEqual(ledger.merge({ peerId: 'node-b', records: [remoteTwo] }).conflicts, ['c2']);
    const adopted = ledger.resolve('c2', 'loser', 'reviewer@example');
    assert.equal(adopted.resolution.decision, 'loser');
    assert.equal(adopted.resolution.resolvedBy, 'reviewer@example');
    assert.equal(adopted.resolution.winner.origin, 'node-b');
    assert.equal(adopted.resolution.loser.sha256, H3);
    assert.equal(adopted.resolution.rule, 'stamp');
    assert.equal(adopted.record?.origin, 'node-a');
    assert.equal(adopted.record?.sha256, H3);
    assert.equal(adopted.record?.size, 30);
    assert.equal(adopted.record?.deleted, false);
    assert.equal(adopted.record?.floor, `${BASE_MS}-4-node-a`);
    assert.equal(adopted.record?.stamp, `${BASE_MS}-5-node-a`);
    assert.equal(adopted.records, 2);
    assert.equal(adopted.conflicts, 0);
    assert.equal(adopted.resolutions, 2);
    const listed = ledger.resolutions({ target: null, key: null, limit: 1 });
    assert.equal(listed.total, 2);
    assert.deepEqual(
      listed.resolutions.map((entry) => entry.id),
      ['c2'],
    );

    // An empty principal is unattributed; the resolution log stays bounded.
    ledger.write({ target: 'bucket', key: 'k3', sha256: H1, size: 1, deleted: false });
    assert.deepEqual(
      ledger.merge({
        peerId: 'node-b',
        records: [
          record({
            target: 'bucket',
            key: 'k3',
            origin: 'node-b',
            stamp: `${BASE_MS}-6-node-b`,
            floor: `${BASE_MS}-0-node-b`,
            sha256: H2,
            size: 2,
          }),
        ],
      }).conflicts,
      ['c3'],
    );
    const blankActor = ledger.resolve('c3', 'winner', '');
    assert.equal(blankActor.resolution.resolvedBy, null);
    assert.deepEqual(
      ledger
        .resolutions({ target: null, key: null, limit: 10 })
        .resolutions.map((entry) => entry.id),
      ['c3', 'c2'],
    );

    // A failed resolution write leaves the active conflict and log untouched.
    ledger.write({ target: 'bucket', key: 'k4', sha256: H1, size: 1, deleted: false });
    assert.deepEqual(
      ledger.merge({
        peerId: 'node-b',
        records: [
          record({
            target: 'bucket',
            key: 'k4',
            origin: 'node-b',
            stamp: `${BASE_MS}-8-node-b`,
            floor: `${BASE_MS}-0-node-b`,
            sha256: H2,
            size: 2,
          }),
        ],
      }).conflicts,
      ['c4'],
    );
    const stateFile = join(root, CLUSTER_REPLICATION_FILE);
    rmSync(stateFile);
    mkdirSync(stateFile);
    assertStateFailed(() => ledger.resolve('c4', 'winner'));
    assert.deepEqual(
      ledger
        .conflicts({ target: null, key: null, limit: 10 })
        .conflicts.map((conflict) => conflict.id),
      ['c4'],
    );
    assert.equal(ledger.resolutions({ target: null, key: null, limit: 10 }).total, 2);
    rmSync(stateFile, { recursive: true });
    assert.equal(ledger.resolve('c4', 'winner').resolutions, 2);

    // A fresh clock below the persisted winner is advanced before the loser
    // version is stamped, so the adopted payload dominates causally.
    const reloadRoot = join(root, 'reload');
    mkdirSync(reloadRoot, { recursive: true });
    const writer = makeLedger(reloadRoot, 'node-a', {
      replicationNow: replicateNow,
      capacity: 2,
      conflictCapacity: 2,
    });
    writer.write({ target: 'bucket', key: 'stale', sha256: H1, size: 1, deleted: false });
    assert.deepEqual(
      writer.merge({
        peerId: 'node-b',
        records: [
          record({
            target: 'bucket',
            key: 'stale',
            origin: 'node-b',
            stamp: `${BASE_MS}-9-node-b`,
            floor: `${BASE_MS}-0-node-b`,
            sha256: H2,
            size: 2,
          }),
        ],
      }).conflicts,
      ['c1'],
    );
    const fresh = makeLedger(reloadRoot, 'node-a', {
      replicationNow: replicateNow,
      capacity: 2,
      conflictCapacity: 2,
    });
    assert.equal(fresh.export().records[0]!.stamp, `${BASE_MS}-9-node-b`);
    const adoptedFresh = fresh.resolve('c1', 'loser');
    assert.equal(adoptedFresh.record?.floor, `${BASE_MS}-10-node-a`);
    assert.equal(adoptedFresh.record?.stamp, `${BASE_MS}-11-node-a`);

    // Adopting the loser of an evicted key revives it and re-applies the bound.
    const evictRoot = join(root, 'evict');
    mkdirSync(evictRoot, { recursive: true });
    const tiny = makeLedger(evictRoot, 'node-a', {
      replicationNow: replicateNow,
      capacity: 1,
      conflictCapacity: 1,
    });
    tiny.write({ target: 'bucket', key: 'kept1', sha256: H1, size: 1, deleted: false });
    assert.deepEqual(
      tiny.merge({
        peerId: 'node-b',
        records: [
          record({
            target: 'bucket',
            key: 'kept1',
            origin: 'node-b',
            stamp: `${BASE_MS}-1-node-b`,
            floor: `${BASE_MS}-0-node-b`,
            sha256: H2,
            size: 2,
          }),
        ],
      }).conflicts,
      ['c1'],
    );
    tiny.write({ target: 'bucket', key: 'other', sha256: H3, size: 3, deleted: false });
    assert.equal(tiny.export().records[0]!.key, 'other');
    const revived = tiny.resolve('c1', 'loser');
    assert.equal(revived.record?.key, 'kept1');
    assert.equal(revived.record?.sha256, H1);
    assert.equal(revived.record?.origin, 'node-a');
    assert.equal(revived.records, 1);
    assert.equal(tiny.export().records[0]!.key, 'kept1');
    assert.equal(revived.resolutions, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication serves reviewer resolution and audit over HTTP across two nodes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-replication-resolve-http-'));
  const clockNow = (): number => BASE_MS;
  const replicationNow = (): number => BASE_MS + 9;
  const unconfigured = await startNode(join(root, 'unconfigured'), {
    clusterClock: { nodeId: 'node-u', now: clockNow },
  });
  const nodeA = await startNode(join(root, 'a'), {
    clusterClock: { nodeId: 'node-a', now: clockNow },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicationNow },
  });
  const nodeB = await startNode(join(root, 'b'), {
    clusterClock: { nodeId: 'node-b', now: clockNow },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicationNow },
  });
  try {
    for (const [method, path] of [
      ['POST', '/cluster/replication/conflicts/c1/resolve'],
      ['GET', '/cluster/replication/resolutions'],
    ] as const) {
      const result = await call(
        unconfigured.base,
        method,
        path,
        method === 'GET' ? undefined : { decision: 'winner' },
      );
      assertProblem(result, 404, 'E_NOT_FOUND');
      assert.ok(JSON.stringify(result.json).includes('cluster replication is not configured'));
    }

    assert.equal(
      (await call(nodeA.base, 'POST', '/cluster/replication/records', {
        target: 'bucket',
        key: 'obj',
        sha256: H1,
        size: 10,
      })).status,
      201,
    );
    assert.equal(
      (await call(nodeB.base, 'POST', '/cluster/replication/records', {
        target: 'bucket',
        key: 'obj',
        sha256: H2,
        size: 20,
      })).status,
      201,
    );
    const exportB = resultsOf(assertOk(await call(nodeB.base, 'GET', '/cluster/replication/export')));
    const mergedA = resultsOf(
      assertOk(
        await call(nodeA.base, 'POST', '/cluster/replication/merge', {
          peerId: 'node-b',
          records: exportB['records'],
        }),
      ),
    );
    assert.deepEqual(mergedA['conflicts'], ['c1']);

    for (const body of [
      null,
      [],
      {},
      { decision: 'keep' },
      { decision: 'winner', extra: 1 },
    ]) {
      assertProblem(
        await call(nodeA.base, 'POST', '/cluster/replication/conflicts/c1/resolve', body),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    for (const path of [
      '/cluster/replication/conflicts/c0/resolve',
      '/cluster/replication/conflicts/x1/resolve',
    ]) {
      assertProblem(
        await call(nodeA.base, 'POST', path, { decision: 'winner' }),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/replication/conflicts/c1/resolve?extra=1', {
        decision: 'winner',
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(nodeA.base, 'POST', '/cluster/replication/conflicts/c9/resolve', {
        decision: 'winner',
      }),
      404,
      'E_NOT_FOUND',
    );
    assert.equal(
      resultsOf(assertOk(await call(nodeA.base, 'GET', '/cluster/replication/conflicts')))['total'],
      1,
    );

    const resolvedResults = resultsOf(
      assertOk(
        await call(nodeA.base, 'POST', '/cluster/replication/conflicts/c1/resolve', {
          decision: 'winner',
        }),
      ),
    );
    const resolution = resolvedResults['resolution'] as Record<string, unknown>;
    assert.equal(resolution['id'], 'c1');
    assert.equal(resolution['decision'], 'winner');
    assert.equal(resolution['resolvedBy'], 'root@platform');
    assert.equal(resolution['resolvedAt'], new Date(BASE_MS + 9).toISOString());
    assert.equal((resolvedResults['record'] as Record<string, unknown>)['sha256'], H2);
    assert.equal(resolvedResults['conflicts'], 0);
    assert.equal(resolvedResults['resolutions'], 1);
    assert.equal(
      resultsOf(assertOk(await call(nodeA.base, 'GET', '/cluster/replication/conflicts')))['total'],
      0,
    );
    const audit = resultsOf(assertOk(await call(nodeA.base, 'GET', '/cluster/replication/resolutions')));
    assert.equal(audit['total'], 1);
    assert.deepEqual(
      (audit['resolutions'] as Record<string, unknown>[]).map((entry) => entry['id']),
      ['c1'],
    );
    assertProblem(
      await call(nodeA.base, 'GET', '/cluster/replication/resolutions?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );

    // A second concurrent key is settled by adopting the loser payload; the
    // peer converges on that payload after a merge without a new conflict.
    assert.equal(
      (await call(nodeA.base, 'POST', '/cluster/replication/records', {
        target: 'bucket',
        key: 'obj2',
        sha256: H3,
        size: 30,
      })).status,
      201,
    );
    assert.equal(
      (await call(nodeB.base, 'POST', '/cluster/replication/records', {
        target: 'bucket',
        key: 'obj2',
        sha256: H4,
        size: 40,
      })).status,
      201,
    );
    const exportBTwo = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/export')),
    );
    const mergedTwo = resultsOf(
      assertOk(
        await call(nodeA.base, 'POST', '/cluster/replication/merge', {
          peerId: 'node-b',
          records: exportBTwo['records'],
        }),
      ),
    );
    assert.deepEqual(mergedTwo['conflicts'], ['c2']);
    const adoptedResults = resultsOf(
      assertOk(
        await call(nodeA.base, 'POST', '/cluster/replication/conflicts/c2/resolve', {
          decision: 'loser',
        }),
      ),
    );
    const adoptedRecord = adoptedResults['record'] as Record<string, unknown>;
    assert.equal(adoptedRecord['origin'], 'node-a');
    assert.equal(adoptedRecord['sha256'], H4);
    assert.equal(adoptedRecord['size'], 40);
    assert.equal((adoptedResults['resolution'] as Record<string, unknown>)['decision'], 'loser');

    const exportA = resultsOf(assertOk(await call(nodeA.base, 'GET', '/cluster/replication/export')));
    const mergedB = resultsOf(
      assertOk(
        await call(nodeB.base, 'POST', '/cluster/replication/merge', {
          peerId: 'node-a',
          records: exportA['records'],
        }),
      ),
    );
    assert.deepEqual(mergedB['conflicts'], []);
    const listedB = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/records?target=bucket')),
    );
    const obj2OnB = (listedB['records'] as Record<string, unknown>[]).find(
      (entry) => entry['key'] === 'obj2',
    );
    assert.equal(obj2OnB?.['sha256'], H4);
    const exportBThree = resultsOf(
      assertOk(await call(nodeB.base, 'GET', '/cluster/replication/export')),
    );
    const mergedAgain = resultsOf(
      assertOk(
        await call(nodeA.base, 'POST', '/cluster/replication/merge', {
          peerId: 'node-b',
          records: exportBThree['records'],
        }),
      ),
    );
    assert.deepEqual(mergedAgain['conflicts'], []);
    const auditFinal = resultsOf(
      assertOk(await call(nodeA.base, 'GET', '/cluster/replication/resolutions?target=bucket')),
    );
    assert.equal(auditFinal['total'], 2);
    assert.deepEqual(
      (auditFinal['resolutions'] as Record<string, unknown>[]).map((entry) => entry.id),
      ['c2', 'c1'],
    );
  } finally {
    await unconfigured.close();
    await nodeA.close();
    await nodeB.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication validates and reloads resolution audit documents', () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-replication-audit-'));
  try {
    const stateFile = join(root, CLUSTER_REPLICATION_FILE);
    const ledger = makeLedger(null, 'node-p', {
      stateFile,
      conflictCapacity: 2,
      replicationNow: (): number => BASE_MS + 5,
    });
    ledger.write({ target: 'bucket', key: 'p1', sha256: H1, size: 9, deleted: false });
    assert.deepEqual(
      ledger.merge({
        peerId: 'node-q',
        records: [
          record({
            key: 'p1',
            sha256: H2,
            size: 4,
            origin: 'node-q',
            stamp: `${BASE_MS}-9-node-q`,
            floor: `${BASE_MS}-0-node-q`,
          }),
        ],
      }).conflicts,
      ['c1'],
    );
    const resolved = ledger.resolve('c1', 'winner', 'reviewer@example');
    const doc = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(doc['resolutions'], [resolved.resolution]);

    const reloaded = makeLedger(null, 'node-p', { stateFile, conflictCapacity: 2 });
    assert.deepEqual(reloaded.resolutions({ target: null, key: null, limit: 10 }), {
      resolutions: [resolved.resolution],
      total: 1,
    });
    assert.equal(reloaded.export().records[0]!.sha256, H2);
    assert.equal(reloaded.conflicts({ target: null, key: null, limit: 10 }).total, 0);

    const versionP = {
      origin: 'node-p',
      stamp: `${BASE_MS}-1-node-p`,
      sha256: H1,
      size: 9,
      deleted: false,
    };
    const versionQ = {
      origin: 'node-q',
      stamp: `${BASE_MS}-9-node-q`,
      sha256: H2,
      size: 4,
      deleted: false,
    };
    const entryOne = {
      id: 'c1',
      target: 'bucket',
      key: 'p1',
      winner: versionQ,
      loser: versionP,
      rule: 'digest',
      at: new Date(BASE_MS).toISOString(),
      decision: 'loser',
      resolvedBy: null,
      resolvedAt: new Date(BASE_MS + 1_000).toISOString(),
    };
    const entryTwo = {
      id: 'c2',
      target: 'bucket',
      key: 'p2',
      winner: versionP,
      loser: versionQ,
      rule: 'stamp',
      at: new Date(BASE_MS).toISOString(),
      decision: 'winner',
      resolvedBy: 'reviewer',
      resolvedAt: new Date(BASE_MS + 2_000).toISOString(),
    };
    const validDocument = {
      schema: CLUSTER_REPLICATION_SCHEMA,
      nodeId: 'node-p',
      nextConflictSeq: 3,
      records: [],
      conflicts: [],
      resolutions: [entryTwo, entryOne],
    };
    writeFileSync(stateFile, JSON.stringify(validDocument));
    const ordered = makeLedger(null, 'node-p', { stateFile, conflictCapacity: 2 });
    assert.deepEqual(ordered.resolutions({ target: null, key: null, limit: 10 }), {
      resolutions: [entryTwo, entryOne],
      total: 2,
    });
    const tieDocument = {
      ...validDocument,
      resolutions: [
        { ...entryTwo, resolvedAt: entryOne.resolvedAt },
        entryOne,
      ],
    };
    writeFileSync(stateFile, JSON.stringify(tieDocument));
    const tied = makeLedger(null, 'node-p', { stateFile, conflictCapacity: 2 });
    assert.deepEqual(
      tied
        .resolutions({ target: null, key: null, limit: 10 })
        .resolutions.map((entry) => entry.id),
      ['c2', 'c1'],
    );

    const resolution = (doc['resolutions'] as unknown as Record<string, unknown>[])[0]!;
    const activeConflict = {
      id: 'c1',
      target: 'bucket',
      key: 'p1',
      winner: versionQ,
      loser: versionP,
      rule: 'stamp',
      at: new Date(BASE_MS).toISOString(),
    };
    const invalidDocuments: Record<string, unknown>[] = [
      { ...doc, resolutions: null },
      { ...doc, resolutions: {} },
      { ...doc, resolutions: [null] },
      { ...doc, resolutions: [resolution, resolution] },
      { ...doc, resolutions: [resolution, resolution, resolution] },
      { ...doc, resolutions: [{ ...resolution, id: 5 }] },
      { ...doc, resolutions: [{ ...resolution, id: 'bad' }] },
      { ...doc, resolutions: [{ ...resolution, id: 'c2' }] },
      { ...doc, resolutions: [{ ...resolution, target: 5 }] },
      { ...doc, resolutions: [{ ...resolution, target: 'bad target' }] },
      { ...doc, resolutions: [{ ...resolution, key: 5 }] },
      { ...doc, resolutions: [{ ...resolution, key: '' }] },
      { ...doc, resolutions: [{ ...resolution, winner: null }] },
      { ...doc, resolutions: [{ ...resolution, loser: null }] },
      { ...doc, resolutions: [{ ...resolution, rule: 'other' }] },
      { ...doc, resolutions: [{ ...resolution, at: 5 }] },
      { ...doc, resolutions: [{ ...resolution, at: 'not-a-date' }] },
      { ...doc, resolutions: [{ ...resolution, decision: 'keep' }] },
      { ...doc, resolutions: [{ ...resolution, resolvedBy: 5 }] },
      { ...doc, resolutions: [{ ...resolution, resolvedAt: 5 }] },
      { ...doc, resolutions: [{ ...resolution, resolvedAt: 'not-a-date' }] },
      { ...doc, conflicts: [activeConflict] },
    ];
    for (const invalid of invalidDocuments) {
      writeFileSync(stateFile, JSON.stringify(invalid));
      const empty = makeLedger(null, 'node-p', { stateFile, conflictCapacity: 2 });
      assert.equal(empty.export().records.length, 0);
      assert.equal(empty.conflicts({ target: null, key: null, limit: 10 }).total, 0);
      assert.equal(empty.resolutions({ target: null, key: null, limit: 10 }).total, 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
