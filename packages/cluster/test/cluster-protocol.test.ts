import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from '@agentix-e/novadb-node';
import { crc32 as upstreamCrc32 } from '@agentix-e/db-cluster';
import {
  CLUSTER_FRAME_HEADER_BYTES,
  CLUSTER_FRAME_LAYOUT_V1,
  CLUSTER_FRAME_MAGIC,
  CLUSTER_PROTOCOL_VERSION,
  ClusterFrameDecoder,
  ClusterFrameError,
  MAX_CLUSTER_FRAME_BYTES,
  encodeClusterFrame,
  type ClusterEnvelope,
  type ClusterMessage,
} from '../src/protocol.ts';
import {
  ClusterStateError,
  StateStore,
  applyToState,
  cloneKvState,
  emptyKvState,
  parseKvState,
  parsePersistedGroupState,
  serializeKvState,
  stateDigest,
  type PersistedGroupState,
} from '../src/state.ts';

interface RawFrameOptions {
  readonly crc?: number;
  readonly magic?: string;
  readonly layout?: number;
  readonly shardId?: number;
  readonly index?: bigint;
  readonly term?: bigint;
}

function rawFrame(payload: Buffer, options: RawFrameOptions = {}): Buffer {
  const length = CLUSTER_FRAME_HEADER_BYTES + payload.length;
  const frame = Buffer.allocUnsafe(4 + length);
  frame.writeUInt32BE(length, 0);
  Buffer.from(options.magic ?? 'SCDB', 'ascii').copy(frame, 4);
  frame.writeUInt16BE(options.layout ?? CLUSTER_FRAME_LAYOUT_V1, 8);
  frame.writeUInt32BE(options.shardId ?? 0, 10);
  frame.writeBigUInt64BE(options.index ?? 0n, 14);
  frame.writeBigUInt64BE(options.term ?? 0n, 22);
  frame.writeUInt32BE(options.crc ?? crc32(payload), 30);
  payload.copy(frame, 34);
  return frame;
}

function envelope(message: ClusterMessage, overrides: Record<string, unknown> = {}): ClusterEnvelope {
  return {
    version: CLUSTER_PROTOCOL_VERSION,
    from: 'n1',
    rpcId: 1,
    message,
    ...overrides,
  } as ClusterEnvelope;
}

test('cluster frames round-trip across concatenated and split chunks', () => {
  const first = encodeClusterFrame(
    envelope({ type: 'requestVote', groupId: '1', term: 2, candidateId: 'n1', lastLogIndex: 0, lastLogTerm: 0 }),
  );
  const second = encodeClusterFrame(
    envelope({ type: 'appendEntries', groupId: '1', term: 2, leaderId: 'n1', prevLogIndex: 0, prevLogTerm: 0, entries: [], leaderCommit: 0 }, { rpcId: 2 }),
  );
  const decoder = new ClusterFrameDecoder();
  assert.deepEqual(decoder.push(Buffer.concat([first, second])).map((e) => e.message.type), [
    'requestVote',
    'appendEntries',
  ]);
  assert.deepEqual(decoder.push(first.subarray(0, 3)), []);
  assert.deepEqual(decoder.push(Buffer.alloc(0)), []);
  const rest = decoder.push(first.subarray(3));
  assert.equal(rest.length, 1);
  assert.equal(rest[0]?.message.type, 'requestVote');
  assert.deepEqual(decoder.push(second.subarray(0, 10)), []);
  const tail = decoder.push(second.subarray(10));
  assert.equal(tail.length, 1);
  assert.equal(tail[0]?.rpcId, 2);
  const trailing = decoder.push(Buffer.concat([first, second.subarray(0, 10)]));
  assert.equal(trailing.length, 1);
  assert.equal(trailing[0]?.rpcId, 1);
  const finished = decoder.push(second.subarray(10));
  assert.equal(finished.length, 1);
  assert.equal(finished[0]?.rpcId, 2);
});

test('cluster frames reject CRC, length, JSON and envelope corruption', () => {
  const valid = Buffer.from(JSON.stringify(envelope({ type: 'rpcError', code: 'E_X', detail: 'x' })), 'utf8');
  assert.throws(
    () => new ClusterFrameDecoder().push(rawFrame(valid, { crc: 0 })),
    (error: unknown) => error instanceof ClusterFrameError && /crc32 mismatch/.test(error.message),
  );
  const oversizedHeader = Buffer.alloc(4);
  oversizedHeader.writeUInt32BE(MAX_CLUSTER_FRAME_BYTES + 31, 0);
  assert.throws(
    () => new ClusterFrameDecoder().push(oversizedHeader),
    (error: unknown) => error instanceof ClusterFrameError && /exceeds maximum/.test(error.message),
  );
  const shortHeader = Buffer.alloc(4);
  shortHeader.writeUInt32BE(CLUSTER_FRAME_HEADER_BYTES - 1, 0);
  assert.throws(
    () => new ClusterFrameDecoder().push(shortHeader),
    (error: unknown) => error instanceof ClusterFrameError && /shorter than the header/.test(error.message),
  );
  const badJson = Buffer.from('{not-json', 'utf8');
  assert.throws(
    () => new ClusterFrameDecoder().push(rawFrame(badJson)),
    (error: unknown) => error instanceof ClusterFrameError && /not valid JSON/.test(error.message),
  );
  const malformed: unknown[] = [
    null,
    { version: 2, from: 'n1', rpcId: 1, message: { type: 'x' } },
    { version: 1, from: '', rpcId: 1, message: { type: 'x' } },
    { version: 1, from: 'n1', rpcId: -1, message: { type: 'x' } },
    { version: 1, from: 'n1', rpcId: 1.5, message: { type: 'x' } },
    { version: 1, from: 'n1', rpcId: 1, message: null },
    { version: 1, from: 'n1', rpcId: 1, message: { type: 5 } },
  ];
  for (const value of malformed) {
    const payload = Buffer.from(JSON.stringify(value), 'utf8');
    assert.throws(
      () => new ClusterFrameDecoder().push(rawFrame(payload)),
      (error: unknown) => error instanceof ClusterFrameError && /envelope is malformed/.test(error.message),
    );
  }
  const huge = {
    version: 1,
    from: 'n1',
    rpcId: 1,
    message: { type: 'rpcError', code: 'E_X', detail: 'x'.repeat(MAX_CLUSTER_FRAME_BYTES) },
  };
  assert.throws(
    () => encodeClusterFrame(huge as ClusterEnvelope),
    (error: unknown) => error instanceof ClusterFrameError && /frame exceeds/.test(error.message),
  );
});

test('cluster frame header matches the frozen 30-byte SCDB layout and carries u64 index and term', () => {
  const request = envelope(
    { type: 'requestVote', groupId: '7', term: 5, candidateId: 'n1', lastLogIndex: 3, lastLogTerm: 4 },
    { from: 'n1', rpcId: 11 },
  );
  const hugeIndex = 4_294_967_305;
  const frame = encodeClusterFrame(request, { index: hugeIndex, term: 5n });
  assert.equal(frame.length, 4 + CLUSTER_FRAME_HEADER_BYTES + Buffer.byteLength(JSON.stringify(request)));
  assert.equal(frame.readUInt32BE(0), CLUSTER_FRAME_HEADER_BYTES + Buffer.byteLength(JSON.stringify(request)));
  assert.deepEqual(frame.subarray(4, 8), CLUSTER_FRAME_MAGIC);
  assert.equal(frame.readUInt16BE(8), CLUSTER_FRAME_LAYOUT_V1);
  assert.equal(frame.readUInt32BE(10), 7);
  assert.equal(frame.readBigUInt64BE(14), BigInt(hugeIndex));
  assert.equal(frame.readBigUInt64BE(22), 5n);
  const decoded = new ClusterFrameDecoder().pushFrames(frame);
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0]?.header, { layout: 1, shardId: 7, index: BigInt(hugeIndex), term: 5n });
  assert.deepEqual(decoded[0]?.envelope, request);
  assert.deepEqual(encodeClusterFrame(request, { index: hugeIndex, term: 5n }), frame);
  const parsed = new ClusterFrameDecoder();
  assert.equal(parsed.pushFrames(frame.subarray(0, 39)).length, 0);
  assert.deepEqual(parsed.pushFrames(frame.subarray(39))[0]?.header.index, BigInt(hugeIndex));
});

test('cluster frame metadata derivation covers every Raft message shape', () => {
  const cases: Array<{ readonly message: ClusterMessage; readonly shard: number; readonly index: number; readonly term: number }> = [
    {
      message: { type: 'requestVote', groupId: '2', term: 4, candidateId: 'n1', lastLogIndex: 9, lastLogTerm: 3 },
      shard: 2,
      index: 9,
      term: 4,
    },
    {
      message: {
        type: 'appendEntries',
        groupId: '3',
        term: 5,
        leaderId: 'n1',
        prevLogIndex: 4,
        prevLogTerm: 2,
        entries: [{ index: 8, term: 5, command: { op: 'NOOP' } }],
        leaderCommit: 8,
      },
      shard: 3,
      index: 8,
      term: 5,
    },
    {
      message: {
        type: 'appendEntries',
        groupId: '4',
        term: 6,
        leaderId: 'n1',
        prevLogIndex: 6,
        prevLogTerm: 6,
        entries: [{ index: 7, term: 6, command: { op: 'NOOP' } }, { index: 8, term: 6, command: { op: 'NOOP' } }],
        leaderCommit: 8,
      },
      shard: 4,
      index: 8,
      term: 6,
    },
    {
      message: {
        type: 'appendEntries',
        groupId: '5',
        term: 7,
        leaderId: 'n1',
        prevLogIndex: 3,
        prevLogTerm: 1,
        entries: [],
        leaderCommit: 3,
      },
      shard: 5,
      index: 3,
      term: 7,
    },
    {
      message: { type: 'appendEntriesReply', term: 8, success: true, matchIndex: 12 },
      shard: 0,
      index: 12,
      term: 8,
    },
    {
      message: {
        type: 'installSnapshot',
        groupId: '6',
        term: 9,
        leaderId: 'n1',
        snapshotIndex: 21,
        snapshotTerm: 8,
        offset: 0,
        total: 1,
        digest: 'd',
        data: '',
        done: true,
      },
      shard: 6,
      index: 21,
      term: 9,
    },
    { message: { type: 'requestVoteReply', term: 10, granted: true }, shard: 0, index: 0, term: 10 },
    { message: { type: 'rpcError', code: 'E_X', detail: 'x' }, shard: 0, index: 0, term: 0 },
    {
      message: { type: 'requestVote', groupId: 'not-numeric', term: 1, candidateId: 'n1', lastLogIndex: 0, lastLogTerm: 0 },
      shard: 0,
      index: 0,
      term: 1,
    },
    {
      message: { type: 'requestVote', groupId: '4294967296', term: 1, candidateId: 'n1', lastLogIndex: 0, lastLogTerm: 0 },
      shard: 0,
      index: 0,
      term: 1,
    },
  ];
  for (const item of cases) {
    const decoded = new ClusterFrameDecoder().pushFrames(encodeClusterFrame(envelope(item.message)));
    assert.equal(decoded[0]?.header.shardId, item.shard);
    assert.equal(decoded[0]?.header.index, BigInt(item.index));
    assert.equal(decoded[0]?.header.term, BigInt(item.term));
  }
});

test('cluster frame rejects malformed header fields, overrides and non-frame input', () => {
  const valid = Buffer.from(JSON.stringify(envelope({ type: 'rpcError', code: 'E_X', detail: 'x' })), 'utf8');
  assert.throws(
    () => new ClusterFrameDecoder().push(rawFrame(valid, { magic: 'XXXX' })),
    (error: unknown) => error instanceof ClusterFrameError && /magic mismatch/.test(error.message),
  );
  assert.throws(
    () => new ClusterFrameDecoder().push(rawFrame(valid, { layout: 2 })),
    (error: unknown) => error instanceof ClusterFrameError && /unsupported cluster frame layout 2/.test(error.message),
  );
  assert.throws(
    () => encodeClusterFrame(envelope({ type: 'requestVote', groupId: '1', term: 1, candidateId: 'n1', lastLogIndex: 0, lastLogTerm: 0 }), { layout: 2 }),
    (error: unknown) => error instanceof ClusterFrameError && /unsupported cluster frame layout 2/.test(error.message),
  );
  const groupPayload = Buffer.from(
    JSON.stringify(envelope({ type: 'requestVote', groupId: '1', term: 1, candidateId: 'n1', lastLogIndex: 0, lastLogTerm: 0 })),
    'utf8',
  );
  assert.throws(
    () => new ClusterFrameDecoder().push(rawFrame(groupPayload, { shardId: 2, term: 1n })),
    (error: unknown) => error instanceof ClusterFrameError && /shardId does not match/.test(error.message),
  );
  const sample = envelope({ type: 'requestVoteReply', term: 1, granted: true });
  for (const metadata of [
    { shardId: -1 },
    { shardId: 0x1_0000_0000 },
    { index: -1 },
    { index: Number.MAX_SAFE_INTEGER + 1 },
    { index: -1n },
    { index: 0x1_0000_0000_0000_0000n },
    { term: -1 },
    { term: 0x1_0000_0000_0000_0000n },
  ]) {
    assert.throws(
      () => encodeClusterFrame(sample, metadata),
      (error: unknown) => error instanceof ClusterFrameError,
    );
  }
  const malformedFrame = encodeClusterFrame({ ...sample, message: null } as unknown as ClusterEnvelope);
  assert.throws(
    () => new ClusterFrameDecoder().push(malformedFrame),
    (error: unknown) => error instanceof ClusterFrameError && /envelope is malformed/.test(error.message),
  );
});

test('replicated KV state applies SET, DELETE, CAS and NOOP deterministically', () => {
  const state = emptyKvState();
  const first = applyToState(state, { op: 'SET', key: 'a', value: '1' }, 1, 1, 'req-1');
  assert.deepEqual(first, {
    ok: true,
    value: '1',
    previous: null,
    applied: 1,
    term: 1,
    duplicate: false,
  });
  const duplicate = applyToState(state, { op: 'SET', key: 'a', value: 'other' }, 2, 1, 'req-1');
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.applied, 1);
  assert.equal(state.kv['a'], '1');
  const casMiss = applyToState(state, { op: 'CAS', key: 'a', expected: 'wrong', value: '2' }, 2, 1);
  assert.equal(casMiss.ok, false);
  assert.equal(casMiss.previous, '1');
  assert.equal(state.kv['a'], '1');
  const casHit = applyToState(state, { op: 'CAS', key: 'a', expected: '1', value: '2' }, 3, 2);
  assert.equal(casHit.ok, true);
  assert.equal(casHit.previous, '1');
  assert.equal(state.kv['a'], '2');
  const deleted = applyToState(state, { op: 'DELETE', key: 'a' }, 4, 2);
  assert.equal(deleted.previous, '2');
  assert.equal(state.kv['a'], undefined);
  const missing = applyToState(state, { op: 'DELETE', key: 'absent' }, 5, 2);
  assert.equal(missing.previous, null);
  const noop = applyToState(state, { op: 'NOOP' }, 6, 2);
  assert.deepEqual(noop, { ok: true, value: null, previous: null, applied: 6, term: 2, duplicate: false });
  assert.throws(
    () => applyToState(state, { op: 'BOGUS' } as unknown as Parameters<typeof applyToState>[1], 7, 2),
    (error: unknown) => error instanceof ClusterStateError && /unsupported/.test(error.message),
  );
  const other = emptyKvState();
  applyToState(other, { op: 'SET', key: 'b', value: '1' }, 1, 1);
  applyToState(other, { op: 'SET', key: 'a', value: '1' }, 2, 1);
  assert.equal(
    stateDigest({ kv: { a: '1', b: '2' }, requests: {} }),
    stateDigest({ kv: { b: '2', a: '1' }, requests: {} }),
  );
  assert.equal(serializeKvState(cloneKvState(state)), serializeKvState(state));
  const cloned = cloneKvState(state);
  assert.deepEqual(cloned.requests, state.requests);
});

test('kv state parser rejects every malformed field', () => {
  const valid = {
    kv: { a: '1' },
    requests: { 'req-1': { ok: true, value: '1', previous: null, applied: 1, term: 1 } },
  };
  assert.deepEqual(parseKvState(valid), valid);
  const cases: unknown[] = [
    null,
    { kv: null, requests: {} },
    { kv: {}, requests: null },
    { kv: { a: 5 }, requests: {} },
    { kv: {}, requests: { r: null } },
    { kv: {}, requests: { r: { ok: 'yes', value: null, previous: null, applied: 1, term: 1 } } },
    { kv: {}, requests: { r: { ok: true, value: 7, previous: null, applied: 1, term: 1 } } },
    { kv: {}, requests: { r: { ok: true, value: null, previous: 7, applied: 1, term: 1 } } },
    { kv: {}, requests: { r: { ok: true, value: null, previous: null, applied: '1', term: 1 } } },
    { kv: {}, requests: { r: { ok: true, value: null, previous: null, applied: 1, term: '1' } } },
  ];
  for (const value of cases) {
    assert.throws(
      () => parseKvState(value),
      (error: unknown) => error instanceof ClusterStateError,
    );
  }
});

test('persisted group state validates invariants and round-trips through the store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-state-'));
  try {
    const store = new StateStore(join(dir, 'cluster'));
    assert.equal(store.directory, join(dir, 'cluster'));
    assert.deepEqual(store.load('1'), {
      formatVersion: 1,
      groupId: '1',
      currentTerm: 0,
      votedFor: null,
      commitIndex: 0,
      log: [],
      snapshot: null,
    });
    const state = emptyKvState();
    applyToState(state, { op: 'SET', key: 'k', value: 'v' }, 1, 1, 'req-1');
    const snapshot = {
      index: 1,
      term: 1,
      state,
      digest: stateDigest(state),
    };
    const persisted: PersistedGroupState = {
      formatVersion: 1,
      groupId: '1',
      currentTerm: 2,
      votedFor: 'n1',
      commitIndex: 1,
      log: [],
      snapshot,
    };
    store.save('1', persisted);
    assert.deepEqual(store.load('1'), persisted);

    const withLog: PersistedGroupState = {
      ...persisted,
      snapshot: null,
      commitIndex: 1,
      log: [{ index: 1, term: 1, command: { op: 'SET', key: 'k', value: 'v' }, requestId: 'r1' }],
    };
    assert.deepEqual(parsePersistedGroupState(withLog, '1'), withLog);
    assert.deepEqual(
      parsePersistedGroupState(
        { ...withLog, log: [{ index: 1, term: 1, command: { op: 'NOOP' } }] },
        '1',
      ).log[0]?.command,
      { op: 'NOOP' },
    );

    const invalid: unknown[] = [
      null,
      { ...persisted, formatVersion: 2 },
      { ...persisted, groupId: '2' },
      { ...persisted, currentTerm: -1 },
      { ...persisted, currentTerm: 1.5 },
      { ...persisted, votedFor: 7 },
      { ...persisted, commitIndex: '1' },
      { ...persisted, log: 'x' },
      { ...persisted, commitIndex: 0 },
      { ...withLog, commitIndex: 2 },
      { ...persisted, snapshot: 5 },
      { ...persisted, snapshot: { ...snapshot, index: -1 } },
      { ...persisted, snapshot: { ...snapshot, term: 1.2 } },
      { ...persisted, snapshot: { ...snapshot, digest: 5 } },
      { ...persisted, snapshot: { ...snapshot, state: { kv: { a: 1 }, requests: {} } } },
      { ...persisted, snapshot: { ...snapshot, digest: 'deadbeef' } },
      { ...persisted, snapshot: null, log: ['bad'] },
      { ...persisted, snapshot: null, log: [{ index: 2, term: 1, command: { op: 'NOOP' } }] },
      { ...persisted, snapshot: null, log: [{ index: 1, term: 0, command: { op: 'NOOP' } }] },
      { ...persisted, snapshot: null, log: [{ index: 1, term: 1, command: null }] },
      { ...persisted, snapshot: null, log: [{ index: 1, term: 1, command: { op: 'BOGUS' } }] },
      { ...persisted, snapshot: null, log: [{ index: 1, term: 1, command: { op: 'NOOP' }, requestId: 5 }] },
    ];
    for (const value of invalid) {
      assert.throws(
        () => parsePersistedGroupState(value, '1'),
        (error: unknown) => error instanceof ClusterStateError,
      );
    }

    assert.throws(
      () => store.load('bad id'),
      (error: unknown) => error instanceof ClusterStateError && /invalid cluster group id/.test(error.message),
    );
    mkdirSync(join(dir, 'cluster', '2.json'), { recursive: true });
    assert.throws(
      () => store.load('2'),
      (error: unknown) => error instanceof ClusterStateError && /not valid JSON/.test(error.message),
    );
    rmSync(join(dir, 'cluster', '2.json'), { recursive: true, force: true });
    writeFileSync(join(dir, 'cluster', '3.json'), '{broken', 'utf8');
    assert.throws(
      () => store.load('3'),
      (error: unknown) => error instanceof ClusterStateError && /not valid JSON/.test(error.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('encoded cluster frame header CRC32 equals the db-cluster base helper', () => {
  const request = encodeClusterFrame({
    version: CLUSTER_PROTOCOL_VERSION,
    from: 'n1',
    rpcId: 7,
    message: { type: 'requestVoteReply', term: 2, granted: false },
  });
  const payload = JSON.stringify({
    version: CLUSTER_PROTOCOL_VERSION,
    from: 'n1',
    rpcId: 7,
    message: { type: 'requestVoteReply', term: 2, granted: false },
  });
  assert.equal(request.readUInt32BE(30), upstreamCrc32.unsigned(Buffer.from(payload, 'utf8')));
});
