import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { encodeClusterFrame, CLUSTER_PROTOCOL_VERSION, type ClusterMessage } from '../src/cluster/protocol.ts';
import { ClusterTransport, ClusterTransportError } from '../src/cluster/transport.ts';

function echoHandler(reply: ClusterMessage | null): (from: string, message: ClusterMessage) => Promise<ClusterMessage | null> {
  return async (_from, message) => {
    if (message.type === 'forwardCommand') {
      return {
        type: 'forwardCommandReply',
        ok: true,
        result: {
          ok: true,
          key: 'k',
          value: 'v',
          previous: null,
          applied: 1,
          term: 1,
          fencingToken: '1:1',
          duplicate: false,
        },
      };
    }
    if (reply === null) return null;
    return reply;
  };
}

const voteMessage: ClusterMessage = {
  type: 'requestVote',
  groupId: '1',
  term: 1,
  candidateId: 'c',
  lastLogIndex: 0,
  lastLogTerm: 0,
};

const voteReply: ClusterMessage = { type: 'requestVoteReply', term: 1, granted: true };

test('transport exchanges multiplexed requests over a real TCP link', async () => {
  const server = new ClusterTransport({
    nodeId: 'server',
    host: '127.0.0.1',
    port: 0,
    peers: [],
    handler: async (_from, message) => {
      if (message.type === 'requestVote') {
        return { type: 'requestVoteReply', term: message.term + 1, granted: message.candidateId === 'good' };
      }
      return null;
    },
  });
  const serverPort = await server.start();
  assert.equal(server.boundPort, serverPort);
  const client = new ClusterTransport({
    nodeId: 'client',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'server', host: '127.0.0.1', port: serverPort }],
    handler: echoHandler(null),
  });
  await client.start();
  try {
    const replies = await Promise.all([
      client.request('server', voteMessage, 1000),
      client.request('server', { ...voteMessage, candidateId: 'bad' }, 1000),
      client.request('server', { ...voteMessage, candidateId: 'good' }, 1000),
    ]);
    assert.deepEqual(replies[0], { type: 'requestVoteReply', term: 2, granted: false });
    assert.deepEqual(replies[1], { type: 'requestVoteReply', term: 2, granted: false });
    assert.deepEqual(replies[2], { type: 'requestVoteReply', term: 2, granted: true });
    await assert.rejects(
      () => client.request('server', { type: 'forwardRead', groupId: '1', key: 'k', consistency: 'auto' }, 50),
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_TIMEOUT',
    );
    await assert.rejects(
      () => server.request('unknown', voteMessage, 1000),
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_UNKNOWN_PEER',
    );
    await assert.rejects(
      () => server.start(),
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_ALREADY_STARTED',
    );
  } finally {
    await client.close();
    await server.close();
  }
  await assert.rejects(
    () => client.request('server', voteMessage, 100),
    (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_CLOSED',
  );
});

test('transport maps handler failures and malformed incoming frames', async () => {
  let mode = 'throw-error';
  const server = new ClusterTransport({
    nodeId: 'server',
    host: '127.0.0.1',
    port: 0,
    peers: [],
    handler: async () => {
      if (mode === 'throw-error') throw new Error('boom');
      if (mode === 'throw-value') throw 'raw-failure';
      if (mode === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return voteReply;
      }
      return voteReply;
    },
  });
  const port = await server.start();
  const client = new ClusterTransport({
    nodeId: 'client',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'server', host: '127.0.0.1', port }],
    handler: echoHandler(voteReply),
  });
  await client.start();
  try {
    await assert.rejects(
      () => client.request('server', voteMessage, 1000),
      (error: unknown) =>
        error instanceof ClusterTransportError && error.code === 'E_INTERNAL' && /boom/.test(error.message),
    );
    mode = 'throw-value';
    await assert.rejects(
      () => client.request('server', voteMessage, 1000),
      (error: unknown) =>
        error instanceof ClusterTransportError &&
        error.code === 'E_INTERNAL' &&
        /cluster handler failed/.test(error.message),
    );
    mode = 'slow';
    await assert.rejects(
      () => client.request('server', voteMessage, 20),
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_TIMEOUT',
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    mode = 'ok';
    assert.deepEqual(await client.request('server', voteMessage, 1000), voteReply);

    const raw = connect({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => raw.once('connect', () => resolve()));
    const closed = new Promise<void>((resolve) => raw.once('close', () => resolve()));
    const garbage = Buffer.alloc(8);
    garbage.writeUInt32BE(32 * 1024 * 1024, 0);
    raw.write(garbage);
    await closed;
    assert.deepEqual(await client.request('server', voteMessage, 1000), voteReply);
  } finally {
    await client.close();
    await server.close();
  }
});

test('transport rejects bad peer frames, failed connects and pending calls on close', async () => {
  const portClosed = await (async () => {
    const temporary = createServer();
    await new Promise<void>((resolve) => temporary.listen(0, '127.0.0.1', () => resolve()));
    const address = temporary.address() as { port: number };
    await new Promise<void>((resolve) => temporary.close(() => resolve()));
    return address.port;
  })();
  const client = new ClusterTransport({
    nodeId: 'client',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'dead', host: '127.0.0.1', port: portClosed }],
    handler: echoHandler(null),
  });
  await client.start();
  try {
    await assert.rejects(
      () => client.request('dead', voteMessage, 1000),
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_CONNECT_FAILED',
    );
  } finally {
    await client.close();
  }

  let rawServer: Server | null = createServer((socket: Socket) => {
    socket.once('data', () => {
      const bad = Buffer.from('not-a-valid-frame', 'utf8');
      const frame = Buffer.alloc(8 + bad.length);
      frame.writeUInt32BE(bad.length, 0);
      frame.writeUInt32BE(0, 4);
      bad.copy(frame, 8);
      socket.write(frame);
    });
  });
  await new Promise<void>((resolve) => rawServer?.listen(0, '127.0.0.1', () => resolve()));
  const rawPort = (rawServer.address() as { port: number }).port;
  const client2 = new ClusterTransport({
    nodeId: 'client2',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'raw', host: '127.0.0.1', port: rawPort }],
    handler: echoHandler(null),
  });
  await client2.start();
  try {
    await assert.rejects(
      () => client2.request('raw', voteMessage, 1000),
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_PROTOCOL',
    );
  } finally {
    await client2.close();
    await new Promise<void>((resolve) => rawServer?.close(() => resolve()));
    rawServer = null;
  }

  const dropHolder: { socket: Socket | null } = { socket: null };
  const dropServer = createServer((socket) => {
    dropHolder.socket = socket;
  });
  await new Promise<void>((resolve) => dropServer.listen(0, '127.0.0.1', () => resolve()));
  const dropPort = (dropServer.address() as { port: number }).port;
  const client3 = new ClusterTransport({
    nodeId: 'client3',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'drop', host: '127.0.0.1', port: dropPort }],
    handler: echoHandler(null),
  });
  await client3.start();
  try {
    const pending = client3.request('drop', voteMessage, 5000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    dropHolder.socket?.destroy();
    await assert.rejects(
      () => pending,
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_CLOSED',
    );
    const timedOut = client3.request('drop', voteMessage, 20);
    await assert.rejects(
      () => timedOut,
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_TIMEOUT',
    );
    // The late close after the caller already timed out has no pending call to fail.
    await new Promise((resolve) => setTimeout(resolve, 30));
    dropHolder.socket?.destroy();
  } finally {
    await client3.close();
    await new Promise<void>((resolve) => dropServer.close(() => resolve()));
  }
});

test('transport accepts raw valid frames and skips null replies', async () => {
  let received: ClusterMessage | null = null;
  const server = new ClusterTransport({
    nodeId: 'server',
    host: '127.0.0.1',
    port: 0,
    peers: [],
    handler: async (_from, message) => {
      received = message;
      return null;
    },
  });
  const port = await server.start();
  const socket = connect({ host: '127.0.0.1', port });
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  try {
    socket.write(
      encodeClusterFrame({ version: CLUSTER_PROTOCOL_VERSION, from: 'raw', rpcId: 9, message: voteMessage }),
    );
    const deadline = Date.now() + 2000;
    while (received === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(received, voteMessage);
  } finally {
    socket.destroy();
    await server.close();
  }
});

test('transport rejects an occupied listen port and fails pending calls on close', async () => {
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
  const occupied = (blocker.address() as { port: number }).port;
  const conflicting = new ClusterTransport({
    nodeId: 'conflict',
    host: '127.0.0.1',
    port: occupied,
    peers: [],
    handler: async () => null,
  });
  try {
    await assert.rejects(
      () => conflicting.start(),
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_LISTEN_FAILED',
    );
    await conflicting.close();
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }

  const held: Socket[] = [];
  const holdServer = createServer((socket) => {
    held.push(socket);
  });
  await new Promise<void>((resolve) => holdServer.listen(0, '127.0.0.1', () => resolve()));
  const holdPort = (holdServer.address() as { port: number }).port;
  const client = new ClusterTransport({
    nodeId: 'client',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'hold', host: '127.0.0.1', port: holdPort }],
    handler: async () => null,
  });
  await client.start();
  try {
    const pending = client.request('hold', voteMessage, 5000);
    for (let attempt = 0; attempt < 100 && held.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(held.length, 1);
    await client.close();
    await assert.rejects(
      () => pending,
      (error: unknown) => error instanceof ClusterTransportError && error.code === 'E_CLOSED',
    );
  } finally {
    await client.close();
    for (const socket of held) socket.destroy();
    await new Promise<void>((resolve) => holdServer.close(() => resolve()));
  }
});

test('transport tolerates reset sockets and unserializable handler replies', async () => {
  const hiding = createServer((socket: Socket) => {
    socket.once('data', () => {
      socket.resetAndDestroy();
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => hiding.listen(0, '127.0.0.1', () => resolve()));
  const hidingPort = (hiding.address() as { port: number }).port;
  const resetClient = new ClusterTransport({
    nodeId: 'reset-client',
    host: '127.0.0.1',
    port: 0,
    peers: [{ nodeId: 'hiding', host: '127.0.0.1', port: hidingPort }],
    handler: async () => null,
  });
  await resetClient.start();
  try {
    await assert.rejects(
      () => resetClient.request('hiding', voteMessage, 2000),
      (error: unknown) =>
        error instanceof ClusterTransportError &&
        (error.code === 'E_CLOSED' || error.code === 'E_TIMEOUT'),
    );
  } finally {
    await resetClient.close();
    await new Promise<void>((resolve) => hiding.close(() => resolve()));
  }

  const circular: Record<string, unknown> = { type: 'rpcError', code: 'E_X', detail: 'x' };
  circular['self'] = circular;
  const broken = new ClusterTransport({
    nodeId: 'broken',
    host: '127.0.0.1',
    port: 0,
    peers: [],
    handler: async () => circular as unknown as ClusterMessage,
  });
  const brokenPort = await broken.start();
  const rawClient = connect({ host: '127.0.0.1', port: brokenPort });
  await new Promise<void>((resolve) => rawClient.once('connect', () => resolve()));
  const closed = new Promise<void>((resolve) => rawClient.once('close', () => resolve()));
  try {
    rawClient.write(
      encodeClusterFrame({
        version: CLUSTER_PROTOCOL_VERSION,
        from: 'raw',
        rpcId: 1,
        message: voteMessage,
      }),
    );
    await closed;
  } finally {
    rawClient.destroy();
    await broken.close();
  }

  const resettingServer = new ClusterTransport({
    nodeId: 'resetting-server',
    host: '127.0.0.1',
    port: 0,
    peers: [],
    handler: async () => voteReply,
  });
  const resettingPort = await resettingServer.start();
  const rawReset = connect({ host: '127.0.0.1', port: resettingPort });
  await new Promise<void>((resolve) => rawReset.once('connect', () => resolve()));
  try {
    rawReset.resetAndDestroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await resettingServer.close();
  }
});
