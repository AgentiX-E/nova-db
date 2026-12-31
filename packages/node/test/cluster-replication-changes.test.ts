import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';
import { ClusterClock, type ClusterClockOptions } from '../src/http/cluster-clock.ts';
import {
  CLUSTER_REPLICATION_CHANGES_QUERY_KEYS,
  CLUSTER_REPLICATION_EPOCH_PATTERN,
  CLUSTER_REPLICATION_FILE,
  ClusterReplicationLedger,
  DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT,
  parseClusterReplicationChangesQuery,
  type ClusterReplicationChangesResult,
  type ClusterReplicationLedgerOptions,
  type ClusterReplicationOptions,
  type ClusterReplicationRecord,
} from '../src/http/cluster-replication.ts';

const BASE_MS = Date.parse('2026-12-31T00:00:00.000Z');
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function assertValidation(fn: () => unknown, pattern?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_VALIDATION_FAILED');
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function assertCursorExpired(fn: () => unknown): NovaError {
  let captured: NovaError | null = null;
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NovaError);
    assert.equal(error.code, 'E_CLUSTER_REPLICATION_CURSOR_EXPIRED');
    assert.equal(error.status, 410);
    assert.equal(error.retryable, false);
    captured = error;
    return true;
  });
  assert.ok(captured !== null);
  return captured as NovaError;
}

function makeLedger(
  root: string | null,
  nodeId = 'node-a',
  options: {
    readonly replicationNow?: () => number;
    readonly capacity?: number;
    readonly stateFile?: string | null;
  } = {},
): ClusterReplicationLedger {
  const clock = new ClusterClock({ nodeId, stateFile: null, now: (): number => BASE_MS });
  const ledgerOptions: ClusterReplicationLedgerOptions = {
    clock,
    stateFile:
      root === null
        ? (options.stateFile ?? null)
        : (options.stateFile ?? join(root, CLUSTER_REPLICATION_FILE)),
    ...(options.capacity === undefined ? {} : { capacity: options.capacity }),
    ...(options.replicationNow === undefined ? {} : { now: options.replicationNow }),
  };
  return new ClusterReplicationLedger(ledgerOptions);
}

function writeKey(
  ledger: ClusterReplicationLedger,
  key: string,
  sha256 = H1,
  size = 10,
  target = 'bucket',
): void {
  ledger.write({ target, key, sha256, size, deleted: false });
}

test('cluster replication changes parser enforces a closed query contract', () => {
  assert.deepEqual([...CLUSTER_REPLICATION_CHANGES_QUERY_KEYS].sort(), [
    'limit',
    'prefix',
    'since',
    'target',
  ]);
  assert.equal(CLUSTER_REPLICATION_EPOCH_PATTERN.test('00000000-0000-4000-8000-000000000000'), true);
  assert.equal(CLUSTER_REPLICATION_EPOCH_PATTERN.test('not-a-uuid'), false);

  const parse = (query: string): ReturnType<typeof parseClusterReplicationChangesQuery> =>
    parseClusterReplicationChangesQuery(
      new URL(`http://127.0.0.1:8080/cluster/replication/changes${query}`),
    );
  assert.deepEqual(parse(''), { since: 0, target: null, prefix: null, limit: 100 });
  assert.deepEqual(parse('?since=0&target=bucket&prefix=pre&limit=500'), {
    since: 0,
    target: 'bucket',
    prefix: 'pre',
    limit: 500,
  });
  assert.deepEqual(parse('?since=12'), { since: 12, target: null, prefix: null, limit: 100 });
  assert.deepEqual(parse(`?limit=${DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT}`), {
    since: 0,
    target: null,
    prefix: null,
    limit: DEFAULT_CLUSTER_REPLICATION_LIST_LIMIT,
  });

  for (const since of ['', '-1', '1.5', 'abc', ' 1', '1e3', '9007199254740992']) {
    assertValidation(() => parse(`?since=${encodeURIComponent(since)}`), /since/);
  }
  for (const target of ['bad target', '-bucket']) {
    assertValidation(() => parse(`?target=${encodeURIComponent(target)}`), /target/);
  }
  for (const prefix of ['', 'a\\b', 'p'.repeat(1025)]) {
    assertValidation(() => parse(`?prefix=${encodeURIComponent(prefix)}`), /prefix/);
  }
  for (const limit of ['0', '501', '1.5', 'x']) {
    assertValidation(() => parse(`?limit=${encodeURIComponent(limit)}`), /limit/);
  }
  assertValidation(() => parse('?other=1'), /other/);
});

test('cluster replication changes feed allocates monotonic revisions and paginates deterministically', () => {
  const ledger = makeLedger(null);
  const initial = ledger.changes({ since: 0, target: null, prefix: null, limit: 100 });
  assert.equal(initial.nodeId, 'node-a');
  assert.match(initial.epoch, UUID_PATTERN);
  assert.equal(CLUSTER_REPLICATION_EPOCH_PATTERN.test(initial.epoch), true);
  assert.equal(initial.since, 0);
  assert.equal(initial.cursor, 0);
  assert.equal(initial.nextSince, 0);
  assert.equal(initial.hasMore, false);
  assert.equal(initial.total, 0);
  assert.deepEqual(initial.records, []);
  assert.equal(Object.isFrozen(initial), true);

  writeKey(ledger, 'a', H1, 1);
  writeKey(ledger, 'b', H2, 2);
  writeKey(ledger, 'a', H3, 3);

  const all = ledger.changes({ since: 0, target: null, prefix: null, limit: 100 });
  assert.equal(all.cursor, 3);
  assert.equal(all.nextSince, 3);
  assert.equal(all.hasMore, false);
  assert.equal(all.total, 2);
  assert.deepEqual(
    all.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['b:2', 'a:3'],
  );
  assert.equal(all.records[1]!.sha256, H3);
  assert.equal(Object.isFrozen(all.records), true);
  assert.equal(Object.isFrozen(all.records[0]!), true);
  for (const record of all.records) assert.equal('revision' in record, true);

  const sinceOne = ledger.changes({ since: 1, target: null, prefix: null, limit: 100 });
  assert.equal(sinceOne.since, 1);
  assert.equal(sinceOne.total, 2);
  const sinceTwo = ledger.changes({ since: 2, target: null, prefix: null, limit: 100 });
  assert.deepEqual(
    sinceTwo.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['a:3'],
  );
  const caughtUp = ledger.changes({ since: 3, target: null, prefix: null, limit: 100 });
  assert.equal(caughtUp.total, 0);
  assert.equal(caughtUp.hasMore, false);
  assert.equal(caughtUp.nextSince, 3);

  const filtered = ledger.changes({ since: 0, target: 'bucket', prefix: 'a', limit: 100 });
  assert.deepEqual(
    filtered.records.map((entry) => entry.key),
    ['a'],
  );
  const otherTarget = ledger.changes({ since: 0, target: 'other', prefix: null, limit: 100 });
  assert.equal(otherTarget.total, 0);
  const otherPrefix = ledger.changes({ since: 0, target: null, prefix: 'zz', limit: 100 });
  assert.equal(otherPrefix.total, 0);

  const firstPage = ledger.changes({ since: 0, target: null, prefix: null, limit: 1 });
  assert.equal(firstPage.total, 2);
  assert.equal(firstPage.hasMore, true);
  assert.equal(firstPage.nextSince, 2);
  assert.deepEqual(
    firstPage.records.map((entry) => entry.key),
    ['b'],
  );
  const secondPage = ledger.changes({
    since: firstPage.nextSince,
    target: null,
    prefix: null,
    limit: 1,
  });
  assert.equal(secondPage.hasMore, false);
  assert.equal(secondPage.nextSince, 3);
  assert.deepEqual(
    secondPage.records.map((entry) => entry.key),
    ['a'],
  );

  assertValidation(
    () => ledger.changes({ since: 4, target: null, prefix: null, limit: 100 }),
    /since/,
  );

  // Register-facing outputs never leak the internal revision field.
  const listed = ledger.list({ target: null, prefix: null, limit: 100 });
  for (const record of listed.records) assert.equal('revision' in record, false);
  for (const record of ledger.export().records) assert.equal('revision' in record, false);
  const written = ledger.write({
    target: 'bucket',
    key: 'c',
    sha256: H1,
    size: 4,
    deleted: false,
  });
  assert.equal('revision' in written.record, false);
  assert.equal(ledger.changes({ since: 3, target: null, prefix: null, limit: 100 }).total, 1);
});

test('cluster replication changes feed advances on merges and adopted resolutions only', () => {
  const replicateNow = (): number => BASE_MS + 5;
  const ledgerA = makeLedger(null, 'node-a', { replicationNow: replicateNow });
  writeKey(ledgerA, 'obj', H1, 10);
  const mergeRecord = (overrides: Partial<ClusterReplicationRecord>): ClusterReplicationRecord => ({
    target: 'bucket',
    key: 'remote',
    sha256: H2,
    size: 20,
    deleted: false,
    origin: 'node-b',
    stamp: `${BASE_MS}-5-node-b`,
    floor: `${BASE_MS}-4-node-b`,
    ...overrides,
  });

  const merged = ledgerA.merge({ peerId: 'node-b', records: [mergeRecord({})] });
  assert.equal(merged.applied, 1);
  let state = ledgerA.changes({ since: 0, target: null, prefix: null, limit: 100 });
  assert.equal(state.cursor, 2);
  assert.deepEqual(
    state.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['obj:1', 'remote:2'],
  );

  const repeat = ledgerA.merge({ peerId: 'node-b', records: [mergeRecord({})] });
  assert.equal(repeat.applied, 0);
  assert.deepEqual(repeat.conflicts, []);
  state = ledgerA.changes({ since: 2, target: null, prefix: null, limit: 100 });
  assert.equal(state.total, 0);
  assert.equal(state.cursor, 2);

  // Two fresh ledgers stamp concurrent versions of one key with different payloads.
  const ledgerC = makeLedger(null, 'node-c', { replicationNow: replicateNow });
  const ledgerD = makeLedger(null, 'node-d', { replicationNow: replicateNow });
  writeKey(ledgerC, 'shared', H1, 1);
  writeKey(ledgerD, 'shared', H2, 2);
  const fromC = ledgerC.export().records[0]!;
  const fromD = ledgerD.export().records[0]!;
  const loserMerge = ledgerD.merge({ peerId: 'node-c', records: [fromC] });
  assert.equal(loserMerge.applied, 0);
  assert.equal(loserMerge.conflicts.length, 1);
  assert.equal(loserMerge.conflicts[0], 'c1');
  const conflictId = loserMerge.conflicts[0]!;

  // A conflict that leaves the register untouched keeps the revision cursor unchanged.
  const beforeResolve = ledgerD.changes({ since: 0, target: null, prefix: null, limit: 100 });
  assert.equal(beforeResolve.cursor, 1);
  assert.deepEqual(
    beforeResolve.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['shared:1'],
  );

  const keepWinner = ledgerD.resolve(conflictId, 'winner', 'operator-a');
  assert.equal(keepWinner.record?.sha256, H2);
  const afterWinner = ledgerD.changes({ since: 0, target: null, prefix: null, limit: 100 });
  assert.equal(afterWinner.cursor, 1);
  assert.equal(afterWinner.records[0]!.revision, 1);

  const conflictMergeD = ledgerC.merge({ peerId: 'node-d', records: [fromD] });
  assert.equal(conflictMergeD.applied, 1);
  assert.equal(conflictMergeD.conflicts[0], 'c1');
  const beforeAdopt = ledgerC.changes({ since: 0, target: null, prefix: null, limit: 100 });
  assert.equal(beforeAdopt.cursor, 2);
  ledgerC.resolve('c1', 'loser', 'operator-a');
  const afterAdopt = ledgerC.changes({ since: 2, target: null, prefix: null, limit: 100 });
  assert.equal(afterAdopt.cursor, 3);
  assert.equal(afterAdopt.total, 1);
  assert.equal(afterAdopt.records[0]!.key, 'shared');
  assert.equal(afterAdopt.records[0]!.revision, 3);
  assert.equal(afterAdopt.records[0]!.origin, 'node-c');
  assert.equal(afterAdopt.nextSince, 3);

  // Eviction prunes revisions for the evicted entries without rewinding the cursor.
  const tiny = makeLedger(null, 'node-a', { capacity: 2 });
  writeKey(tiny, 'k1');
  writeKey(tiny, 'k2');
  writeKey(tiny, 'k3');
  assert.equal(tiny.stats().retainedFrom, 1);
  const expired = assertCursorExpired(() =>
    tiny.changes({ since: 0, target: null, prefix: null, limit: 100 }),
  );
  assert.equal(expired.context?.['retainedFrom'], 1);
  assert.equal(expired.context?.['cursor'], 3);
  const evicted = tiny.changes({ since: 1, target: null, prefix: null, limit: 100 });
  assert.equal(evicted.cursor, 3);
  assert.equal(evicted.retainedFrom, 1);
  assert.equal(evicted.total, 2);
  assert.deepEqual(
    evicted.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['k2:2', 'k3:3'],
  );
});

test('cluster replication changes expire cursors below the retained floor', () => {
  const replicateNow = (): number => BASE_MS + 9;
  const ledger = makeLedger(null, 'node-a', {
    capacity: 2,
    replicationNow: replicateNow,
  });
  writeKey(ledger, 'k1', H1, 1);
  writeKey(ledger, 'k1', H2, 2);
  writeKey(ledger, 'k2', H3, 3);
  // Overwriting one key never evicts a revision, so every cursor stays valid.
  assert.equal(ledger.stats().retainedFrom, 0);
  const unexpired = ledger.changes({ since: 0, target: null, prefix: null, limit: 100 });
  assert.equal(unexpired.retainedFrom, 0);
  assert.deepEqual(
    unexpired.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['k1:2', 'k2:3'],
  );

  // The third key evicts k1, whose latest revision 2 becomes the retained floor.
  writeKey(ledger, 'k3', H1, 4);
  assert.equal(ledger.stats().retainedFrom, 2);
  const expired = assertCursorExpired(() =>
    ledger.changes({ since: 1, target: null, prefix: null, limit: 100 }),
  );
  assert.match(expired.message, /since 1 predates the oldest retained revision 2/);
  assert.deepEqual(expired.context, {
    retainedFrom: 2,
    cursor: 4,
    epoch: ledger.stats().epoch,
  });
  const atFloor = ledger.changes({ since: 2, target: null, prefix: null, limit: 100 });
  assert.equal(atFloor.retainedFrom, 2);
  assert.equal(atFloor.cursor, 4);
  assert.deepEqual(
    atFloor.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['k2:3', 'k3:4'],
  );
  // A cursor above the floor still reads the remaining window.
  const aboveFloor = ledger.changes({ since: 3, target: null, prefix: null, limit: 100 });
  assert.deepEqual(
    aboveFloor.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['k3:4'],
  );

  // Adopting a loser whose record was evicted advances the floor again.
  const keeper = makeLedger(null, 'node-d', { capacity: 2, replicationNow: replicateNow });
  const peer = makeLedger(null, 'node-c', { capacity: 2, replicationNow: replicateNow });
  writeKey(keeper, 'shared', H2, 2);
  writeKey(peer, 'shared', H1, 1);
  const merged = keeper.merge({ peerId: 'node-c', records: peer.export().records });
  assert.equal(merged.applied, 0);
  assert.deepEqual(merged.conflicts, ['c1']);
  writeKey(keeper, 'other-1', H1, 3);
  writeKey(keeper, 'other-2', H3, 4);
  assert.equal(keeper.stats().retainedFrom, 1);
  const adopted = keeper.resolve('c1', 'loser', 'operator-a');
  assert.equal(adopted.record?.sha256, H1);
  assert.equal(keeper.stats().retainedFrom, 2);
  assertCursorExpired(() =>
    keeper.changes({ since: 1, target: null, prefix: null, limit: 100 }),
  );
  const kept = keeper.changes({ since: 2, target: null, prefix: null, limit: 100 });
  assert.deepEqual(
    kept.records.map((entry) => `${entry.key}:${entry.revision}`),
    ['other-2:3', 'shared:4'],
  );
});

test('cluster replication changes persist the retained floor and reject damaged references', () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-changes-floor-'));
  const stateFile = join(root, 'nested', CLUSTER_REPLICATION_FILE);
  const replicateNow = (): number => BASE_MS + 11;
  try {
    const ledger = makeLedger(root, 'node-a', {
      stateFile,
      capacity: 2,
      replicationNow: replicateNow,
    });
    writeKey(ledger, 'k1', H1, 1);
    writeKey(ledger, 'k2', H2, 2);
    writeKey(ledger, 'k3', H3, 3);
    assert.equal(ledger.stats().retainedFrom, 1);
    const document = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(document['retainedFrom'], 1);

    const reloaded = makeLedger(root, 'node-a', {
      stateFile,
      capacity: 2,
      replicationNow: replicateNow,
    });
    assert.equal(reloaded.stats().retainedFrom, 1);
    const expired = assertCursorExpired(() =>
      reloaded.changes({ since: 0, target: null, prefix: null, limit: 100 }),
    );
    assert.equal(expired.context?.['retainedFrom'], 1);
    const resumed = reloaded.changes({ since: 1, target: null, prefix: null, limit: 100 });
    assert.deepEqual(
      resumed.records.map((entry) => `${entry.key}:${entry.revision}`),
      ['k2:2', 'k3:3'],
    );

    // A stored floor under the current revision is accepted and still expires.
    const boundedFile = join(root, 'bounded.json');
    const records = [
      {
        target: 'bucket',
        key: 'a',
        sha256: H1,
        size: 1,
        deleted: false,
        origin: 'node-a',
        stamp: `${BASE_MS}-1-node-a`,
        floor: `${BASE_MS}-0-node-a`,
      },
      {
        target: 'bucket',
        key: 'b',
        sha256: H2,
        size: 2,
        deleted: false,
        origin: 'node-a',
        stamp: `${BASE_MS}-2-node-a`,
        floor: `${BASE_MS}-1-node-a`,
      },
    ];
    writeFileSync(
      boundedFile,
      JSON.stringify({
        schema: 1,
        nodeId: 'node-a',
        epoch: '00000000-0000-4000-8000-000000000000',
        revision: 2,
        retainedFrom: 1,
        nextConflictSeq: 1,
        records: [
          { ...records[0]!, revision: 1 },
          { ...records[1]!, revision: 2 },
        ],
        conflicts: [],
        resolutions: [],
      }),
    );
    const bounded = makeLedger(null, 'node-a', { stateFile: boundedFile });
    assert.equal(bounded.stats().retainedFrom, 1);
    assertCursorExpired(() =>
      bounded.changes({ since: 0, target: null, prefix: null, limit: 100 }),
    );
    assert.equal(bounded.changes({ since: 1, target: null, prefix: null, limit: 100 }).total, 1);

    const baseStored = {
      schema: 1,
      nodeId: 'node-a',
      epoch: '00000000-0000-4000-8000-000000000000',
      revision: 2,
      nextConflictSeq: 1,
      records: [
        { ...records[0]!, revision: 1 },
        { ...records[1]!, revision: 2 },
      ],
      conflicts: [],
      resolutions: [],
    };
    const damagedDocuments: Record<string, unknown>[] = [
      { ...baseStored, retainedFrom: -1 },
      { ...baseStored, retainedFrom: 1.5 },
      { ...baseStored, retainedFrom: '1' },
      { ...baseStored, retainedFrom: 3 },
      // A legacy document without revisions cannot carry a retained floor.
      {
        schema: 1,
        nodeId: 'node-a',
        retainedFrom: 1,
        nextConflictSeq: 1,
        records,
        conflicts: [],
        resolutions: [],
      },
    ];
    for (const [index, damagedDocument] of damagedDocuments.entries()) {
      const file = join(root, `damaged-${index}.json`);
      writeFileSync(file, JSON.stringify(damagedDocument));
      const damaged = makeLedger(null, 'node-a', { stateFile: file });
      assert.equal(damaged.stats().retainedFrom, 0, `case ${index}`);
      const state = damaged.changes({ since: 0, target: null, prefix: null, limit: 100 });
      assert.equal(state.total, 0, `case ${index}`);
      assert.equal(state.cursor, 0, `case ${index}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication changes state persists revisions and tolerates legacy or damaged documents', () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-changes-state-'));
  const stateFile = join(root, 'nested', CLUSTER_REPLICATION_FILE);
  const replicateNow = (): number => BASE_MS + 1;
  try {
    const ledger = makeLedger(root, 'node-a', { stateFile, replicationNow: replicateNow });
    writeKey(ledger, 'a', H1, 1);
    writeKey(ledger, 'b', H2, 2);
    writeKey(ledger, 'a', H3, 3);
    const live = ledger.changes({ since: 0, target: null, prefix: null, limit: 100 });
    assert.equal(live.cursor, 3);
    const document = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    assert.equal(document['epoch'], live.epoch);
    assert.equal(document['revision'], 3);

    const reloaded = makeLedger(root, 'node-a', { stateFile, replicationNow: replicateNow });
    const restored = reloaded.changes({ since: 0, target: null, prefix: null, limit: 100 });
    assert.equal(restored.epoch, live.epoch);
    assert.equal(restored.cursor, 3);
    assert.deepEqual(restored.records, live.records);
    const restoredTail = reloaded.changes({ since: 2, target: null, prefix: null, limit: 100 });
    assert.deepEqual(
      restoredTail.records.map((entry) => `${entry.key}:${entry.revision}`),
      ['a:3'],
    );

    // A schema 1 document written before revisions existed receives sequential revisions.
    const legacyFile = join(root, 'legacy.json');
    const legacyRecords = [
      {
        target: 'bucket',
        key: 'z',
        sha256: H1,
        size: 1,
        deleted: false,
        origin: 'node-a',
        stamp: `${BASE_MS}-1-node-a`,
        floor: `${BASE_MS}-0-node-a`,
      },
      {
        target: 'bucket',
        key: 'm',
        sha256: H2,
        size: 2,
        deleted: false,
        origin: 'node-a',
        stamp: `${BASE_MS}-2-node-a`,
        floor: `${BASE_MS}-1-node-a`,
      },
    ];
    writeFileSync(
      legacyFile,
      JSON.stringify({
        schema: 1,
        nodeId: 'node-a',
        nextConflictSeq: 1,
        records: legacyRecords,
        conflicts: [],
        resolutions: [],
      }),
    );
    const legacyLedger = makeLedger(null, 'node-a', { stateFile: legacyFile });
    const legacy = legacyLedger.changes({ since: 0, target: null, prefix: null, limit: 100 });
    assert.match(legacy.epoch, UUID_PATTERN);
    assert.equal(legacy.cursor, 2);
    assert.deepEqual(
      legacy.records.map((entry) => `${entry.key}:${entry.revision}`),
      ['m:1', 'z:2'],
    );
    // The generated epoch becomes durable together with the next mutation.
    writeKey(legacyLedger, 'c', H3, 3);
    const legacyAfter = legacyLedger.changes({ since: 0, target: null, prefix: null, limit: 100 });
    assert.equal(legacyAfter.epoch, legacy.epoch);
    assert.equal(legacyAfter.cursor, 3);
    const legacyDocument = JSON.parse(readFileSync(legacyFile, 'utf8')) as Record<string, unknown>;
    assert.equal(legacyDocument['epoch'], legacy.epoch);
    assert.equal(legacyDocument['revision'], 3);

    // A fresh ledger with a vanished document starts from a new epoch and zero revision.
    rmSync(stateFile, { force: true });
    const recreated = makeLedger(root, 'node-a', { stateFile, replicationNow: replicateNow });
    const fresh = recreated.changes({ since: 0, target: null, prefix: null, limit: 100 });
    assert.equal(fresh.cursor, 0);
    assert.equal(fresh.total, 0);
    assert.match(fresh.epoch, UUID_PATTERN);
    assert.notEqual(fresh.epoch, live.epoch);

    // Malformed revision or epoch metadata invalidates the whole document.
    const baseStored = {
      schema: 1,
      nodeId: 'node-a',
      nextConflictSeq: 1,
      epoch: '00000000-0000-4000-8000-000000000000',
      revision: 2,
      records: [
        { ...legacyRecords[0]!, revision: 1 },
        { ...legacyRecords[1]!, revision: 2 },
      ],
      conflicts: [],
      resolutions: [],
    };
    const malformedCases: Record<string, unknown>[] = [
      { ...baseStored, epoch: 'not-a-uuid' },
      { ...baseStored, epoch: 5 },
      { ...baseStored, revision: -1 },
      { ...baseStored, revision: 1.5 },
      { ...baseStored, revision: '2' },
      {
        ...baseStored,
        records: [{ ...legacyRecords[0]! }, { ...legacyRecords[1]!, revision: 2 }],
      },
      {
        ...baseStored,
        records: [{ ...legacyRecords[0]!, revision: 0 }, { ...legacyRecords[1]!, revision: 2 }],
      },
      {
        ...baseStored,
        records: [{ ...legacyRecords[0]!, revision: 3 }, { ...legacyRecords[1]!, revision: 2 }],
      },
      {
        ...baseStored,
        records: [{ ...legacyRecords[0]!, revision: 1 }, { ...legacyRecords[1]!, revision: 1 }],
      },
      {
        ...baseStored,
        records: [{ ...legacyRecords[0]!, revision: '1' }, { ...legacyRecords[1]!, revision: 2 }],
      },
    ];
    for (const [index, malformed] of malformedCases.entries()) {
      const file = join(root, `malformed-${index}.json`);
      writeFileSync(file, JSON.stringify(malformed));
      const damaged = makeLedger(null, 'node-a', { stateFile: file });
      const state = damaged.changes({ since: 0, target: null, prefix: null, limit: 100 });
      assert.equal(state.total, 0, `case ${index}`);
      assert.equal(state.cursor, 0, `case ${index}`);
      assert.match(state.epoch, UUID_PATTERN, `case ${index}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

interface HttpResult {
  status: number;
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
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.ok(result.json !== null);
  const results = result.json['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results));
  return results as Record<string, unknown>;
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

test('cluster replication changes endpoint serves cursors, validation and restart continuity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-changes-http-'));
  const fixedNow = (): number => BASE_MS;
  const replicateNow = (): number => BASE_MS + 3;
  let node = await startNode(join(root, 'a'), {
    clusterClock: { nodeId: 'node-a', now: fixedNow },
    clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicateNow },
  });
  const unconfigured = await startNode(join(root, 'u'), {
    clusterClock: { nodeId: 'node-u', now: fixedNow },
  });
  try {
    const missing = await call(unconfigured.base, 'GET', '/cluster/replication/changes');
    assert.equal(missing.status, 404);
    assert.equal(missing.json?.['code'], 'E_NOT_FOUND');
    assert.match(JSON.stringify(missing.json), /cluster replication is not configured/);

    const initial = await call(node.base, 'GET', '/cluster/replication/changes');
    assert.equal(initial.status, 200, JSON.stringify(initial.json));
    const initialResults = resultsOf(initial) as unknown as ClusterReplicationChangesResult;
    assert.equal(initialResults.nodeId, 'node-a');
    assert.match(initialResults.epoch, UUID_PATTERN);
    assert.equal(initialResults.cursor, 0);
    assert.equal(initialResults.total, 0);
    assert.deepEqual(initialResults.records, []);

    for (const query of [
      '?since=-1',
      '?since=1.5',
      '?since=abc',
      '?limit=0',
      '?limit=501',
      '?target=bad%20target',
      '?prefix=',
      '?prefix=a%5Cb',
      '?extra=1',
      '?since=5',
    ]) {
      const rejected = await call(node.base, 'GET', `/cluster/replication/changes${query}`);
      assert.equal(rejected.status, 400, query);
      assert.equal(rejected.json?.['code'], 'E_VALIDATION_FAILED', query);
    }

    assert.equal(
      (
        await call(node.base, 'POST', '/cluster/replication/records', {
          target: 'bucket',
          key: 'a',
          sha256: H1,
          size: 1,
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await call(node.base, 'POST', '/cluster/replication/records', {
          target: 'bucket',
          key: 'b',
          sha256: H2,
          size: 2,
        })
      ).status,
      201,
    );
    const changed = await call(node.base, 'GET', '/cluster/replication/changes?since=0&limit=1');
    assert.equal(changed.status, 200);
    const page = resultsOf(changed) as unknown as ClusterReplicationChangesResult;
    assert.equal(page.cursor, 2);
    assert.equal(page.nextSince, 1);
    assert.equal(page.hasMore, true);
    assert.equal(page.total, 2);
    assert.equal(page.records.length, 1);
    assert.equal(page.records[0]!.key, 'a');
    assert.equal(page.records[0]!.revision, 1);
    const next = await call(
      node.base,
      'GET',
      `/cluster/replication/changes?since=${page.nextSince}&limit=10`,
    );
    const second = resultsOf(next) as unknown as ClusterReplicationChangesResult;
    assert.equal(second.hasMore, false);
    assert.equal(second.nextSince, 2);
    assert.equal(second.records[0]!.key, 'b');

    const epochBeforeRestart = page.epoch;
    await node.close();
    node = await startNode(join(root, 'a'), {
      clusterClock: { nodeId: 'node-a', now: fixedNow },
      clusterReplication: { capacity: 8, conflictCapacity: 4, now: replicateNow },
    });
    const resumed = await call(node.base, 'GET', '/cluster/replication/changes?since=2');
    assert.equal(resumed.status, 200);
    const resumedResults = resultsOf(resumed) as unknown as ClusterReplicationChangesResult;
    assert.equal(resumedResults.epoch, epochBeforeRestart);
    assert.equal(resumedResults.cursor, 2);
    assert.equal(resumedResults.total, 0);

    const listed = await call(node.base, 'GET', '/cluster/replication/records');
    const listedRecords = resultsOf(listed)['records'] as Record<string, unknown>[];
    for (const record of listedRecords) assert.equal('revision' in record, false);
    const exported = await call(node.base, 'GET', '/cluster/replication/export');
    for (const record of resultsOf(exported)['records'] as Record<string, unknown>[]) {
      assert.equal('revision' in record, false);
    }
  } finally {
    await node.close();
    await unconfigured.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('cluster replication changes endpoint answers 410 for cursors below the retained floor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nova-cluster-changes-410-'));
  const fixedNow = (): number => BASE_MS;
  const replicateNow = (): number => BASE_MS + 4;
  const node = await startNode(join(root, 'a'), {
    clusterClock: { nodeId: 'node-a', now: fixedNow },
    clusterReplication: { capacity: 2, conflictCapacity: 4, now: replicateNow },
  });
  try {
    for (const key of ['k1', 'k2', 'k3']) {
      const created = await call(node.base, 'POST', '/cluster/replication/records', {
        target: 'bucket',
        key,
        sha256: H1,
        size: 1,
      });
      assert.equal(created.status, 201);
    }
    const expired = await call(node.base, 'GET', '/cluster/replication/changes?since=0');
    assert.equal(expired.status, 410);
    assert.equal(expired.json?.['code'], 'E_CLUSTER_REPLICATION_CURSOR_EXPIRED');
    const context = expired.json?.['context'] as Record<string, unknown>;
    assert.equal(context['retainedFrom'], 1);
    assert.equal(context['cursor'], 3);
    assert.match(String(context['epoch']), UUID_PATTERN);

    const resumed = await call(node.base, 'GET', '/cluster/replication/changes?since=1');
    assert.equal(resumed.status, 200);
    const results = resultsOf(resumed) as unknown as ClusterReplicationChangesResult;
    assert.equal(results.retainedFrom, 1);
    assert.deepEqual(
      results.records.map((entry) => `${entry.key}:${entry.revision}`),
      ['k2:2', 'k3:3'],
    );
  } finally {
    await node.close();
    rmSync(root, { recursive: true, force: true });
  }
});
