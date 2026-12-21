import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine, crc32, type EngineLimits } from '@agentix-e/novadb-node';
import { crc32 as upstreamCrc32 } from '@agentix-e/db-cluster';
import {
  CLUSTER_FRAME_HEADER_BYTES,
  CLUSTER_FRAME_LAYOUT_V1,
  CLUSTER_FRAME_MAGIC,
  CLUSTER_FRAME_OVERHEAD_BYTES,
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
  applyToState,
  cloneKvState,
  decodeSnapshotPayload,
  emptyKvState,
  encodeSnapshotPayload,
  parseAppliedCommand,
  parseKvState,
  parseReplicatedPayload,
  replicaDigest,
  serializeKvState,
  stateDigest,
} from '../src/state.ts';

const SNAPSHOT_LIMITS: EngineLimits = {
  maxItemBytes: 1024,
  maxBatchItems: 10,
  defaultPageSize: 10,
  maxPageSize: 100,
};

function emptyEngineSnapshot() {
  return Engine.openReplica({ limits: SNAPSHOT_LIMITS }).exportReplicaSnapshot();
}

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

function castMessage(value: Record<string, unknown>): ClusterMessage {
  return value as unknown as ClusterMessage;
}

const RAFT_FRAME: ClusterMessage = {
  type: 'raftFrame',
  shardId: 2,
  frame: {
    requestId: 'r-1',
    to: '2',
    from: '1',
    _shardId: 2,
    msg: { direction: 'request', type: 'appendEntries', entries: [{ index: 4, term: 1 }] },
  },
};

test('cluster frames round-trip across concatenated and split chunks', () => {
  const first = encodeClusterFrame(envelope(RAFT_FRAME));
  const second = encodeClusterFrame(
    envelope({ type: 'forwardRead', groupId: '1', key: 'k', consistency: 'lease' }, { rpcId: 2 }),
  );
  const decoder = new ClusterFrameDecoder();
  assert.deepEqual(decoder.push(Buffer.concat([first, second])).map((e) => e.message.type), [
    'raftFrame',
    'forwardRead',
  ]);
  assert.deepEqual(decoder.push(first.subarray(0, 3)), []);
  assert.deepEqual(decoder.push(Buffer.alloc(0)), []);
  const rest = decoder.push(first.subarray(3));
  assert.equal(rest.length, 1);
  assert.equal(rest[0]?.message.type, 'raftFrame');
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
  const valid = Buffer.from(
    JSON.stringify(envelope({ type: 'rpcError', code: 'E_X', detail: 'x' })),
    'utf8',
  );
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
  const request = envelope(RAFT_FRAME, { from: 'n1', rpcId: 11 });
  const hugeIndex = 4_294_967_305;
  const frame = encodeClusterFrame(request, { index: hugeIndex, term: 5n });
  assert.equal(frame.length, 4 + CLUSTER_FRAME_HEADER_BYTES + Buffer.byteLength(JSON.stringify(request)));
  assert.equal(frame.readUInt32BE(0), CLUSTER_FRAME_HEADER_BYTES + Buffer.byteLength(JSON.stringify(request)));
  assert.deepEqual(frame.subarray(4, 8), CLUSTER_FRAME_MAGIC);
  assert.equal(frame.readUInt16BE(8), CLUSTER_FRAME_LAYOUT_V1);
  assert.equal(frame.readUInt32BE(10), 2);
  assert.equal(frame.readBigUInt64BE(14), BigInt(hugeIndex));
  assert.equal(frame.readBigUInt64BE(22), 5n);
  assert.equal(frame.readUInt32BE(30), upstreamCrc32.unsigned(Buffer.from(JSON.stringify(request), 'utf8')));
  assert.equal(frame.subarray(CLUSTER_FRAME_OVERHEAD_BYTES).toString('utf8'), JSON.stringify(request));
  const decoded = new ClusterFrameDecoder().pushFrames(frame);
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0]?.header, {
    layout: 1,
    shardId: 2,
    index: BigInt(hugeIndex),
    term: 5n,
  });
  assert.deepEqual(decoded[0]?.envelope, request);
  assert.deepEqual(encodeClusterFrame(request, { index: hugeIndex, term: 5n }), frame);
  const parsed = new ClusterFrameDecoder();
  assert.equal(parsed.pushFrames(frame.subarray(0, 39)).length, 0);
  assert.deepEqual(parsed.pushFrames(frame.subarray(39))[0]?.header.index, BigInt(hugeIndex));
});

test('cluster frame metadata derivation covers every wire shape', () => {
  const cases: Array<{
    readonly message: Record<string, unknown>;
    readonly shard: number;
    readonly index: number;
    readonly term: number;
  }> = [
    { message: { type: 'forwardRead', groupId: '2', key: 'k', consistency: 'lease' }, shard: 2, index: 0, term: 0 },
    { message: { type: 'x', shardId: 5, matchIndex: 9, term: 4 }, shard: 5, index: 9, term: 4 },
    { message: { type: 'x', shardId: 3, snapshotIndex: 21, term: 8 }, shard: 3, index: 21, term: 8 },
    { message: { type: 'x', shardId: 3, lastLogIndex: 12, term: -1 }, shard: 3, index: 12, term: 0 },
    {
      message: {
        type: 'x',
        groupId: '3',
        prevLogIndex: 4,
        entries: [{ index: 8, term: 5 }, { index: 9, term: 6 }],
        term: 5,
      },
      shard: 3,
      index: 9,
      term: 5,
    },
    {
      message: { type: 'x', groupId: '4', prevLogIndex: 6, entries: [{ index: 2 }, { bad: true }], term: 6 },
      shard: 4,
      index: 8,
      term: 6,
    },
    {
      message: { type: 'x', groupId: '5', prevLogIndex: 3, entries: ['bad'], term: 7 },
      shard: 5,
      index: 4,
      term: 7,
    },
    { message: { type: 'x', groupId: '6', prevLogIndex: 3, term: 9 }, shard: 6, index: 0, term: 9 },
    {
      message: { type: 'x', shardId: 8, matchIndex: -1, snapshotIndex: 2, lastLogIndex: 7, term: 2 },
      shard: 8,
      index: 2,
      term: 2,
    },
    {
      message: { type: 'x', groupId: 7, shardId: 0, prevLogIndex: 0, entries: [], term: 0 },
      shard: 0,
      index: 0,
      term: 0,
    },
    { message: { type: 'x', groupId: 'not-numeric' }, shard: 0, index: 0, term: 0 },
    { message: { type: 'x', groupId: '4294967296' }, shard: 0, index: 0, term: 0 },
    { message: { type: 'x', groupId: '7', shardId: 0x2, entries: [], matchIndex: 1.5, term: 1.5 }, shard: 2, index: 0, term: 0 },
  ];
  for (const item of cases) {
    const decoded = new ClusterFrameDecoder().pushFrames(encodeClusterFrame(envelope(castMessage(item.message))));
    assert.equal(decoded[0]?.header.shardId, item.shard);
    assert.equal(decoded[0]?.header.index, BigInt(item.index));
    assert.equal(decoded[0]?.header.term, BigInt(item.term));
  }
  const direct = encodeClusterFrame(envelope(castMessage({ type: 'x', groupId: 9, term: 3 })), {
    shardId: 0,
    index: 3n,
    term: 3,
  });
  const decoded = new ClusterFrameDecoder().pushFrames(direct);
  assert.equal(decoded[0]?.header.shardId, 0);
  assert.equal(decoded[0]?.header.index, 3n);
});

test('cluster frame rejects malformed header fields, overrides and non-frame input', () => {
  const valid = Buffer.from(
    JSON.stringify(envelope({ type: 'rpcError', code: 'E_X', detail: 'x' })),
    'utf8',
  );
  assert.throws(
    () => new ClusterFrameDecoder().push(rawFrame(valid, { magic: 'XXXX' })),
    (error: unknown) => error instanceof ClusterFrameError && /magic mismatch/.test(error.message),
  );
  assert.throws(
    () => new ClusterFrameDecoder().push(rawFrame(valid, { layout: 2 })),
    (error: unknown) => error instanceof ClusterFrameError && /unsupported cluster frame layout 2/.test(error.message),
  );
  assert.throws(
    () => encodeClusterFrame(envelope(RAFT_FRAME), { layout: 2 }),
    (error: unknown) => error instanceof ClusterFrameError && /unsupported cluster frame layout 2/.test(error.message),
  );
  const groupPayload = Buffer.from(
    JSON.stringify(envelope({ type: 'forwardRead', groupId: '1', key: 'k', consistency: 'auto' })),
    'utf8',
  );
  assert.throws(
    () => new ClusterFrameDecoder().push(rawFrame(groupPayload, { shardId: 2, term: 1n })),
    (error: unknown) => error instanceof ClusterFrameError && /shardId does not match/.test(error.message),
  );
  const sample = envelope({ type: 'rpcError', code: 'E_X', detail: 'x' });
  for (const metadata of [
    { shardId: -1 },
    { shardId: 0x1_0000_0000 },
    { shardId: 1.5 },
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
  assert.deepEqual(state.requests['req-1'], {
    ok: true,
    value: '1',
    previous: null,
    applied: 1,
    term: 1,
  });
  const duplicate = applyToState(state, { op: 'SET', key: 'a', value: 'other' }, 2, 1, 'req-1');
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.applied, 1);
  assert.equal(state.kv['a'], '1');
  const casMiss = applyToState(state, { op: 'CAS', key: 'a', expected: 'wrong', value: '2' }, 2, 1);
  assert.equal(casMiss.ok, false);
  assert.equal(casMiss.previous, '1');
  assert.equal(casMiss.value, '1');
  assert.equal(state.kv['a'], '1');
  const casHit = applyToState(state, { op: 'CAS', key: 'a', expected: '1', value: '2' }, 3, 2);
  assert.equal(casHit.ok, true);
  assert.equal(casHit.previous, '1');
  assert.equal(state.kv['a'], '2');
  const casMissing = applyToState(state, { op: 'CAS', key: 'new', expected: null, value: 'n' }, 4, 2);
  assert.equal(casMissing.ok, true);
  assert.equal(casMissing.previous, null);
  assert.equal(state.kv['new'], 'n');
  const deleted = applyToState(state, { op: 'DELETE', key: 'a' }, 5, 2);
  assert.equal(deleted.previous, '2');
  assert.equal(state.kv['a'], undefined);
  const missing = applyToState(state, { op: 'DELETE', key: 'absent' }, 6, 2);
  assert.equal(missing.previous, null);
  const noop = applyToState(state, { op: 'NOOP' }, 7, 2);
  assert.deepEqual(noop, { ok: true, value: null, previous: null, applied: 7, term: 2, duplicate: false });
  assert.throws(
    () => applyToState(state, { op: 'BOGUS' } as unknown as Parameters<typeof applyToState>[1], 8, 2),
    (error: unknown) => error instanceof ClusterStateError && /unsupported/.test(error.message),
  );
  assert.equal(
    stateDigest({ kv: { a: '1', b: '2' }, requests: {} }),
    stateDigest({ kv: { b: '2', a: '1' }, requests: {} }),
  );
  assert.equal(serializeKvState(cloneKvState(state)), serializeKvState(state));
  const cloned = cloneKvState(state);
  assert.deepEqual(cloned.requests, state.requests);
  assert.notEqual(cloned.kv, state.kv);
  assert.notEqual(cloned.requests, state.requests);
});

test('applied command payload parser accepts every command and rejects malformed shapes', () => {
  assert.deepEqual(parseAppliedCommand({ command: { op: 'NOOP' } }), { command: { op: 'NOOP' } });
  assert.deepEqual(
    parseAppliedCommand({ command: { op: 'SET', key: 'k', value: 'v' }, requestId: 'r1' }),
    { command: { op: 'SET', key: 'k', value: 'v' }, requestId: 'r1' },
  );
  assert.deepEqual(parseAppliedCommand({ command: { op: 'DELETE', key: 'k' } }), {
    command: { op: 'DELETE', key: 'k' },
  });
  assert.deepEqual(
    parseAppliedCommand({ command: { op: 'CAS', key: 'k', expected: null, value: 'v' } }),
    { command: { op: 'CAS', key: 'k', expected: null, value: 'v' } },
  );
  assert.deepEqual(
    parseAppliedCommand({ command: { op: 'CAS', key: 'k', expected: 'x', value: 'v' } }),
    { command: { op: 'CAS', key: 'k', expected: 'x', value: 'v' } },
  );
  const bad: unknown[] = [
    null,
    {},
    { command: null },
    { command: { op: 'SET' } },
    { command: { op: 'SET', key: '', value: 'v' } },
    { command: { op: 'SET', key: 'k' } },
    { command: { op: 'DELETE' } },
    { command: { op: 'DELETE', key: '' } },
    { command: { op: 'CAS', key: 'k', expected: null } },
    { command: { op: 'CAS', key: 'k', expected: 5, value: 'v' } },
    { command: { op: 'CAS', key: '', expected: null, value: 'v' } },
    { command: { op: 'NOOP' }, requestId: '' },
    { command: { op: 'NOOP' }, requestId: 7 },
  ];
  for (const value of bad) {
    assert.throws(() => parseAppliedCommand(value), ClusterStateError);
  }
});

test('kv state and snapshot payload parsers reject every malformed field', () => {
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
    { kv: {}, requests: { r: { ok: true, value: null, previous: null, applied: -1, term: 1 } } },
  ];
  for (const value of cases) {
    assert.throws(() => parseKvState(value), ClusterStateError);
  }

  const state = emptyKvState();
  applyToState(state, { op: 'SET', key: 'k', value: 'v' }, 1, 1, 'r1');
  const engine = emptyEngineSnapshot();
  const encoded = encodeSnapshotPayload(state, engine, 4);
  const decoded = decodeSnapshotPayload(encoded);
  assert.equal(decoded.formatVersion, 2);
  assert.equal(decoded.boundaryIndex, 4);
  assert.equal(decoded.digest, replicaDigest(state, engine));
  assert.deepEqual(decoded.state, state);
  assert.deepEqual(decoded.engine, engine);
  assert.throws(
    () => encodeSnapshotPayload(state, engine, -1),
    (error: unknown) => error instanceof ClusterStateError && /boundaryIndex/.test(error.message),
  );
  assert.throws(
    () => decodeSnapshotPayload(Buffer.from('{not-json', 'utf8')),
    (error: unknown) => error instanceof ClusterStateError && /not valid JSON/.test(error.message),
  );
  const snapshot = {
    formatVersion: 2,
    boundaryIndex: 4,
    state,
    engine,
    digest: replicaDigest(state, engine),
  };
  assert.deepEqual(
    decodeSnapshotPayload(Buffer.from(JSON.stringify(snapshot), 'utf8')).engine,
    engine,
  );
  const malformed: unknown[] = [
    null,
    { ...snapshot, formatVersion: 1 },
    { ...snapshot, formatVersion: 3 },
    { ...snapshot, boundaryIndex: -1 },
    { ...snapshot, digest: 5 },
    { ...snapshot, state: { kv: { a: 1 }, requests: {} } },
    { ...snapshot, engine: null },
    { ...snapshot, engine: { ...engine, formatVersion: 2 } },
    { ...snapshot, digest: 'deadbeef' },
  ];
  for (const value of malformed) {
    assert.throws(
      () => decodeSnapshotPayload(Buffer.from(JSON.stringify(value), 'utf8')),
      ClusterStateError,
    );
  }
});

test('replicated payload parser accepts kv and engine record shapes and rejects malformed records', () => {
  assert.deepEqual(parseReplicatedPayload({ command: { op: 'NOOP' } }), {
    kind: 'kv',
    command: { op: 'NOOP' },
  });
  const record = {
    lsn: 1,
    epoch: 'replicated',
    mutations: [{ type: 'CREATE_TABLE', tenant: 'default', table: { name: 't' } }],
    idempotency: { scope: 's', key: 'k', digest: 'd', result: { ok: true }, applied: 1 },
  };
  assert.deepEqual(parseReplicatedPayload({ record }), {
    kind: 'resource',
    record,
  });
  const minimal = { lsn: 2, epoch: 'replicated', mutations: [] };
  assert.deepEqual(parseReplicatedPayload({ record: minimal }), {
    kind: 'resource',
    record: minimal,
  });
  assert.throws(() => parseReplicatedPayload(null), ClusterStateError);
  assert.throws(() => parseReplicatedPayload([]), ClusterStateError);
  const bad: unknown[] = [
    { record: null },
    { record: [] },
    { record: { ...minimal, lsn: 0 } },
    { record: { ...minimal, lsn: 1.5 } },
    { record: { ...minimal, lsn: '1' } },
    { record: { ...minimal, epoch: '' } },
    { record: { ...minimal, epoch: 5 } },
    { record: { ...minimal, mutations: null } },
    { record: { ...minimal, mutations: [null] } },
    { record: { ...minimal, mutations: [{ type: 'NOPE' }] } },
    { record: { ...minimal, mutations: [{ type: 5 }] } },
    { record: { ...minimal, idempotency: null } },
    { record: { ...minimal, idempotency: { scope: '', key: 'k', digest: 'd', result: null, applied: 1 } } },
    { record: { ...minimal, idempotency: { scope: 's', key: '', digest: 'd', result: null, applied: 1 } } },
    { record: { ...minimal, idempotency: { scope: 's', key: 'k', digest: '', result: null, applied: 1 } } },
    { record: { ...minimal, idempotency: { scope: 's', key: 'k', digest: 'd', result: null, applied: -1 } } },
    { record: { ...minimal, idempotency: { scope: 's', key: 'k', digest: 'd', applied: 1 } } },
  ];
  for (const value of bad) {
    assert.throws(() => parseReplicatedPayload(value), ClusterStateError);
  }
});
