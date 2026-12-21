import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ClusterRaftTransport,
  assignNodeNumbers,
  type RaftNodeIdentity,
} from '../src/raft-transport.ts';
import type { ClusterRaftWire, RaftFrameMessage } from '../src/protocol.ts';

const IDENTITY = assignNodeNumbers(['n3', 'n1', 'n2']);

test('assignNodeNumbers maps members onto stable sorted numeric identities', () => {
  assert.deepEqual([...IDENTITY.numericByNodeId.entries()], [
    ['n1', 1],
    ['n2', 2],
    ['n3', 3],
  ]);
  assert.deepEqual([...IDENTITY.nodeIdByNumeric.entries()], [
    [1, 'n1'],
    [2, 'n2'],
    [3, 'n3'],
  ]);
  const deduped = assignNodeNumbers(['b', 'a', 'a']);
  assert.equal(deduped.numericByNodeId.size, 2);
  assert.equal(deduped.numericByNodeId.get('a'), 1);
  assert.equal(deduped.numericByNodeId.get('b'), 2);
  assert.throws(() => assignNodeNumbers([]), /must not be empty/);
});

test('cluster raft transport rejects nodes outside the member set', () => {
  assert.throws(
    () =>
      new ClusterRaftTransport({
        identity: IDENTITY,
        nodeId: 'ghost',
        sendFrame: () => undefined,
      }),
    /not part of the member set/,
  );
});

test('cluster raft transport sends wire messages inside raft frames and applies partitions', async () => {
  const sent: Array<{ readonly peerId: string; readonly message: RaftFrameMessage }> = [];
  const partitioned = new Set<string>();
  const transport = new ClusterRaftTransport({
    identity: IDENTITY,
    nodeId: 'n1',
    sendFrame: async (peerId, message) => {
      sent.push({ peerId, message });
    },
    isPartitioned: (groupId, peerId) => partitioned.has(`${groupId}-${peerId}`),
  });
  assert.equal(transport.numericId, 1);
  await transport.send('1', [
    { requestId: 'r1', to: 2, from: 'ignored', _shardId: 1, msg: { type: 'appendEntries' } },
    { requestId: 'r2', to: '3', _shardId: 1 },
  ]);
  assert.deepEqual(sent, [
    {
      peerId: 'n2',
      message: {
        type: 'raftFrame',
        shardId: 1,
        frame: { requestId: 'r1', to: 2, from: '1', _shardId: 1, msg: { type: 'appendEntries' } },
      },
    },
    {
      peerId: 'n3',
      message: {
        type: 'raftFrame',
        shardId: 1,
        frame: { requestId: 'r2', to: '3', from: '1', _shardId: 1 },
      },
    },
  ]);
  const before = sent.length;
  partitioned.add('1-n3');
  await assert.rejects(
    () => transport.send('1', [{ to: 3, _shardId: 1 }]),
    /partitioned for group 1/,
  );
  assert.equal(sent.length, before);

  const invalid: unknown[] = [
    [null],
    ['x'],
    [{ to: 2 }],
    [{ _shardId: 1 }],
    [{ to: 'two', _shardId: 1 }],
    [{ to: 2, _shardId: '1' }],
    [{ to: 2, _shardId: 1.5 }],
    [{ to: 99, _shardId: 1 }],
    [{ to: 2, _shardId: 'not-number' }],
  ];
  for (const messages of invalid) {
    await assert.rejects(() => transport.send('1', messages as unknown as readonly unknown[]));
  }
  const noPartition = new ClusterRaftTransport({
    identity: IDENTITY,
    nodeId: 'n2',
    sendFrame: () => undefined,
  });
  await noPartition.send('2', [{ to: 3, _shardId: 4 }]);
});

test('cluster raft transport delivers inbound frames and honours offMessage and partitions', () => {
  const received: Array<{ readonly shardId: number; readonly message: ClusterRaftWire }> = [];
  let partitioned = false;
  const transport = new ClusterRaftTransport({
    identity: IDENTITY,
    nodeId: 'n2',
    sendFrame: () => undefined,
    isPartitioned: () => partitioned,
  });
  const handler = (shardId: number, message: ClusterRaftWire): void => {
    received.push({ shardId, message });
  };
  transport.onMessage(handler);
  transport.deliver('n1', { type: 'raftFrame', shardId: 3, frame: { requestId: 'r1', from: '9' } });
  assert.deepEqual(received, [
    { shardId: 3, message: { requestId: 'r1', from: '1' } },
  ]);
  transport.deliver('ghost', { type: 'raftFrame', shardId: 3, frame: { requestId: 'r2' } });
  transport.deliver('n1', {
    type: 'raftFrame',
    shardId: 3,
    frame: null as unknown as ClusterRaftWire,
  });
  transport.deliver('n1', {
    type: 'raftFrame',
    shardId: 3,
    frame: 'bad' as unknown as ClusterRaftWire,
  });
  partitioned = true;
  transport.deliver('n1', { type: 'raftFrame', shardId: 3, frame: { requestId: 'r3' } });
  assert.equal(received.length, 1);
  partitioned = false;
  transport.offMessage(handler);
  transport.deliver('n3', { type: 'raftFrame', shardId: 3, frame: { requestId: 'r4' } });
  assert.equal(received.length, 1);
  transport.onMessage(handler);
  const second: RaftFrameMessage = { type: 'raftFrame', shardId: 2, frame: { requestId: 'r5' } };
  transport.deliver('n3', second);
  assert.equal(received.length, 2);
  assert.equal(received[1]?.shardId, 2);
});

test('cluster raft transport preserves buffer payloads across JSON-style framing', async () => {
  const sent: RaftFrameMessage[] = [];
  const sender = new ClusterRaftTransport({
    identity: IDENTITY,
    nodeId: 'n1',
    sendFrame: (_peerId, message) => {
      sent.push(message);
    },
  });
  const raw = Buffer.from('snapshot-bytes');
  await sender.send('1', [
    {
      requestId: 'buf-1',
      to: 2,
      _shardId: 1,
      msg: {
        payload: {
          data: raw,
          list: [Buffer.from('chunk'), 7, 'text', null],
          tagged: { __clusterRaftBuffer: 42 },
        },
      },
    },
  ]);
  const frame = sent[0]?.frame as Record<string, unknown>;
  assert.deepEqual(frame['msg'], {
    payload: {
      data: { __clusterRaftBuffer: raw.toString('base64') },
      list: [{ __clusterRaftBuffer: Buffer.from('chunk').toString('base64') }, 7, 'text', null],
      tagged: { __clusterRaftBuffer: 42 },
    },
  });
  const received: ClusterRaftWire[] = [];
  const receiver = new ClusterRaftTransport({
    identity: IDENTITY,
    nodeId: 'n2',
    sendFrame: () => undefined,
  });
  receiver.onMessage((_shardId, message) => {
    received.push(message);
  });
  receiver.deliver('n1', sent[0] as RaftFrameMessage);
  const payload = (received[0]?.['msg'] as Record<string, unknown>)['payload'] as Record<
    string,
    unknown
  >;
  assert.equal(Buffer.isBuffer(payload['data']), true);
  assert.deepEqual(payload['data'], raw);
  const list = payload['list'] as unknown[];
  assert.equal(Buffer.isBuffer(list[0]), true);
  assert.deepEqual(list[0], Buffer.from('chunk'));
  assert.deepEqual(payload['tagged'], { __clusterRaftBuffer: 42 });
});

test('cluster raft transport propagates asynchronous send failures', async () => {
  const transport = new ClusterRaftTransport({
    identity: IDENTITY,
    nodeId: 'n1',
    sendFrame: async () => {
      await Promise.resolve();
      throw new Error('link down');
    },
  });
  await assert.rejects(
    () => transport.send('1', [{ to: 2, _shardId: 1 }]),
    /link down/,
  );
  const partitioned = new ClusterRaftTransport({
    identity: IDENTITY,
    nodeId: 'n1',
    sendFrame: () => undefined,
    isPartitioned: (groupId) => groupId === '9',
  });
  await assert.rejects(
    () => partitioned.send('1', [{ to: 2, _shardId: 9 }]),
    /partitioned for group 9/,
  );
});

test('cluster raft transport identifies numeric identity for each member', () => {
  const identities = ['n1', 'n2', 'n3'].map(
    (nodeId) =>
      new ClusterRaftTransport({ identity: IDENTITY, nodeId, sendFrame: () => undefined }).numericId,
  );
  assert.deepEqual(identities, [1, 2, 3]);
  const reversed: RaftNodeIdentity = assignNodeNumbers(['n3', 'n2', 'n1']);
  assert.equal(reversed.numericByNodeId.get('n3'), 3);
});
