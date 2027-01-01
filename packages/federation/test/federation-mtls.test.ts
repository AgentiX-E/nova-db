import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHLC, hlcToKey } from '@agentix-e/db-federation';
import { TcpSecureTransport } from '@agentix-e/db-federation/transport';
import type { FederationConfig } from '@agentix-e/novadb-specs';
import { NovaError } from '@agentix-e/novadb-node';
import { ClusterNode, type ClusterNodeConfig, type RaftConfig } from '@agentix-e/novadb-cluster';
import {
  FederationConfigError,
  FederationSecureTransport,
  FEDERATION_RPC_PROTOCOL,
  FEDERATION_RPC_TYPE,
  createFederationExtension,
  parseFederationConfig,
  type FederationRpcHandler,
  type ResolvedFederationConfig,
  type ResolvedFederationPeer,
  type ResolvedFederationTls,
} from '../src/index.ts';
import { FederationRuntime } from '../src/federation-runtime.ts';
import {
  createMtlsFixtures,
  writeFixtureFile,
  type MtlsFixtures,
  type MtlsNodeFixture,
} from './mtls-fixtures.ts';

const FAST_RAFT: Partial<RaftConfig> = {
  electionTimeoutMs: 150,
  heartbeatIntervalMs: 30,
  leaseDurationMs: 100,
  rpcTimeoutMs: 300,
  snapshotThresholdEntries: 1000,
  tickIntervalMs: 10,
};

const fixtures = createMtlsFixtures(['raft-node-1', 'raft-node-2', 'raft-node-3']);
const rogue = createMtlsFixtures(['raft-node-1']);
process.on('exit', () => {
  fixtures.cleanup();
  rogue.cleanup();
});

function nodeOf(set: MtlsFixtures, commonName: string): MtlsNodeFixture {
  const material = set.nodes[commonName];
  if (material === undefined) throw new Error(`missing mTLS fixture ${commonName}`);
  return material;
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

let portCursor = 63200;

function freePort(): Promise<number> {
  for (;;) {
    const port = portCursor;
    portCursor += 1;
    if (port > 64000) throw new Error('no stable test port above the ephemeral range');
    const attempt = new Promise<number | null>((resolve) => {
      const server = createNetServer();
      server.once('error', () => resolve(null));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
    });
    return attempt.then((bound) => {
      if (bound !== null) return bound;
      return freePort();
    });
  }
}


function tlsFor(node: 'raft-node-1' | 'raft-node-2' | 'raft-node-3', port: number) {
  const material = nodeOf(fixtures, node);
  return {
    cert: material.certPem,
    key: material.keyPem,
    ca: fixtures.caPem,
    port,
  };
}

function secureConfig(overrides: Partial<FederationConfig>): ResolvedFederationConfig {
  return parseFederationConfig({
    clusterId: 'dc1',
    authToken: 'fed-secret',
    topology: 'active-active',
    acceptLocalWrites: true,
    peers: [{ clusterId: 'dc2', url: 'https://127.0.0.1:7442' }],
    tls: tlsFor('raft-node-1', 7441),
    ...overrides,
  });
}

function isFederationConfigError(error: unknown): boolean {
  return error instanceof FederationConfigError;
}

async function waitFor<T>(
  probe: () => Promise<T | null> | T | null,
  label: string,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function request(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ readonly status: number; readonly json: Record<string, unknown> | null }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

function resultsOf(reply: { readonly json: Record<string, unknown> | null }): Record<string, unknown> {
  return reply.json?.['results'] as Record<string, unknown>;
}

function peerOf(config: ResolvedFederationConfig, index = 0): ResolvedFederationPeer {
  return config.peers[index] as ResolvedFederationPeer;
}

function tlsOf(config: ResolvedFederationConfig): ResolvedFederationTls {
  return config.tls as ResolvedFederationTls;
}

function rpcPayload(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function rawFrame(
  transport: TcpSecureTransport,
  source: string,
  target: string,
  payload: Uint8Array,
  counter: number,
): Promise<boolean> {
  return transport.send({
    messageId: `raw:${counter}`,
    sourcePeerId: source,
    targetPeerId: target,
    payload,
    timestamp: makeHLC(BigInt(Date.now()), 0, source),
    createdAt: Date.now(),
    type: FEDERATION_RPC_TYPE,
  });
}

test('federation TLS configuration validates PEM material, transport ids and https peers', () => {
  const valid = secureConfig({});
  assert.equal(valid.tls?.transportNodeId, 1);
  assert.deepEqual(valid.tls?.peerNodeIds, { dc2: 2 });
  assert.equal(valid.tls?.host, '127.0.0.1');
  assert.equal(valid.tls?.port, 7441);
  assert.equal(valid.tls?.cert, nodeOf(fixtures, 'raft-node-1').certPem);

  const explicit = parseFederationConfig({
    clusterId: 'home',
    authToken: 't',
    transportNodeId: 5,
    peers: [{ clusterId: 'mirror', url: 'https://h.example', transportNodeId: 7 }],
    tls: {
      cert: nodeOf(fixtures, 'raft-node-1').certPem,
      key: nodeOf(fixtures, 'raft-node-1').keyPem,
      ca: fixtures.caPem,
      host: '0.0.0.0',
      port: 8443,
    },
  });
  assert.equal(explicit.tls?.transportNodeId, 5);
  assert.deepEqual(explicit.tls?.peerNodeIds, { mirror: 7 });
  assert.equal(explicit.tls?.host, '0.0.0.0');

  const digits = parseFederationConfig({
    clusterId: 'dc0',
    authToken: 't',
    peers: [{ clusterId: 'dcbig99999999999999999', url: 'http://h' }],
  });
  assert.equal(digits.tls, null);
  const noTls = parseFederationConfig({
    clusterId: 'home',
    authToken: 't',
    peers: [{ clusterId: 'm1', url: 'http://h/base' }],
  });
  assert.equal(noTls.tls, null);
  const zeroDigits = parseFederationConfig({
    clusterId: 'dc1',
    authToken: 't',
    peers: [{ clusterId: 'a0', url: 'http://h:1' }],
  });
  assert.equal(zeroDigits.tls, null);

  const baseTls = tlsFor('raft-node-1', 7441);
  const bad: unknown[] = [
    { ...validBase(), tls: 'yes' },
    { ...validBase(), tls: {} },
    { ...validBase(), tls: { ...baseTls, cert: 7 } },
    { ...validBase(), tls: { ...baseTls, cert: 'not-a-pem' } },
    { ...validBase(), tls: { ...baseTls, key: '' } },
    { ...validBase(), tls: { ...baseTls, key: nodeOf(fixtures, 'raft-node-2').keyPem } },
    { ...validBase(), tls: { ...baseTls, ca: 'not-a-pem' } },
    { ...validBase(), tls: { ...baseTls, host: '' } },
    { ...validBase(), tls: { ...baseTls, host: 5 } },
    { ...validBase(), tls: { ...baseTls, port: undefined } },
    { ...validBase(), tls: { ...baseTls, port: 0 } },
    { ...validBase(), tls: { ...baseTls, port: 65536 } },
    { ...validBase(), transportNodeId: 0 },
    { ...validBase(), transportNodeId: '1' },
    { ...validBase(), transportNodeId: 2_147_483_648 },
    { ...validBase(), transportNodeId: 1.5 },
    {
      clusterId: 'dc1',
      authToken: 't',
      peers: [{ clusterId: 'dc2', url: 'https://127.0.0.1:1', transportNodeId: 0 }],
    },
    {
      clusterId: 'home',
      authToken: 't',
      peers: [{ clusterId: 'mirror', url: 'https://h:1' }],
      tls: baseTls,
    },
    {
      clusterId: 'dc1',
      authToken: 't',
      peers: [{ clusterId: 'mirror', url: 'https://h:1' }],
      tls: baseTls,
    },
    {
      clusterId: 'dc1',
      authToken: 't',
      peers: [{ clusterId: 'other1', url: 'https://h:1' }],
      tls: baseTls,
    },
    {
      clusterId: 'dc1',
      authToken: 't',
      peers: [{ clusterId: 'dc2', url: 'http://h:1' }],
      tls: baseTls,
    },
    {
      clusterId: 'dc1',
      authToken: 't',
      peers: [{ clusterId: 'dc2', url: 'https://h:1/base' }],
      tls: baseTls,
    },
    {
      clusterId: 'dc1',
      authToken: 't',
      peers: [{ clusterId: 'a0', url: 'https://h:1' }],
      tls: baseTls,
    },
  ];
  for (const candidate of bad) {
    assert.throws(() => parseFederationConfig(candidate as FederationConfig), isFederationConfigError);
  }
  function validBase(): Record<string, unknown> {
    return {
      clusterId: 'dc1',
      authToken: 't',
      peers: [{ clusterId: 'dc2', url: 'https://h:1' }],
      tls: baseTls,
    };
  }
});


function secureTransport(
  config: ResolvedFederationConfig,
  handler: FederationRpcHandler,
): FederationSecureTransport {
  return new FederationSecureTransport({
    clusterId: config.clusterId,
    tls: tlsOf(config),
    peers: config.peers,
    timeoutMs: config.timeoutMs,
    handler,
  });
}

async function waitConnected(
  client: FederationSecureTransport,
  peer: ResolvedFederationPeer,
  label: string,
): Promise<void> {
  await waitFor(async () => {
    try {
      await client.post(peer, '/ok', { probe: true });
      return true;
    } catch {
      return null;
    }
  }, label);
}

test('secure transport exchanges RPC frames over mTLS and maps handler failures', async () => {
  const p1 = await freePort();
  const p2 = await freePort();
  const portPeer = await freePort();
  const unreachablePort = await freePort();
  const serverConfig = parseFederationConfig({
    clusterId: 'dc2',
    authToken: 'shared-token',
    peers: [{ clusterId: 'dc1', url: `https://127.0.0.1:${p1}` }],
    tls: tlsFor('raft-node-2', p2),
  });
  const clientConfig = parseFederationConfig({
    clusterId: 'dc1',
    authToken: 'shared-token',
    peers: [{ clusterId: 'dc2', url: `https://127.0.0.1:${p2}` }],
    tls: tlsFor('raft-node-1', p1),
    timeoutMs: 300,
  });
  const server = secureTransport(serverConfig, async (path, body, authorization, header) => {
    if (path === '/ok') {
      return { body, authorization: authorization ?? null, header: header ?? null };
    }
    if (path === '/nova') throw new NovaError('E_FEDERATION_FORBIDDEN', 'denied');
    if (path === '/error') throw new Error('boom');
    if (path === '/string') return Promise.reject('raw-failure');
    if (path === '/slow') {
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { slow: true };
    }
    if (path === '/hang') return new Promise(() => undefined);
    return { path };
  });
  const client = secureTransport(clientConfig, async () => ({}));
  const peer = peerOf(clientConfig);
  try {
    await server.start();
    await client.start();
    await waitConnected(client, peer, 'mtls client connection');
    const first = await client.post(peer, '/ok', { ping: 1 });
    assert.deepEqual(first, {
      body: { ping: 1 },
      authorization: 'Bearer shared-token',
      header: '1',
    });
    await assert.rejects(
      () => client.post(peer, '/nova', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_FORBIDDEN' &&
        error.status === 403,
    );
    await assert.rejects(
      () => client.post(peer, '/error', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        error.message.includes('boom'),
    );
    await assert.rejects(
      () => client.post(peer, '/string', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        error.message.includes('raw-failure'),
    );
    await assert.rejects(
      () => client.post(peer, '', {}),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_FEDERATION_PROTOCOL',
    );
    await assert.rejects(
      () => client.post(peer, '/slow', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        error.message.includes('timed out'),
    );
    const hanging = client.post(peer, '/hang', {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    await client.stop();
    await assert.rejects(
      () => hanging,
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        error.message.includes('stopped'),
    );
    await assert.rejects(
      () => client.post(peer, '/ok', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        error.message.includes('stopped'),
    );
    await client.stop();
  } finally {
    await client.stop();
    await server.stop();
  }

  // A peer URL without an explicit port falls back to 443, and stopping an
  // unstarted transport is idempotent.
  const defaultPortConfig = parseFederationConfig({
    clusterId: 'dc1',
    authToken: 'shared-token',
    peers: [{ clusterId: 'dc2', url: 'https://127.0.0.1' }],
    tls: tlsFor('raft-node-1', portPeer),
  });
  const dormant = secureTransport(defaultPortConfig, async () => ({}));
  await dormant.stop();
  await dormant.stop();

  const unreachableConfig = parseFederationConfig({
    clusterId: 'dc1',
    authToken: 'shared-token',
    peers: [{ clusterId: 'dc2', url: `https://127.0.0.1:${unreachablePort}` }],
    tls: tlsFor('raft-node-1', await freePort()),
    timeoutMs: 200,
  });
  const unreachable = secureTransport(unreachableConfig, async () => ({}));
  try {
    await unreachable.start();
    await assert.rejects(
      () => unreachable.post(peerOf(unreachableConfig), '/ok', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        error.message.includes('unreachable'),
    );
  } finally {
    await unreachable.stop();
  }
});

interface RawPeer {
  readonly transport: TcpSecureTransport;
  readonly messages: Array<Record<string, unknown>>;
  readonly stop: () => Promise<void>;
}

async function startRawPeer(options: {
  readonly clusterId: string;
  readonly certNode: 'raft-node-1' | 'raft-node-2' | 'raft-node-3';
  readonly transportNodeId: number;
  readonly port: number;
  readonly peerClusterId: string;
  readonly peerPort: number;
  readonly peerNodeId: number;
}): Promise<RawPeer> {
  const material = nodeOf(fixtures, options.certNode);
  const transport = new TcpSecureTransport({
    nodeId: options.clusterId,
    transportNodeId: options.transportNodeId,
    listen: { host: '127.0.0.1', port: options.port },
    peers: [
      {
        nodeId: options.peerClusterId,
        host: '127.0.0.1',
        port: options.peerPort,
        transportNodeId: options.peerNodeId,
      },
    ],
    tls: { cert: material.certPem, key: material.keyPem, ca: fixtures.caPem },
  });
  const messages: Array<Record<string, unknown>> = [];
  transport.onMessage((message) => {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(message.payload).toString('utf8'));
      if (typeof parsed === 'object' && parsed !== null) {
        messages.push(parsed as Record<string, unknown>);
      }
    } catch {
      messages.push({ invalid: true });
    }
  });
  await transport.start();
  await transport.reconnect(options.peerClusterId);
  return { transport, messages, stop: () => transport.stop() };
}

test('secure transport authenticates and rejects malformed inbound request frames', async () => {
  const p1 = await freePort();
  const p2 = await freePort();
  const p3 = await freePort();
  const serverConfig = parseFederationConfig({
    clusterId: 'dc2',
    authToken: 'shared-token',
    peers: [
      { clusterId: 'dc1', url: `https://127.0.0.1:${p1}` },
      { clusterId: 'dc3', url: `https://127.0.0.1:${p3}` },
    ],
    tls: tlsFor('raft-node-2', p2),
  });
  const server = secureTransport(serverConfig, async (path, body, authorization, header) => ({
    path,
    body,
    authorization: authorization ?? null,
    header: header ?? null,
  }));
  try {
    await server.start();
    const raw = await startRawPeer({
      clusterId: 'dc3',
      certNode: 'raft-node-3',
      transportNodeId: 3,
      port: p3,
      peerClusterId: 'dc2',
      peerPort: p2,
      peerNodeId: 2,
    });
    try {
      let counter = 1;
      const sendRaw = (payload: Uint8Array): Promise<boolean> =>
        rawFrame(raw.transport, 'dc3', 'dc2', payload, counter++);
      await waitFor(
        async () =>
          (await sendRaw(rpcPayload({ protocol: FEDERATION_RPC_PROTOCOL, kind: 'request', id: 'warm', path: '/ok' })))
            ? true
            : null,
        'raw peer connection',
      );
      await sendRaw(new TextEncoder().encode('{not-json'));
      await sendRaw(new TextEncoder().encode('42'));
      await sendRaw(rpcPayload({ protocol: 2, kind: 'request', id: 'x', path: '/ok' }));
      await sendRaw(rpcPayload({ protocol: FEDERATION_RPC_PROTOCOL, kind: 'weird' }));
      await sendRaw(rpcPayload({ protocol: FEDERATION_RPC_PROTOCOL, kind: 'request', path: '/ok' }));
      await sendRaw(rpcPayload({ protocol: FEDERATION_RPC_PROTOCOL, kind: 'request', id: 7, path: '/ok' }));
      await sendRaw(
        rpcPayload({ protocol: FEDERATION_RPC_PROTOCOL, kind: 'request', id: 'r1', path: '', body: 1 }),
      );
      const emptyPath = await waitFor(() => {
        const reply = raw.messages.find((message) => message['id'] === 'r1');
        return reply ?? null;
      }, 'reply for empty path');
      assert.equal(emptyPath['ok'], false);
      assert.equal(emptyPath['status'], 400);
      assert.match(String(emptyPath['detail']), /requires a path/);
      await sendRaw(
        rpcPayload({ protocol: FEDERATION_RPC_PROTOCOL, kind: 'request', id: 'r2', path: '/ok', body: 2 }),
      );
      const anonymous = await waitFor(() => {
        const reply = raw.messages.find((message) => message['id'] === 'r2');
        return reply ?? null;
      }, 'reply for missing auth fields');
      assert.deepEqual(anonymous['reply'], undefined);
      assert.equal(anonymous['ok'], true);
      assert.deepEqual(anonymous['result'], {
        path: '/ok',
        body: 2,
        authorization: null,
        header: null,
      });
      await sendRaw(
        rpcPayload({
          protocol: FEDERATION_RPC_PROTOCOL,
          kind: 'request',
          id: 'r3',
          path: '/ok',
          body: 3,
          authorization: 'Bearer shared-token',
          header: '1',
        }),
      );
      const authenticated = await waitFor(() => {
        const reply = raw.messages.find((message) => message['id'] === 'r3');
        return reply ?? null;
      }, 'reply for authenticated request');
      assert.deepEqual(authenticated['result'], {
        path: '/ok',
        body: 3,
        authorization: 'Bearer shared-token',
        header: '1',
      });
    } finally {
      await raw.stop();
    }
  } finally {
    await server.stop();
  }
});

interface ReplyQueue {
  readonly messages: Array<Record<string, unknown>>;
  readonly setMode: (mode: string) => void;
  readonly stop: () => Promise<void>;
}

async function startReplyPeer(options: {
  readonly port: number;
  readonly clientPort: number;
}): Promise<ReplyQueue> {
  const material = nodeOf(fixtures, 'raft-node-2');
  const transport = new TcpSecureTransport({
    nodeId: 'dc2',
    transportNodeId: 2,
    listen: { host: '127.0.0.1', port: options.port },
    peers: [{ nodeId: 'dc1', host: '127.0.0.1', port: options.clientPort, transportNodeId: 1 }],
    tls: { cert: material.certPem, key: material.keyPem, ca: fixtures.caPem },
  });
  let mode = 'ok';
  let replyCounter = 1;
  const messages: Array<Record<string, unknown>> = [];
  transport.onMessage((message) => {
    let request: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(message.payload).toString('utf8'));
      if (typeof parsed !== 'object' || parsed === null) return;
      request = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const id = request['id'];
    if (typeof id !== 'string') return;
    const payload = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
    let replyPayload: Uint8Array;
    if (mode === 'invalid-json') replyPayload = new TextEncoder().encode('{bad');
    else if (mode === 'non-object') replyPayload = new TextEncoder().encode('42');
    else if (mode === 'wrong-protocol') replyPayload = payload({ protocol: 2, kind: 'reply', id, ok: true });
    else if (mode === 'bad-kind') replyPayload = payload({ protocol: 1, kind: 'weird', id });
    else if (mode === 'unknown-id') replyPayload = payload({ protocol: 1, kind: 'reply', id: 'other', ok: true });
    else if (mode === 'numeric-id') replyPayload = payload({ protocol: 1, kind: 'reply', id: 7, ok: true });
    else if (mode === 'malformed-ok') replyPayload = payload({ protocol: 1, kind: 'reply', id, ok: 'yes' });
    else if (mode === 'bad-status') replyPayload = payload({ protocol: 1, kind: 'reply', id, ok: false, status: 'no' });
    else if (mode === 'default-detail') replyPayload = payload({ protocol: 1, kind: 'reply', id, ok: false, status: 403 });
    else if (mode === 'explicit-detail') {
      replyPayload = payload({ protocol: 1, kind: 'reply', id, ok: false, status: 401, detail: 'nope' });
    } else replyPayload = payload({ protocol: 1, kind: 'reply', id, ok: true, result: { fine: true } });
    void transport
      .send({
        messageId: `q:${replyCounter++}`,
        sourcePeerId: 'dc2',
        targetPeerId: 'dc1',
        payload: replyPayload,
        timestamp: makeHLC(BigInt(Date.now()), 0, 'dc1'),
        createdAt: Date.now(),
        type: FEDERATION_RPC_TYPE,
      })
      .catch(() => undefined);
    messages.push({ mode, id });
  });
  await transport.start();
  await transport.reconnect('dc1');
  return {
    messages,
    setMode: (next) => {
      mode = next;
    },
    stop: () => transport.stop(),
  };
}

test('secure transport maps malformed and rejecting peer replies to named errors', async () => {
  const rawPort = await freePort();
  const clientPort = await freePort();
  const queue = await startReplyPeer({ port: rawPort, clientPort });
  const config = parseFederationConfig({
    clusterId: 'dc1',
    authToken: 'shared-token',
    peers: [{ clusterId: 'dc2', url: `https://127.0.0.1:${rawPort}` }],
    tls: tlsFor('raft-node-1', clientPort),
    timeoutMs: 150,
  });
  const client = secureTransport(config, async () => ({}));
  const peer = peerOf(config);
  try {
    await client.start();
    queue.setMode('ok');
    await waitFor(async () => {
      try {
        const value = await client.post(peer, '/ok', {});
        return value;
      } catch {
        return null;
      }
    }, 'client connected to reply peer');
    for (const mode of ['invalid-json', 'non-object', 'wrong-protocol', 'bad-kind', 'unknown-id']) {
      queue.setMode(mode);
      await assert.rejects(
        () => client.post(peer, '/ok', {}),
        (error: unknown) =>
          error instanceof NovaError &&
          error.code === 'E_FEDERATION_UNAVAILABLE' &&
          error.message.includes('timed out'),
        `mode ${mode}`,
      );
    }
    queue.setMode('numeric-id');
    await assert.rejects(
      () => client.post(peer, '/ok', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE' &&
        error.message.includes('timed out'),
    );
    for (const mode of ['malformed-ok', 'bad-status']) {
      queue.setMode(mode);
      await assert.rejects(
        () => client.post(peer, '/ok', {}),
        (error: unknown) =>
          error instanceof NovaError &&
          error.code === 'E_FEDERATION_BAD_RESPONSE' &&
          error.message.includes('malformed rpc reply'),
        `mode ${mode}`,
      );
    }
    queue.setMode('default-detail');
    await assert.rejects(
      () => client.post(peer, '/ok', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_FORBIDDEN' &&
        error.message.includes('rejected the rpc'),
    );
    queue.setMode('explicit-detail');
    await assert.rejects(
      () => client.post(peer, '/ok', {}),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_UNAUTHORIZED' && error.message.includes('nope'),
    );
  } finally {
    await client.stop();
    await queue.stop();
  }
});

test('secure transport rejects peers whose certificates are not signed by the federation CA', async () => {
  const serverPort = await freePort();
  const clientPort = await freePort();
  const serverConfig = parseFederationConfig({
    clusterId: 'dc2',
    authToken: 'shared-token',
    peers: [{ clusterId: 'dc1', url: `https://127.0.0.1:${clientPort}` }],
    tls: tlsFor('raft-node-2', serverPort),
  });
  const server = secureTransport(serverConfig, async () => ({}));
  const rogueConfig = parseFederationConfig({
    clusterId: 'dc1',
    authToken: 'shared-token',
    peers: [{ clusterId: 'dc2', url: `https://127.0.0.1:${serverPort}` }],
    tls: {
      cert: nodeOf(rogue, 'raft-node-1').certPem,
      key: nodeOf(rogue, 'raft-node-1').keyPem,
      ca: fixtures.caPem,
      port: clientPort,
    },
    timeoutMs: 200,
  });
  const client = secureTransport(rogueConfig, async () => ({}));
  try {
    await server.start();
    await client.start();
    await assert.rejects(
      () => client.post(peerOf(rogueConfig), '/ok', {}),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_FEDERATION_UNAVAILABLE',
    );
  } finally {
    await client.stop();
    await server.stop();
  }
});

test('runtime mTLS lifecycle, status and secure request dispatch handle every branch', async () => {
  const dir = tempDir('novadb-fed-mtls-runtime-');
  const tlsPort = await freePort();
  const config = secureConfig({
    peers: [{ clusterId: 'dc2', url: 'https://127.0.0.1:7442' }],
    tls: tlsFor('raft-node-1', tlsPort),
  });
  const dump = {
    groupId: '1',
    nodeId: 'h1',
    role: 'leader' as const,
    term: 2,
    appliedIndex: 3,
    commitIndex: 4,
    digest: 'd',
    kv: { alpha: 'one' },
  };
  const runtime = new FederationRuntime({
    config,
    groups: ['1'],
    dataDir: dir,
    propose: () =>
      Promise.resolve({
        ok: true,
        key: 'k',
        value: 'v',
        previous: null,
        applied: 1,
        term: 1,
        fencingToken: '1:1',
        duplicate: false,
      }),
    dump: () => ({ ...dump }),
  });
  try {
    assert.equal(runtime.status().transport, 'mtls');
    const failed = await runtime.sync();
    assert.match(String(failed.peers[0]?.lastError), /not started/);
    await runtime.startTransport();
    await runtime.startTransport();
    const ok = await runtime.handleSecureRequest(
      '/federation/watermark',
      { origin: 'dc2' },
      'Bearer fed-secret',
      '1',
    );
    assert.deepEqual(ok, {
      origin: 'dc1',
      clock: hlcToKey(makeHLC(0n, 0, 'dc1')),
      groups: [
        { groupId: '1', appliedIndex: 3, commitIndex: 4, term: 2, role: 'leader', exportedIndex: 0 },
      ],
    });
    await assert.rejects(
      () => runtime.handleSecureRequest('/federation/watermark', { origin: 'dc2' }, undefined, '1'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_UNAUTHORIZED',
    );
    await assert.rejects(
      () => runtime.handleSecureRequest('/federation/watermark', { origin: 'dc2' }, 'Bearer fed-secret', '0'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_FEDERATION_PROTOCOL',
    );
    await assert.rejects(
      () => runtime.handleSecureRequest('/federation/unknown', {}, 'Bearer fed-secret', '1'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    const digest = await runtime.handleSecureRequest(
      '/federation/digest',
      { origin: 'dc2', groups: ['1'] },
      'Bearer fed-secret',
      '1',
    );
    assert.equal((digest as { origin: string }).origin, 'dc1');
    const keys = await runtime.handleSecureRequest(
      '/federation/bucket-keys',
      { origin: 'dc2', groupId: '1', buckets: [0, 1] },
      'Bearer fed-secret',
      '1',
    );
    assert.equal((keys as { origin: string }).origin, 'dc1');
    await assert.rejects(
      () =>
        runtime.handleSecureRequest(
          '/federation/envelopes',
          { origin: 'dc2', envelopes: [] },
          'Bearer fed-secret',
          '1',
        ),
      (error: unknown) => error instanceof NovaError && error.code === 'E_FEDERATION_PROTOCOL',
    );
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});


function federationHeaders(): Record<string, string> {
  return {
    authorization: 'Bearer fed-secret',
    'x-novadb-federation': '1',
  };
}

function nodeHeaders(): Record<string, string> {
  return { authorization: 'Bearer node-secret' };
}

function nodeConfig(
  nodeId: string,
  dataDir: string,
  federation: FederationConfig,
): ClusterNodeConfig {
  return {
    nodeId,
    host: '127.0.0.1',
    raftPort: 0,
    httpPort: 0,
    peers: [],
    groups: 2,
    dataDir,
    raft: FAST_RAFT,
    operationTimeoutMs: 400,
    authToken: 'node-secret',
    federation: createFederationExtension(federation),
  };
}

async function writeKv(port: number, key: string, value: string): Promise<void> {
  await waitFor(async () => {
    const reply = await request(port, 'POST', '/kv/1', nodeHeaders(), {
      op: 'SET',
      key,
      value,
    });
    return reply.status === 200 ? true : null;
  }, `leader for ${key}`);
}

test('cluster nodes federate over mTLS, refuse the HTTP peer bridge and replicate to a standby', async () => {
  const tls1 = await freePort();
  const tls2 = await freePort();
  const tls3 = await freePort();
  const dir1 = tempDir('novadb-mtls-dc1-');
  const dir2 = tempDir('novadb-mtls-dc2-');
  const dir3 = tempDir('novadb-mtls-dc3-');
  const dc1 = new ClusterNode(
    nodeConfig(
      'n1',
      dir1,
      {
        clusterId: 'dc1',
        authToken: 'fed-secret',
        topology: 'active-active',
        acceptLocalWrites: true,
        peers: [
          { clusterId: 'dc2', url: `https://127.0.0.1:${tls2}` },
          { clusterId: 'dc3', url: `https://127.0.0.1:${tls3}` },
        ],
        buckets: 4,
        maxAttempts: 2,
        batchSize: 2,
        quotaPerMinute: 1_000_000,
        dispatchIntervalMs: 20,
        antiEntropyIntervalMs: 40,
        tls: tlsFor('raft-node-1', tls1),
      },
    ),
  );
  const dc2 = new ClusterNode(
    nodeConfig(
      'n2',
      dir2,
      {
        clusterId: 'dc2',
        authToken: 'fed-secret',
        topology: 'active-active',
        acceptLocalWrites: true,
        peers: [{ clusterId: 'dc1', url: `https://127.0.0.1:${tls1}` }],
        buckets: 4,
        maxAttempts: 2,
        batchSize: 2,
        quotaPerMinute: 1_000_000,
        dispatchIntervalMs: 20,
        antiEntropyIntervalMs: 40,
        tls: tlsFor('raft-node-2', tls2),
      },
    ),
  );
  const dc3 = new ClusterNode(
    nodeConfig(
      'n3',
      dir3,
      {
        clusterId: 'dc3',
        authToken: 'fed-secret',
        topology: 'primary-standby',
        acceptLocalWrites: false,
        peers: [{ clusterId: 'dc1', url: `https://127.0.0.1:${tls1}` }],
        buckets: 4,
        quotaPerMinute: 1_000_000,
        dispatchIntervalMs: 20,
        antiEntropyIntervalMs: 40,
        tls: tlsFor('raft-node-3', tls3),
      },
    ),
  );
  try {
    const [a1, a2, a3] = await Promise.all([dc1.start(), dc2.start(), dc3.start()]);
    const status1 = await request(a1.httpPort, 'GET', '/federation/status', federationHeaders());
    assert.equal(status1.status, 200);
    assert.equal(resultsOf(status1)['transport'], 'mtls');
    for (const path of [
      '/federation/envelopes',
      '/federation/digest',
      '/federation/bucket-keys',
      '/federation/watermark',
    ]) {
      const refused = await request(a1.httpPort, 'POST', path, federationHeaders(), {});
      assert.equal(refused.status, 403, path);
      assert.equal(refused.json?.['code'], 'E_FEDERATION_FORBIDDEN', path);
    }
    await writeKv(a1.httpPort, 'alpha', 'one');
    await waitFor(async () => {
      const reply = await request(a2.httpPort, 'GET', '/kv/1', nodeHeaders());
      const dump = resultsOf(reply)['dump'] as Record<string, unknown>;
      const kv = dump['kv'] as Record<string, string>;
      return kv['alpha'] === 'one' ? true : null;
    }, 'dc2 active-active replication over mTLS');
    await waitFor(async () => {
      const reply = await request(a3.httpPort, 'GET', '/kv/1', nodeHeaders());
      const dump = resultsOf(reply)['dump'] as Record<string, unknown>;
      const kv = dump['kv'] as Record<string, string>;
      return kv['alpha'] === 'one' ? true : null;
    }, 'dc3 standby replication over mTLS');
    await writeKv(a2.httpPort, 'beta', 'two');
    await waitFor(async () => {
      const reply = await request(a1.httpPort, 'GET', '/kv/1', nodeHeaders());
      const dump = resultsOf(reply)['dump'] as Record<string, unknown>;
      const kv = dump['kv'] as Record<string, string>;
      return kv['beta'] === 'two' ? true : null;
    }, 'dc1 receives dc2 writes over mTLS');
    const sync = await request(a1.httpPort, 'POST', '/federation/sync', federationHeaders(), {});
    assert.equal(sync.status, 200);
    const peers = resultsOf(sync)['peers'] as Array<Record<string, unknown>>;
    assert.equal(peers.length, 2);
    for (const peer of peers) {
      assert.equal(peer['lastError'], null);
    }
    // `converged` reflects the digest comparison recorded before repairs run,
    // so a standby that has not received the latest write yet reports false in
    // the round that repairs it. Re-sync until every peer confirms convergence
    // instead of asserting on whichever round happened to run first.
    await waitFor(async () => {
      const reply = await request(a1.httpPort, 'POST', '/federation/sync', federationHeaders(), {});
      assert.equal(reply.status, 200);
      const synced = resultsOf(reply)['peers'] as Array<Record<string, unknown>>;
      if (synced.length !== 2) return null;
      for (const peer of synced) {
        assert.equal(peer['lastError'], null);
        if (peer['converged'] !== true) return null;
      }
      return true;
    }, 'mTLS federation peers converge');
    const standbySync = await request(a3.httpPort, 'POST', '/federation/sync', federationHeaders(), {});
    assert.equal(standbySync.status, 200);
    assert.deepEqual(resultsOf(standbySync)['peers'], []);
    // Foreign-origin writes reach the standby through anti-entropy repair
    // rather than the primary-origin export stream.
    await waitFor(async () => {
      const reply = await request(a3.httpPort, 'GET', '/kv/1', nodeHeaders());
      const dump = resultsOf(reply)['dump'] as Record<string, unknown>;
      const kv = dump['kv'] as Record<string, string>;
      return kv['beta'] === 'two' ? true : null;
    }, 'dc3 standby anti-entropy repair over mTLS');
    await waitFor(async () => {
      const reply = await request(a3.httpPort, 'GET', '/federation/status', federationHeaders());
      const status = resultsOf(reply);
      const subscriptions = status['subscriptions'] as Array<Record<string, unknown>>;
      const entry = subscriptions[0];
      if (entry === undefined || entry['clusterId'] !== 'dc1' || entry['lastError'] !== null) {
        return null;
      }
      if (Number(entry['rounds']) < 1) return null;
      if (entry['lag'] !== 0 || entry['remoteApplied'] !== entry['localApplied']) return null;
      return status;
    }, 'standby watermark subscription over mTLS');
    const readOnly = await request(a3.httpPort, 'POST', '/kv/1', nodeHeaders(), {
      op: 'SET',
      key: 'blocked',
      value: 'x',
    });
    assert.equal(readOnly.status, 409);
    assert.equal(readOnly.json?.['code'], 'E_FEDERATION_READ_ONLY');
  } finally {
    await dc1.close();
    await dc2.close();
    await dc3.close();
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
    rmSync(dir3, { recursive: true, force: true });
  }
});


const REPO_ROOT = new URL('../../..', import.meta.url).pathname;

function cli(args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(
    process.execPath,
    ['packages/federation/bin/novadb-federation.ts', ...args],
    {
      cwd: REPO_ROOT,
      env: { ...env, NOVADB_FEDERATION_AUTH_TOKEN: 'fed-secret' },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
}

test('federation CLI parses mTLS flags, validates pairing and starts an mTLS node', async () => {
  const dir = tempDir('novadb-mtls-cli-');
  const material = nodeOf(fixtures, 'raft-node-1');
  const certPath = writeFixtureFile(dir, 'node.pem', material.certPem);
  const keyPath = writeFixtureFile(dir, 'node.key', material.keyPem);
  const caPath = writeFixtureFile(dir, 'ca.pem', fixtures.caPem);
  const dataDir = tempDir('novadb-mtls-cli-data-');
  const tlsPort = await freePort();
  const peerTlsPort = await freePort();
  const raftPort = await freePort();
  const httpPort = await freePort();
  const baseArgs = [
    '--node-id',
    'n1',
    '--data-dir',
    dataDir,
    '--raft-port',
    String(raftPort),
    '--http-port',
    String(httpPort),
    '--groups',
    '1',
    '--election-timeout-ms',
    '150',
    '--heartbeat-ms',
    '30',
    '--lease-duration-ms',
    '100',
    '--tick-interval-ms',
    '10',
    '--rpc-timeout-ms',
    '300',
    '--federation-cluster-id',
    'dc1',
    '--federation-topology',
    'active-active',
    '--federation-accept-local-writes',
    'true',
    '--federation-peer',
    `dc2@https://127.0.0.1:${peerTlsPort}`,
    '--federation-buckets',
    '2',
    '--federation-dispatch-ms',
    '20',
  ];
  const tlsPair = [
    '--federation-tls-cert',
    certPath,
    '--federation-tls-key',
    keyPath,
    '--federation-tls-ca',
    caPath,
  ];
  const failures: Array<{ readonly args: readonly string[]; readonly message: string }> = [
    {
      args: ['--federation-tls-port', '7443'],
      message: 'require --federation-tls-cert/key/ca',
    },
    {
      args: ['--federation-tls-cert', certPath],
      message: 'must be given together',
    },
    {
      args: [
        '--federation-tls-cert',
        join(dir, 'absent.pem'),
        '--federation-tls-key',
        keyPath,
        '--federation-tls-ca',
        caPath,
        '--federation-tls-port',
        '7443',
      ],
      message: 'cannot read',
    },
    {
      args: [...tlsPair, '--federation-tls-port', '0'],
      message: '--federation-tls-port must be an integer',
    },
    {
      args: ['--federation-transport-node-id', '0'],
      message: '--federation-transport-node-id must be an integer',
    },
  ];
  for (const failure of failures) {
    const result = cli([...baseArgs, ...failure.args]);
    assert.equal(result.status, 2, failure.message);
    assert.match(result.stderr, new RegExp(failure.message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  const httpPeerFailure = cli([
    ...baseArgs.map((value) =>
      value === `dc2@https://127.0.0.1:${peerTlsPort}` ? 'dc2@http://127.0.0.1:1' : value,
    ),
    ...tlsPair,
    '--federation-tls-port',
    String(tlsPort),
  ]);
  assert.equal(httpPeerFailure.status, 2);
  assert.match(httpPeerFailure.stderr, /must use https when federation\.tls is configured/);

  const child = spawn(
    process.execPath,
    [
      'packages/federation/bin/novadb-federation.ts',
      ...baseArgs,
      ...tlsPair,
      '--federation-tls-port',
      String(tlsPort),
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NOVADB_FEDERATION_AUTH_TOKEN: 'fed-secret',
        NOVADB_CLUSTER_AUTH_TOKEN: 'node-secret',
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
  try {
    await waitFor(
      async () => (/novadb-federation listening on/.test(stdout) ? true : null),
      `mTLS CLI node to listen: ${stderr}`,
      15_000,
    );
    const status = await request(httpPort, 'GET', '/federation/status', federationHeaders());
    assert.equal(status.status, 200);
    const results = resultsOf(status);
    assert.equal(results['clusterId'], 'dc1');
    assert.equal(results['transport'], 'mtls');
    assert.equal((results['peers'] as Array<Record<string, unknown>>)[0]?.['url'], `https://127.0.0.1:${peerTlsPort}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise<void>((resolve) => child.once('exit', () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
