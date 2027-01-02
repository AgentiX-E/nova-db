import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import {
  DEFAULT_GCP_ENDPOINTS,
  DEFAULT_GCP_REQUEST_TIMEOUT_MS,
  MAX_GCP_CONNECTOR_ITEMS,
  NovaError,
  createGcpDrivers,
  parseGcpConnectorLocation,
  resolveGcpEndpoint,
  type GcpConnectorDriver,
  type GcpConnectorTarget,
  type GcpDriverContext,
  type GcpTokenSource,
} from '../src/index.ts';

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

interface FakeResponse {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

interface FakeGcp {
  readonly endpoint: string;
  readonly requests: CapturedRequest[];
  close(): Promise<void>;
}

async function startFakeGcp(
  handler: (request: CapturedRequest) => FakeResponse | Promise<FakeResponse>,
): Promise<FakeGcp> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(captured);
      void Promise.resolve(handler(captured)).then((reply) => {
        if (res.writableEnded) return;
        res.writeHead(reply.status ?? 200, {
          'content-type': 'application/json',
          ...(reply.headers ?? {}),
        });
        res.end(reply.body);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

const TOKEN_SOURCE: GcpTokenSource = {
  async getAccessToken(): Promise<string> {
    return 'tok-1';
  },
};

function targetOf(kind: 'pubsub' | 'bigquery' | 'gcs', location: string): GcpConnectorTarget {
  return parseGcpConnectorLocation(kind, location);
}

function contextOf(
  target: GcpConnectorTarget,
  endpoint: string | null,
  options: { tokenSource?: GcpTokenSource | null; requestTimeoutMs?: number } = {},
): GcpDriverContext {
  return {
    endpoint,
    requestTimeoutMs: options.requestTimeoutMs ?? 2000,
    tokenSource: options.tokenSource === undefined ? TOKEN_SOURCE : options.tokenSource,
    target,
  };
}

test('gcs driver downloads objects, lists pages and uploads with metadata', async () => {
  const fake = await startFakeGcp((request) => {
    if (request.url.includes('alt=media')) {
      return { headers: { 'content-type': 'text/plain' }, body: 'hello-gcs' };
    }
    if (request.url.includes('pageToken=p1')) {
      return {
        body: JSON.stringify({
          items: [
            { name: 'events/a.txt', size: '12', updated: '2027-01-01T00:00:00Z' },
            { name: 'events/b.txt' },
            { size: '5' },
            'junk',
          ],
          nextPageToken: 'p2',
        }),
      };
    }
    if (request.url.includes('prefix=other')) {
      return { body: JSON.stringify({ items: 'not-an-array' }) };
    }
    if (request.url === '/storage/v1/b/acme-lake/o') {
      return { body: JSON.stringify({ items: [] }) };
    }
    return { body: '{}' };
  });
  try {
    const drivers = createGcpDrivers();
    const gcs = drivers.get('gcs')!;
    const target = targetOf('gcs', 'gs://acme-lake/events/');
    const context = contextOf(target, fake.endpoint);

    const download = await gcs.pull!({ name: 'events/one.json' }, null, context);
    assert.deepEqual(download, {
      rows: [{ name: 'events/one.json', content: 'hello-gcs', contentType: 'text/plain' }],
      nextCursor: null,
      degraded: false,
    });
    const downloadRequest = fake.requests[0]!;
    assert.equal(downloadRequest.method, 'GET');
    assert.equal(downloadRequest.url, '/storage/v1/b/acme-lake/o/events%2Fone.json?alt=media');
    assert.equal(downloadRequest.headers['authorization'], 'Bearer tok-1');

    const listed = await gcs.pull!({}, 'p1', context);
    assert.deepEqual(listed.rows, [
      { name: 'events/a.txt', size: 12, updated: '2027-01-01T00:00:00Z' },
      { name: 'events/b.txt', size: 0, updated: null },
    ]);
    assert.equal(listed.nextCursor, 'p2');
    assert.equal(listed.degraded, false);
    assert.equal(
      fake.requests[1]!.url,
      '/storage/v1/b/acme-lake/o?prefix=events%2F&pageToken=p1',
    );

    const override = await gcs.pull!({ prefix: 'other/', maxResults: 2 }, null, context);
    assert.deepEqual(override, { rows: [], nextCursor: null, degraded: false });
    assert.equal(fake.requests[2]!.url, '/storage/v1/b/acme-lake/o?prefix=other%2F&maxResults=2');

    const bareTarget = targetOf('gcs', 'gs://acme-lake');
    const bare = await gcs.pull!({}, null, contextOf(bareTarget, `${fake.endpoint}/`));
    assert.deepEqual(bare, { rows: [], nextCursor: null, degraded: false });
    assert.equal(fake.requests[3]!.url, '/storage/v1/b/acme-lake/o');

    await assert.rejects(
      () => gcs.pull!(null, null, context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => gcs.pull!({ name: '' }, null, context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );

    const pushed = await gcs.push!(
      [
        { name: 'notes/one.txt', content: 'hello', contentType: 'text/plain' },
        { name: 'notes/two.bin', content: 'raw' },
      ],
      context,
    );
    assert.deepEqual(pushed, { applied: 2, degraded: false });
    const uploadOne = fake.requests[4]!;
    assert.equal(uploadOne.method, 'POST');
    assert.equal(
      uploadOne.url,
      '/upload/storage/v1/b/acme-lake/o?uploadType=media&name=notes%2Fone.txt',
    );
    assert.equal(uploadOne.headers['content-type'], 'text/plain');
    assert.equal(uploadOne.body, 'hello');
    const uploadTwo = fake.requests[5]!;
    assert.equal(uploadTwo.headers['content-type'], 'application/octet-stream');
    assert.equal(uploadTwo.body, 'raw');

    await assert.rejects(
      () => gcs.push!(null, context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => gcs.push!([{ content: 'x' }], context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => gcs.push!([{ name: 'a', content: '' }], context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => gcs.push!([{ name: 'a', content: 'x', contentType: 5 }], context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
  } finally {
    await fake.close();
  }
});

test('bigquery driver maps query rows, cursors and rejects incomplete jobs', async () => {
  const fake = await startFakeGcp((request) => {
    if (request.method === 'GET') return { body: '{}' };
    const payload = JSON.parse(request.body) as {
      query?: string;
      messages?: unknown[];
      rows?: Array<{ json: { id?: number } }>;
    };
    if (request.url.endsWith('/queries')) {
      if (payload.query === 'SELECT missing') return { body: JSON.stringify({ jobComplete: false }) };
      if (payload.query === 'SELECT absent') return { body: JSON.stringify({ jobComplete: true }) };
      if (payload.query === 'SELECT two') {
        return {
          body: JSON.stringify({
            jobComplete: true,
            schema: { fields: [{ name: 'total' }, 5, { name: 7 }] },
            rows: [
              { f: [{ v: '7' }, { v: 3 }, { v: 'z' }, { v: 'd' }] },
              { f: [{}] },
              { f: 'bad' },
              'junk',
            ],
            pageToken: 'np',
          }),
        };
      }
      return {
        body: JSON.stringify({ jobComplete: true, rows: [{ f: [{ v: 1 }] }] }),
      };
    }
    if (request.url.endsWith('/insertAll')) {
      const first = payload.rows?.[0]?.json ?? {};
      if (first.id === 2) return { body: JSON.stringify({ insertErrors: [{ index: 0 }] }) };
      if (first.id === 3) return { body: JSON.stringify({ insertErrors: [] }) };
      return { body: '{}' };
    }
    return { body: '[]' };
  });
  try {
    const bigquery = createGcpDrivers().get('bigquery')!;
    const target = targetOf('bigquery', 'bigquery://acme-analytics/analytics/order_events');
    const context = contextOf(target, fake.endpoint);

    const two = await bigquery.pull!({ sql: 'SELECT two', maxResults: 5 }, 'c1', context);
    assert.deepEqual(two.rows, [
      { total: '7', column_1: 3, column_2: 'z', column_3: 'd' },
      { total: null },
    ]);
    assert.equal(two.nextCursor, 'np');
    assert.equal(two.degraded, false);
    const queryRequest = fake.requests[0]!;
    assert.equal(queryRequest.method, 'POST');
    assert.equal(queryRequest.url, '/bigquery/v2/projects/acme-analytics/queries');
    assert.deepEqual(JSON.parse(queryRequest.body), {
      query: 'SELECT two',
      useLegacySql: false,
      maxResults: 5,
      pageToken: 'c1',
    });
    assert.equal(queryRequest.headers['content-type'], 'application/json');
    assert.equal(queryRequest.headers['authorization'], 'Bearer tok-1');

    const short = await bigquery.pull!({ sql: 'SELECT short' }, null, context);
    assert.deepEqual(short.rows, [{ column_0: 1 }]);
    assert.equal(short.nextCursor, null);
    assert.deepEqual(JSON.parse(fake.requests[1]!.body), {
      query: 'SELECT short',
      useLegacySql: false,
    });

    const absent = await bigquery.pull!({ sql: 'SELECT absent' }, null, context);
    assert.deepEqual(absent, { rows: [], nextCursor: null, degraded: false });
    await assert.rejects(
      () => bigquery.pull!({ sql: 'SELECT missing' }, null, context),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_CONNECTOR_FAILED' &&
        error.status === 502,
    );
    await assert.rejects(
      () => bigquery.pull!({}, null, context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => bigquery.pull!({ sql: 'SELECT one', maxResults: 0 }, null, context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );

    const pushed = await bigquery.push!([{ id: 1 }, { id: 2 }], context);
    assert.deepEqual(pushed, { applied: 2, degraded: false });
    const insertRequest = fake.requests.at(-1)!;
    assert.equal(
      insertRequest.url,
      '/bigquery/v2/projects/acme-analytics/datasets/analytics/tables/order_events/insertAll',
    );
    assert.deepEqual(JSON.parse(insertRequest.body), {
      rows: [{ json: { id: 1 } }, { json: { id: 2 } }],
    });
    await assert.rejects(
      () => bigquery.push!([{ id: 2 }], context),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_CONNECTOR_FAILED' &&
        error.context?.['insertErrors'] === 1,
    );
    assert.deepEqual(await bigquery.push!([{ id: 3 }], context), {
      applied: 1,
      degraded: false,
    });
    await assert.rejects(
      () => bigquery.push!([], context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => bigquery.push!(['nope'], context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );

    assert.deepEqual(await bigquery.health(context), { ok: true, message: null });
    assert.equal(
      fake.requests.at(-1)!.url,
      '/bigquery/v2/projects/acme-analytics/datasets/analytics/tables/order_events',
    );
  } finally {
    await fake.close();
  }
});

test('pubsub driver publishes base64 messages and pulls them back', async () => {
  const fake = await startFakeGcp((request) => {
    if (request.method === 'GET') return { body: '{}' };
    const payload = JSON.parse(request.body) as {
      messages?: Array<{ data: string; attributes?: Record<string, string> }>;
      maxMessages?: number;
    };
    if (request.url.endsWith(':publish')) {
      const messages = payload.messages ?? [];
      const decoded = messages.map((message) => Buffer.from(message.data, 'base64').toString());
      if (decoded.includes('mismatch')) return { body: JSON.stringify({ messageIds: [] }) };
      return { body: JSON.stringify({ messageIds: decoded.map((_, index) => `id-${index}`) }) };
    }
    if (request.url.endsWith(':pull')) {
      if (payload.maxMessages !== 3) return { body: '{}' };
      return {
        body: JSON.stringify({
          receivedMessages: [
            {
              ackId: 'a1',
              message: {
                data: Buffer.from('{"id":1}', 'utf8').toString('base64'),
                messageId: 'm1',
                attributes: { k: 'v' },
                publishTime: '2027-01-01T00:00:00Z',
              },
            },
            { ackId: 7, message: {} },
            'junk',
          ],
        }),
      };
    }
    return { body: '{}' };
  });
  try {
    const pubsub = createGcpDrivers().get('pubsub')!;
    const target = targetOf('pubsub', 'pubsub://acme-analytics/orders-events');
    const context = contextOf(target, fake.endpoint);

    const pushed = await pubsub.push!(
      [
        { data: 'first', attributes: { region: 'eu' } },
        { data: 'second' },
      ],
      context,
    );
    assert.deepEqual(pushed, { applied: 2, degraded: false });
    const publishRequest = fake.requests[0]!;
    assert.equal(
      publishRequest.url,
      '/v1/projects/acme-analytics/topics/orders-events:publish',
    );
    const published = JSON.parse(publishRequest.body) as {
      messages: Array<Record<string, unknown>>;
    };
    assert.equal(published.messages.length, 2);
    assert.equal(
      Buffer.from(String(published.messages[0]!['data']), 'base64').toString('utf8'),
      'first',
    );
    assert.deepEqual(published.messages[0]!['attributes'], { region: 'eu' });
    assert.equal('attributes' in published.messages[1]!, false);

    await assert.rejects(
      () => pubsub.push!([{ data: 'mismatch' }], context),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_FAILED',
    );
    await assert.rejects(
      () => pubsub.push!([{ data: 5 }], context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => pubsub.push!([{ data: 'x', attributes: 5 }], context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );
    await assert.rejects(
      () => pubsub.push!([{ data: 'x', attributes: { k: 5 } }], context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );

    const pulled = await pubsub.pull!({ subscription: 'orders-sub', maxMessages: 3 }, null, context);
    assert.deepEqual(pulled, {
      rows: [
        {
          ackId: 'a1',
          messageId: 'm1',
          data: '{"id":1}',
          attributes: { k: 'v' },
          publishTime: '2027-01-01T00:00:00Z',
        },
        { ackId: '', messageId: '', data: '', attributes: {}, publishTime: null },
        { ackId: '', messageId: '', data: '', attributes: {}, publishTime: null },
      ],
      nextCursor: null,
      degraded: false,
    });
    const pullRequest = fake.requests.at(-1)!;
    assert.equal(
      pullRequest.url,
      '/v1/projects/acme-analytics/subscriptions/orders-sub:pull',
    );
    assert.deepEqual(JSON.parse(pullRequest.body), { maxMessages: 3 });

    const empty = await pubsub.pull!({ subscription: 'orders-sub' }, null, context);
    assert.deepEqual(empty, { rows: [], nextCursor: null, degraded: false });
    assert.deepEqual(JSON.parse(fake.requests.at(-1)!.body), {});
    await assert.rejects(
      () => pubsub.pull!({}, null, context),
      (error: unknown) => error instanceof NovaError && error.code === 'E_GCP_BAD_QUERY',
    );

    assert.deepEqual(await pubsub.health(context), { ok: true, message: null });
    assert.equal(fake.requests.at(-1)!.url, '/v1/projects/acme-analytics/topics/orders-events');
  } finally {
    await fake.close();
  }
});

test('gcp drivers map upstream failures, malformed payloads and timeouts', async () => {
  const fake = await startFakeGcp((request) => {
    if (request.url.includes('slow')) {
      return new Promise<FakeResponse>((resolve) => {
        setTimeout(() => resolve({ body: '{}' }), 150);
      });
    }
    if (request.url.includes('boom') || request.body.includes('boom')) return { status: 500, body: 'boom' };
    if (request.url.includes('not-json') || request.body.includes('not-json')) return { body: 'not json' };
    if (request.url.includes('array') || request.body.includes('array')) return { body: '[1,2]' };
    return { body: '{}' };
  });
  try {
    const drivers = createGcpDrivers();
    const gcs = drivers.get('gcs')!;
    const bigquery = drivers.get('bigquery')!;
    const gcsTarget = targetOf('gcs', 'gs://acme-lake');
    const bqTarget = targetOf('bigquery', 'bigquery://acme-analytics/analytics/orders');
    const context = contextOf(gcsTarget, fake.endpoint);

    assert.deepEqual(await gcs.health(context), { ok: true, message: null });

    await assert.rejects(
      () => gcs.pull!({ name: 'boom' }, null, context),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_CONNECTOR_FAILED' &&
        error.status === 502 &&
        error.retryable &&
        error.context?.['status'] === 500 &&
        (error.detail ?? '').includes('boom'),
    );
    await assert.rejects(
      () => bigquery.pull!({ sql: 'not-json' }, null, contextOf(bqTarget, fake.endpoint)),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_CONNECTOR_FAILED' &&
        (error.detail ?? '').includes('malformed JSON'),
    );
    await assert.rejects(
      () => bigquery.pull!({ sql: 'array' }, null, contextOf(bqTarget, fake.endpoint)),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_GCP_CONNECTOR_FAILED' &&
        (error.detail ?? '').includes('JSON object'),
    );
    await assert.rejects(
      () => gcs.pull!({ name: 'slow' }, null, contextOf(gcsTarget, fake.endpoint, { requestTimeoutMs: 20 })),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_FAILED',
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    await assert.rejects(
      () => gcs.health(contextOf(gcsTarget, 'http://127.0.0.1:1')),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_GCP_CONNECTOR_FAILED',
    );
    const truncated = createNetServer((socket) => {
      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 64\r\n\r\nshort',
        );
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => truncated.listen(0, '127.0.0.1', () => resolve()));
    const truncatedAddress = truncated.address();
    if (truncatedAddress === null || typeof truncatedAddress === 'string') {
      throw new Error('expected a TCP address');
    }
    try {
      await assert.rejects(
        () => gcs.health(contextOf(gcsTarget, `http://127.0.0.1:${truncatedAddress.port}`)),
        (error: unknown) =>
          error instanceof NovaError &&
          error.code === 'E_GCP_CONNECTOR_FAILED' &&
          (error.detail ?? '').includes('responded with 500: '),
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        truncated.close((error) => (error ? reject(error) : resolve()));
      });
    }
    const unauthenticated = await gcs.health(
      contextOf(gcsTarget, fake.endpoint, { tokenSource: null }),
    );
    assert.deepEqual(unauthenticated, { ok: true, message: null });
    assert.equal(fake.requests.at(-1)!.headers['authorization'], undefined);
    const failingToken: GcpTokenSource = {
      getAccessToken(): Promise<string> {
        return Promise.reject(new Error('token unavailable'));
      },
    };
    await assert.rejects(
      () => gcs.health(contextOf(gcsTarget, fake.endpoint, { tokenSource: failingToken })),
      /token unavailable/u,
    );
  } finally {
    await fake.close();
  }
});

test('createGcpDrivers exposes defaults, overrides and endpoint defaults', () => {
  const defaults = createGcpDrivers();
  assert.equal(defaults.size, 3);
  assert.deepEqual([...defaults.keys()], ['pubsub', 'bigquery', 'gcs']);
  assert.equal(defaults.get('pubsub')!.kind, 'pubsub');
  assert.equal(defaults.get('bigquery')!.kind, 'bigquery');
  assert.equal(defaults.get('gcs')!.kind, 'gcs');
  const custom: GcpConnectorDriver = {
    kind: 'gcs',
    async health() {
      return { ok: true, message: 'custom' };
    },
  };
  const overridden = createGcpDrivers({ gcs: custom });
  assert.equal(overridden.get('gcs'), custom);
  assert.equal(overridden.get('bigquery')!.kind, 'bigquery');
  assert.deepEqual(DEFAULT_GCP_ENDPOINTS, {
    bigquery: 'https://bigquery.googleapis.com',
    gcs: 'https://storage.googleapis.com',
    pubsub: 'https://pubsub.googleapis.com',
  });
  assert.equal(resolveGcpEndpoint('gcs', null), 'https://storage.googleapis.com');
  assert.equal(resolveGcpEndpoint('pubsub', null), 'https://pubsub.googleapis.com');
  assert.equal(resolveGcpEndpoint('bigquery', 'http://127.0.0.1:9000//'), 'http://127.0.0.1:9000');
  assert.equal(DEFAULT_GCP_REQUEST_TIMEOUT_MS, 5000);
  assert.equal(MAX_GCP_CONNECTOR_ITEMS, 100);
});
