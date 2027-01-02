import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_DVS_REQUEST_TIMEOUT_MS,
  MAX_DVS_PULL_PAGES,
  NovaError,
  createDvsDrivers,
  isValidDvsTableName,
  replayDigest,
} from '../src/index.ts';
import type { ConnectorRegistration, DvsConnectorDriver, DvsDriverContext } from '../src/index.ts';

interface CapturedRequest {
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
}

type Handler = (req: IncomingMessage, res: ServerResponse, captured: CapturedRequest) => void;

interface FakePeer {
  readonly base: string;
  readonly port: number;
  requests: CapturedRequest[];
  setHandler(handler: Handler): void;
  close(): Promise<void>;
}

async function startFakePeer(): Promise<FakePeer> {
  const requests: CapturedRequest[] = [];
  let handler: Handler = (_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unhandled' }));
  };
  const server = createServer((req, res) => {
    const captured = { url: req.url ?? '', headers: req.headers };
    requests.push(captured);
    handler(req, res, captured);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    base: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    setHandler(next: Handler) {
      handler = next;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

function registrationFor(peer: FakePeer): ConnectorRegistration {
  return Object.freeze({
    id: 'peer-orders',
    kind: 'novadb',
    location: `novadb://127.0.0.1:${peer.port}`,
    tenant: '*',
    credentialsRef: null,
    priority: 100,
    pullApproval: 'none',
    pullApprovalQuorum: null,
    pullApprovalApprovers: null,
    pullApprovalTtlMs: null,
  });
}

function contextWith(
  tokenSource: DvsDriverContext['tokenSource'],
  requestTimeoutMs = 1000,
): DvsDriverContext {
  return { requestTimeoutMs, tokenSource };
}

test('novadb driver pulls paginated tables and reports health from a real HTTP peer', async () => {
  const peer = await startFakePeer();
  try {
    const driver = createDvsDrivers().get('novadb');
    assert.ok(driver !== undefined);
    assert.equal(driver.kind, 'novadb');
    assert.equal(DEFAULT_DVS_REQUEST_TIMEOUT_MS, 5000);
    assert.equal(isValidDvsTableName('orders'), true);
    assert.equal(isValidDvsTableName('_part-1'), true);
    assert.equal(isValidDvsTableName('1bad'), false);
    assert.equal(isValidDvsTableName('a b'), false);
    assert.equal(isValidDvsTableName('orders;DROP'), false);

    peer.setHandler((_req, res) => {
      sendJson(res, 200, { results: { profile: 'full', capabilities: ['query', 'store'] }, applied: 1 });
    });
    const token = await driver.health(registrationFor(peer), contextWith({ getAccessToken: () => 'tok-1' }));
    assert.deepEqual(token, { state: 'up', ok: true });
    assert.equal(peer.requests[0]!.url, '/capabilities');
    assert.equal(peer.requests[0]!.headers.authorization, 'Bearer tok-1');

    peer.requests.length = 0;
    peer.setHandler((_req, res, captured) => {
      const url = new URL(captured.url, peer.base);
      if (url.searchParams.get('cursor') === null) {
        sendJson(res, 200, {
          results: {
            rows: [
              { key: 'a', value: { n: 1 }, version: 2, lsn: 5 },
              { key: 'b', value: [1, 2], version: 3, lsn: 6 },
            ],
            nextCursor: 'next-1',
          },
          applied: 6,
        });
        return;
      }
      sendJson(res, 200, {
        results: { rows: [{ key: 'c', value: 'plain', version: 1, lsn: 7 }], nextCursor: null },
        applied: 7,
      });
    });
    const registration = registrationFor(peer);
    const snapshot = await driver.pull!(registration, 'orders', contextWith({ getAccessToken: () => 'tok-2' }));
    assert.equal(snapshot.table, 'orders');
    assert.deepEqual(snapshot.columns.map((column) => column.name), ['key', 'value', 'version', 'lsn']);
    assert.deepEqual(snapshot.columns.map((column) => column.type), ['string', 'json', 'bigint', 'bigint']);
    assert.deepEqual(snapshot.rows, [
      ['a', { n: 1 }, 2, 5],
      ['b', [1, 2], 3, 6],
      ['c', 'plain', 1, 7],
    ]);
    assert.deepEqual(snapshot.watermark, { groupId: 'novadb', lsn: 7 });
    assert.equal(snapshot.replayDigest, replayDigest(snapshot.columns, snapshot.rows));
    assert.match(snapshot.replayDigest, /^[0-9a-f]{64}$/);
    assert.equal(peer.requests.length, 2);
    const first = new URL(peer.requests[0]!.url, peer.base);
    assert.equal(first.pathname, '/tables/orders/items');
    assert.equal(first.searchParams.get('limit'), '1000');
    assert.equal(first.searchParams.get('order'), 'asc');
    assert.equal(first.searchParams.get('cursor'), null);
    assert.equal(peer.requests[0]!.headers.authorization, 'Bearer tok-2');
    const second = new URL(peer.requests[1]!.url, peer.base);
    assert.equal(second.searchParams.get('cursor'), 'next-1');

    peer.setHandler((_req, res) => {
      sendJson(res, 200, { results: { profile: 'full', capabilities: ['query', 'store'] }, applied: 1 });
    });
    const anonymous = await driver.health(registration, contextWith(null));
    assert.deepEqual(anonymous, { state: 'up', ok: true });
    assert.equal(peer.requests[2]!.headers.authorization, undefined);

    const canonical = replayDigest(
      [{ name: 'value', type: 'json' }],
      [[{ b: 1, a: [{ y: 2, x: 1 }], c: null }]],
    );
    assert.equal(
      canonical,
      replayDigest([{ name: 'value', type: 'json' }], [[{ a: [{ x: 1, y: 2 }], b: 1, c: null }]]),
    );
    assert.notEqual(canonical, replayDigest([{ name: 'value', type: 'json' }], [[{ a: 1, b: 2 }]]));

    const custom = createDvsDrivers(new Map([['postgres', driver]]));
    assert.equal(custom.size, 2);
    assert.equal(custom.get('postgres'), driver);
    assert.ok(custom.get('novadb') !== undefined);
  } finally {
    await peer.close();
  }
});

test('novadb health degrades to down on tokens, HTTP errors, malformed payloads and timeouts', async () => {
  const peer = await startFakePeer();
  try {
    const driver = createDvsDrivers().get('novadb')!;
    const registration = registrationFor(peer);

    const tokenFailure = await driver.health(
      registration,
      contextWith({
        getAccessToken() {
          throw new Error('no token');
        },
      }),
    );
    assert.equal(tokenFailure.state, 'down');
    assert.equal(tokenFailure.ok, false);
    assert.match(tokenFailure.reason ?? '', /token source failed: Error: no token/);

    peer.setHandler((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('down');
    });
    const refused = await driver.health(registration, contextWith(null));
    assert.deepEqual(refused, { state: 'down', ok: false, reason: 'peer answered 503' });

    peer.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-json');
    });
    const malformed = await driver.health(registration, contextWith(null));
    assert.equal(malformed.state, 'down');
    assert.equal(malformed.ok, false);
    assert.ok((malformed.reason ?? '').length > 0);

    peer.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
    });
    const arrayBody = await driver.health(registration, contextWith(null));
    assert.deepEqual(arrayBody, {
      state: 'down',
      ok: false,
      reason: 'peer capabilities response is malformed',
    });

    peer.setHandler((_req, res) => {
      sendJson(res, 200, { results: {} });
    });
    const missingCapabilities = await driver.health(registration, contextWith(null));
    assert.deepEqual(missingCapabilities, {
      state: 'down',
      ok: false,
      reason: 'peer capabilities response is malformed',
    });

    peer.setHandler((_req, res) => {
      setTimeout(() => {
        if (!res.destroyed) {
          sendJson(res, 200, { results: { capabilities: [] } });
        }
      }, 80);
    });
    const timedOut = await driver.health(registration, contextWith(null, 10));
    assert.equal(timedOut.state, 'down');
    assert.equal(timedOut.ok, false);
    assert.match((timedOut.reason ?? '').toLowerCase(), /timeout|abort/);

    peer.setHandler((_req, res) => {
      res.socket?.destroy();
    });
    const socketDropped = await driver.health(registration, contextWith(null));
    assert.equal(socketDropped.state, 'down');
  } finally {
    await peer.close();
  }
  const driver = createDvsDrivers().get('novadb')!;
  const offline = await driver.health(registrationFor(peer), contextWith(null));
  assert.equal(offline.state, 'down');
  assert.equal(offline.ok, false);
});

test('novadb pull surfaces protocol, refusal, transport and pagination failures', async () => {
  const peer = await startFakePeer();
  try {
    const driver = createDvsDrivers().get('novadb')!;
    const registration = registrationFor(peer);
    const context = contextWith(null, 1000);

    const failureOf = async (callContext: DvsDriverContext = context): Promise<NovaError> => {
      try {
        await driver.pull!(registration, 'orders', callContext);
      } catch (error) {
        assert.ok(error instanceof NovaError);
        return error;
      }
      throw new Error('expected pull to reject');
    };

    peer.setHandler((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{bad');
    });
    let failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_PROTOCOL');
    assert.equal(failure.status, 502);
    assert.equal(failure.retryable, true);
    assert.match(failure.detail ?? '', /not valid JSON/);

    peer.setHandler((_req, res) => {
      sendJson(res, 200, [1, 2]);
    });
    failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_PROTOCOL');
    assert.match(failure.detail ?? '', /not an object/);

    peer.setHandler((_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"code":"E_TABLE_NOT_FOUND","detail":"missing table"}');
    });
    failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_REFUSED');
    assert.equal(failure.status, 502);
    assert.equal(failure.retryable, true);
    assert.deepEqual(failure.context, { connectorId: 'peer-orders', status: 404 });
    assert.match(failure.detail ?? '', /answered 404: /);

    peer.setHandler((_req, res) => {
      res.writeHead(500);
      res.end();
    });
    failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_REFUSED');
    assert.equal(failure.detail, 'novadb peer answered 500');

    peer.setHandler((_req, res) => {
      sendJson(res, 200, { results: [], applied: 1 });
    });
    failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_PROTOCOL');
    assert.match(failure.detail ?? '', /results is not an object/);

    peer.setHandler((_req, res) => {
      sendJson(res, 200, { results: {}, applied: 1 });
    });
    failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_PROTOCOL');
    assert.match(failure.detail ?? '', /results\.rows is not an array/);

    peer.setHandler((_req, res) => {
      sendJson(res, 200, { results: { rows: [], nextCursor: 7 }, applied: 1 });
    });
    failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_PROTOCOL');
    assert.match(failure.detail ?? '', /nextCursor is neither a string nor null/);

    peer.setHandler((_req, res) => {
      sendJson(res, 200, { results: { rows: [], nextCursor: null }, applied: '1' });
    });
    failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_PROTOCOL');
    assert.match(failure.detail ?? '', /applied is not a finite number/);

    const malformedRows: readonly [unknown[], RegExp][] = [
      [[null], /row is not an object/],
      [[{ key: 'a', value: 1, version: '1', lsn: 1 }], /row version is not a number/],
      [[{ key: 'a', value: 1, version: 1, lsn: '1' }], /row lsn is not a number/],
      [[{ value: 1, version: 1, lsn: 1 }], /row key is missing/],
      [[{ key: 'a', version: 1, lsn: 1 }], /row value is missing/],
    ];
    for (const [rows, expected] of malformedRows) {
      peer.setHandler((_req, res) => {
        sendJson(res, 200, { results: { rows, nextCursor: null }, applied: 1 });
      });
      failure = await failureOf();
      assert.equal(failure.code, 'E_PEER_PROTOCOL');
      assert.match(failure.detail ?? '', expected);
    }

    peer.setHandler((_req, res) => {
      sendJson(res, 200, {
        results: { rows: [{ key: 'a', value: 1, version: 1, lsn: 1 }], nextCursor: 'again' },
        applied: 1,
      });
    });
    failure = await failureOf();
    assert.equal(failure.code, 'E_PEER_PROTOCOL');
    assert.match(failure.detail ?? '', new RegExp(`pagination exceeded ${MAX_DVS_PULL_PAGES} pages`));

    peer.setHandler((_req, res) => {
      setTimeout(() => {
        if (!res.destroyed) {
          sendJson(res, 200, { results: { rows: [], nextCursor: null }, applied: 1 });
        }
      }, 80);
    });
    failure = await failureOf(contextWith(null, 20));
    assert.equal(failure.code, 'E_CONNECTOR_UNREACHABLE');
    assert.equal(failure.status, 502);
    assert.equal(failure.retryable, true);
    assert.match(failure.detail ?? '', /novadb peer request failed/);

    peer.setHandler((_req, res) => {
      sendJson(res, 200, { results: { rows: [], nextCursor: null }, applied: 1 });
    });
    const tokenFailure = await assert.rejects(
      async () =>
        driver.pull!(
          registration,
          'orders',
          contextWith({
            getAccessToken() {
              throw new Error('boom');
            },
          }),
        ),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_CONNECTOR_UNREACHABLE' &&
        (error.detail ?? '').includes('token source failed: Error: boom'),
    );
    assert.equal(tokenFailure, undefined);
  } finally {
    await peer.close();
  }
  const driver = createDvsDrivers().get('novadb')!;
  await assert.rejects(
    async () => driver.pull!(registrationFor(peer), 'orders', contextWith(null)),
    (error: unknown) => error instanceof NovaError && error.code === 'E_CONNECTOR_UNREACHABLE',
  );
});

test('driver overrides replace built-in kinds and health-only drivers stay valid', async () => {
  const healthOnly: DvsConnectorDriver = {
    kind: 'postgres',
    async health() {
      return { state: 'up', ok: true };
    },
  };
  const drivers = createDvsDrivers(new Map([['postgres', healthOnly]]));
  assert.equal(drivers.get('postgres'), healthOnly);
  const override = createDvsDrivers(new Map([['novadb', healthOnly]]));
  assert.equal(override.get('novadb'), healthOnly);
});
