import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AWS_PUSH_APPROVAL_EVENTS,
  DEFAULT_AWS_PUSH_APPROVAL_TTL_MS,
  MAX_AWS_PUSH_APPROVAL_HISTORY,
  MAX_AWS_PUSH_APPROVAL_QUORUM,
  MAX_AWS_PUSH_APPROVAL_TTL_MS,
  MAX_AWS_PUSH_APPROVALS,
  MAX_AWS_PUSH_APPROVERS,
  MIN_AWS_PUSH_APPROVAL_QUORUM,
  MIN_AWS_PUSH_APPROVAL_TTL_MS,
  NovaError,
  createAwsGateway,
  createAwsPushApprovals,
  defineAwsExtension,
  formatAwsPushApproval,
  parseAwsPushApprovalReason,
  parseAwsPushApprovalSnapshot,
} from '../src/index.ts';
import type {
  AwsConnectorDriver,
  AwsConnectorKind,
  AwsGateway,
  AwsGatewayHost,
  AwsHttpContext,
  AwsHttpReply,
  AwsPushApprovalSnapshot,
} from '../src/index.ts';

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string;
  readonly body: string;
}

interface ProtocolServer {
  readonly base: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

async function startProtocolServer(): Promise<ProtocolServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const rawUrl = req.url ?? '/';
      const path = rawUrl.split('?')[0] ?? '/';
      requests.push({
        method: req.method ?? '',
        path,
        authorization: String(req.headers['authorization'] ?? ''),
        body,
      });
      if (path.endsWith('/boom')) {
        res.writeHead(500, { 'content-type': 'application/xml' });
        res.end('<Error><Code>InternalError</Code><Message>boom</Message></Error>');
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        res.writeHead(200, { etag: '"etag-put"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain', etag: '"etag-get"' });
      res.end('value');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

interface Harness {
  readonly gateway: AwsGateway;
  call(
    method: string,
    path: string,
    options?: { readonly body?: unknown; readonly principal?: string },
  ): Promise<AwsHttpReply>;
}

function harness(options: Parameters<typeof createAwsGateway>[0] = {}): Harness {
  const gateway = createAwsGateway(options);
  const routes: Array<{
    readonly method: string;
    readonly segments: readonly string[];
    readonly handler: (ctx: AwsHttpContext) => AwsHttpReply | Promise<AwsHttpReply>;
  }> = [];
  const host: AwsGatewayHost = {
    lsn: () => 17,
    add(method, pattern, handler) {
      routes.push({ method, segments: pattern.split('/').filter((s) => s.length > 0), handler });
    },
  };
  gateway.register(host);
  return {
    gateway,
    async call(method, rawPath, options = {}) {
      const [pathname = '', query] = rawPath.split('?');
      const parts = pathname.split('/').filter((s) => s.length > 0);
      const route = routes.find(
        (entry) =>
          entry.method === method &&
          entry.segments.length === parts.length &&
          entry.segments.every((segment, index) => segment.startsWith(':') || segment === parts[index]),
      );
      assert.ok(route, `route ${method} ${rawPath} must be registered`);
      const params: Record<string, string> = {};
      route.segments.forEach((segment, index) => {
        if (segment.startsWith(':')) params[segment.slice(1)] = parts[index]!;
      });
      return await route.handler({
        tenant: 'acme',
        body: options.body,
        params,
        principal: options.principal ?? 'root@platform',
        url: new URL(`http://127.0.0.1${pathname}${query === undefined ? '' : `?${query}`}`),
      });
    },
  };
}

function approvalError(code: string, status: number): (error: unknown) => boolean {
  return (error: unknown) =>
    error instanceof NovaError && error.code === code && error.status === status;
}

async function rejectsCode(
  action: () => unknown,
  code: string,
  status: number,
): Promise<void> {
  await assert.rejects(async () => await action(), approvalError(code, status));
}

interface ValidInput {
  readonly connectorId: string;
  readonly connectorKind: AwsConnectorKind;
  readonly requestedBy: string;
  readonly reason: string | null;
  readonly items: readonly unknown[];
}

function baseInput(patch: Partial<ValidInput> = {}): ValidInput {
  return {
    connectorId: 'orders',
    connectorKind: 'dynamodb',
    requestedBy: 'alice@platform',
    reason: 'bulk load',
    items: [{ TableName: 'orders', Item: { id: '1' } }],
    ...patch,
  };
}

test('push approval ledger validates inputs and separates request from decision', () => {
  let now = 1000;
  const snapshots: AwsPushApprovalSnapshot[] = [];
  const ledger = createAwsPushApprovals({
    now: () => now,
    onChange: (snapshot) => {
      snapshots.push(snapshot);
    },
  });

  for (const input of [
    { ...baseInput(), connectorId: 'Orders' },
    { ...baseInput(), connectorId: 'a'.repeat(65) },
    { ...baseInput(), connectorId: 7 as unknown as string },
    { ...baseInput(), connectorKind: 'oracle' as unknown as AwsConnectorKind },
    { ...baseInput(), requestedBy: '' },
    { ...baseInput(), requestedBy: 'a'.repeat(257) },
    { ...baseInput(), requestedBy: 5 as unknown as string },
    { ...baseInput(), items: 'nope' as unknown as readonly unknown[] },
    { ...baseInput(), items: [] },
    {
      ...baseInput(),
      items: Array.from({ length: 101 }, (_, index) => ({ index })),
    },
  ]) {
    assert.throws(() => ledger.request(input), approvalError('E_AWS_BAD_APPROVAL', 422));
  }
  assert.equal(ledger.snapshot().approvals.length, 0);
  assert.equal(snapshots.length, 0);

  const first = ledger.request({
    ...baseInput(),
    reason: 'bulk load',
    items: [{ key: 'a' }, { key: 'b' }],
  });
  assert.equal(first.approvalId, 'awspush-1');
  assert.equal(first.state, 'pending');
  assert.equal(first.decisionReason, null);
  assert.equal(first.decidedBy, null);
  assert.equal(first.decidedAt, null);
  assert.equal(first.result, null);
  assert.equal(first.error, null);
  assert.equal(first.items.length, 2);
  assert.equal(snapshots.at(-1)?.schema, 3);

  const view = formatAwsPushApproval(first);
  assert.equal(view.itemCount, 2);
  assert.equal('items' in view, false);
  assert.deepEqual(ledger.get('awspush-1'), view);
  assert.equal(ledger.get('awspush-404'), null);

  assert.throws(
    () => ledger.claim('awspush-404', 'bob@platform', null),
    approvalError('E_AWS_APPROVAL_NOT_FOUND', 404),
  );
  assert.throws(
    () => ledger.claim('awspush-1', '', null),
    approvalError('E_AWS_BAD_APPROVAL', 422),
  );
  assert.throws(
    () => ledger.claim('awspush-1', 'alice@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.equal(ledger.get('awspush-1')?.state, 'pending');

  const rejected = ledger.reject('awspush-1', 'bob@platform', 'not now');
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.decidedBy, 'bob@platform');
  assert.equal(rejected.decidedAt, 1000);
  assert.equal(rejected.decisionReason, 'not now');
  assert.throws(
    () => ledger.claim('awspush-1', 'carol@platform', null),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );
  assert.throws(
    () => ledger.reject('awspush-1', 'carol@platform', null),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );
  assert.throws(
    () => ledger.complete('awspush-1', { applied: 1, degraded: false }),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );
  assert.throws(
    () => ledger.fail('awspush-1', { code: 'E_AWS_CONNECTOR_FAILED', detail: 'boom' }),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );
  assert.throws(
    () => ledger.complete('awspush-404', { applied: 1, degraded: false }),
    approvalError('E_AWS_APPROVAL_NOT_FOUND', 404),
  );

  now = 2000;
  const second = ledger.request(baseInput({ requestedBy: 'carol@platform', reason: null }));
  assert.equal(second.approvalId, 'awspush-2');
  assert.equal(second.reason, null);
  assert.throws(
    () => ledger.claim('awspush-2', 'carol@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  const claimed = ledger.claim('awspush-2', 'bob@platform', 'checked');
  assert.equal(claimed.state, 'approved');
  assert.equal(claimed.items.length, 1);
  assert.throws(
    () => ledger.claim('awspush-2', 'bob@platform', null),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );
  assert.throws(
    () => ledger.reject('awspush-2', 'dave@platform', null),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );
  assert.throws(
    () => ledger.claim('awspush-2', 'dave@platform', null),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );
  const completed = ledger.complete('awspush-2', { applied: 3, degraded: true });
  assert.equal(completed.state, 'completed');
  assert.deepEqual(completed.result, { applied: 3, degraded: true });
  assert.equal(completed.error, null);
  assert.throws(
    () => ledger.complete('awspush-2', { applied: 3, degraded: true }),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );

  const third = ledger.request(baseInput({ requestedBy: 'erin@platform' }));
  assert.equal(third.approvalId, 'awspush-3');
  ledger.claim('awspush-3', 'bob@platform', null);
  const failed = ledger.fail('awspush-3', { code: 'E_AWS_CONNECTOR_FAILED', detail: 'timeout' });
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.error, { code: 'E_AWS_CONNECTOR_FAILED', detail: 'timeout' });
  assert.equal(failed.result, null);
  assert.throws(
    () => ledger.complete('awspush-3', { applied: 1, degraded: false }),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );

  now = 3000;
  const fourth = ledger.request(baseInput({ connectorId: 'other', requestedBy: 'frank@platform' }));
  assert.equal(fourth.approvalId, 'awspush-4');
  const fifth = ledger.request(baseInput({ requestedBy: 'grace@platform' }));
  assert.equal(fifth.approvalId, 'awspush-5');

  assert.deepEqual(
    ledger.list().map((entry) => entry.approvalId),
    ['awspush-5', 'awspush-4', 'awspush-3', 'awspush-2', 'awspush-1'],
  );
  assert.deepEqual(
    ledger.list({ state: 'rejected' }).map((entry) => entry.approvalId),
    ['awspush-1'],
  );
  assert.deepEqual(
    ledger.list({ connectorId: 'other' }).map((entry) => entry.approvalId),
    ['awspush-4'],
  );
  assert.deepEqual(
    ledger.list({ limit: 2 }).map((entry) => entry.approvalId),
    ['awspush-5', 'awspush-4'],
  );

  const fresh = createAwsPushApprovals();
  assert.equal(fresh.list().length, 0);
  assert.equal(fresh.snapshot().nextSeq, 1);
});

test('push approval reasons normalise empty values and reject malformed text', () => {
  assert.equal(parseAwsPushApprovalReason(undefined, 'reason'), null);
  assert.equal(parseAwsPushApprovalReason(null, 'reason'), null);
  assert.equal(parseAwsPushApprovalReason('   ', 'reason'), null);
  assert.equal(parseAwsPushApprovalReason('  keep  ', 'reason'), 'keep');
  assert.throws(
    () => parseAwsPushApprovalReason(7, 'reason'),
    approvalError('E_AWS_BAD_APPROVAL', 422),
  );
  assert.throws(
    () => parseAwsPushApprovalReason('x'.repeat(513), 'reason'),
    approvalError('E_AWS_BAD_APPROVAL', 422),
  );
});

test('push approval snapshots restore valid records and settle interrupted approvals', () => {
  const baseLedger = createAwsPushApprovals({ now: () => 100 });
  const pending = baseLedger.request(baseInput());
  const pendingBook = pending as unknown as Record<string, unknown>;
  const clone = (): Record<string, unknown> => ({
    ...pendingBook,
    items: [...(pendingBook['items'] as unknown[])],
  });

  assert.deepEqual(parseAwsPushApprovalSnapshot(null).approvals, []);
  assert.deepEqual(parseAwsPushApprovalSnapshot([]).approvals, []);
  assert.deepEqual(parseAwsPushApprovalSnapshot({ schema: 2, approvals: [] }).approvals, []);
  assert.deepEqual(parseAwsPushApprovalSnapshot({ schema: 1, approvals: 'x' }).approvals, []);
  assert.deepEqual(parseAwsPushApprovalSnapshot({ schema: 1, approvals: [7, null] }).approvals, []);

  const invalidPatches: Array<Record<string, unknown>> = [
    { approvalId: 'bad' },
    { approvalId: 7 },
    { connectorId: 'Bad' },
    { connectorKind: 'oracle' },
    { state: 'unknown' },
    { requestedBy: '' },
    { requestedBy: null },
    { requestedBy: 7 },
    { requestedAt: -1 },
    { requestedAt: 1.5 },
    { reason: 7 },
    { reason: 'x'.repeat(513) },
    { decisionReason: 7 },
    { decisionReason: 'x'.repeat(513) },
    { items: 'nope' },
    { items: [] },
    { items: Array.from({ length: 101 }, (_, index) => index) },
    { decidedBy: '' },
    { decidedBy: 7 },
    { decidedAt: 100 },
    { state: 'rejected', decidedBy: 'bob@platform', decidedAt: 'yesterday' },
    { result: { applied: 1, degraded: false } },
    { error: { code: 'E', detail: 'd' } },
  ];
  for (const patch of invalidPatches) {
    const candidate = { ...clone(), ...patch };
    const parsed = parseAwsPushApprovalSnapshot({ schema: 1, approvals: [candidate] });
    assert.equal(parsed.approvals.length, 0, `must reject ${JSON.stringify(patch)}`);
  }
  const missingRequestedBy = clone();
  delete missingRequestedBy['requestedBy'];
  assert.equal(
    parseAwsPushApprovalSnapshot({ schema: 1, approvals: [missingRequestedBy] }).approvals.length,
    0,
  );
  const missingReason = clone();
  delete missingReason['reason'];
  assert.equal(
    parseAwsPushApprovalSnapshot({ schema: 1, approvals: [missingReason] }).approvals.length,
    0,
  );

  const completedPatches: Array<Record<string, unknown>> = [
    { result: 'nope' },
    { result: { applied: -1, degraded: false } },
    { result: { applied: 1.5, degraded: false } },
    { result: { applied: 1, degraded: 'no' } },
    { result: null },
    { result: { applied: 1, degraded: false }, error: { code: 'E', detail: 'd' } },
    { error: 'nope' },
    { error: { code: '', detail: 'd' } },
    { error: { code: 'x'.repeat(65), detail: 'd' } },
    { error: { code: 'E', detail: 7 } },
    { error: { code: 'E', detail: 'x'.repeat(1025) } },
  ];
  for (const patch of completedPatches) {
    const candidate = {
      ...clone(),
      state: 'completed',
      decidedBy: 'bob@platform',
      decidedAt: 200,
      result: { applied: 1, degraded: false },
      error: null,
      ...patch,
    };
    const parsed = parseAwsPushApprovalSnapshot({ schema: 1, approvals: [candidate] });
    assert.equal(parsed.approvals.length, 0, `must reject ${JSON.stringify(patch)}`);
  }
  for (const candidate of [
    {
      ...clone(),
      state: 'completed',
      decidedBy: null,
      decidedAt: 200,
      result: { applied: 1, degraded: false },
    },
    {
      ...clone(),
      state: 'completed',
      decidedBy: 'bob@platform',
      decidedAt: null,
      result: { applied: 1, degraded: false },
    },
    {
      ...clone(),
      state: 'failed',
      decidedBy: 'bob@platform',
      decidedAt: 200,
      error: null,
    },
    {
      ...clone(),
      state: 'failed',
      decidedBy: 'bob@platform',
      decidedAt: 200,
      error: { code: 'E', detail: 'd' },
      result: { applied: 1, degraded: false },
    },
    {
      ...clone(),
      state: 'rejected',
      decidedBy: 'bob@platform',
      decidedAt: 200,
      result: { applied: 1, degraded: false },
    },
    {
      ...clone(),
      state: 'rejected',
      decidedBy: 'bob@platform',
      decidedAt: 200,
      error: { code: 'E', detail: 'd' },
    },
    {
      ...clone(),
      state: 'approved',
      decidedBy: 'bob@platform',
      decidedAt: 200,
      result: { applied: 1, degraded: false },
    },
    {
      ...clone(),
      state: 'approved',
      decidedBy: 'bob@platform',
      decidedAt: 200,
      error: { code: 'E', detail: 'd' },
    },
  ]) {
    assert.equal(
      parseAwsPushApprovalSnapshot({ schema: 1, approvals: [candidate] }).approvals.length,
      0,
      `must reject inconsistent ${JSON.stringify(candidate)}`,
    );
  }

  const rejected = {
    ...clone(),
    approvalId: 'awspush-2',
    state: 'rejected',
    decidedBy: 'bob@platform',
    decidedAt: 200,
    decisionReason: 'no',
  };
  const approved = {
    ...clone(),
    approvalId: 'awspush-3',
    state: 'approved',
    decidedBy: 'bob@platform',
    decidedAt: 200,
  };
  const parsed = parseAwsPushApprovalSnapshot({
    schema: 1,
    nextSeq: 10,
    approvals: [clone(), clone(), rejected, approved, { approvalId: 'bad' }],
  });
  assert.deepEqual(
    parsed.approvals.map((entry) => [entry.approvalId, entry.state]),
    [
      ['awspush-1', 'pending'],
      ['awspush-2', 'rejected'],
      ['awspush-3', 'failed'],
    ],
  );
  assert.equal(parsed.nextSeq, 10);
  assert.deepEqual(parsed.approvals[2]?.error, {
    code: 'E_AWS_CONNECTOR_FAILED',
    detail: 'approved push did not complete before the process stopped',
  });
  assert.equal(parsed.approvals[2]?.decidedBy, 'bob@platform');

  const derived = parseAwsPushApprovalSnapshot({ schema: 1, nextSeq: 1, approvals: [approved] });
  assert.equal(derived.nextSeq, 4);
  assert.equal(
    parseAwsPushApprovalSnapshot({ schema: 1, nextSeq: 'x', approvals: [rejected] }).nextSeq,
    3,
  );
  assert.equal(
    parseAwsPushApprovalSnapshot({ schema: 1, nextSeq: 0, approvals: [] }).nextSeq,
    1,
  );

  const restored = createAwsPushApprovals({ snapshot: parsed, now: () => 500 });
  const continuation = restored.request(baseInput({ connectorId: 'restored' }));
  assert.equal(continuation.approvalId, 'awspush-10');
  assert.equal(restored.get('awspush-3')?.state, 'failed');
});

test('push approval ledger evicts terminal records at capacity and refuses when all are open', () => {
  const ledger = createAwsPushApprovals({ now: () => 400 });
  for (let index = 1; index <= MAX_AWS_PUSH_APPROVALS; index += 1) {
    const record = ledger.request(baseInput({ connectorId: 'orders', requestedBy: `user-${index}@platform` }));
    assert.equal(record.approvalId, `awspush-${index}`);
  }
  assert.throws(
    () => ledger.request(baseInput()),
    approvalError('E_AWS_APPROVAL_LIMIT', 409),
  );
  ledger.reject('awspush-2', 'bob@platform', null);
  const created = ledger.request(baseInput({ requestedBy: 'new@platform' }));
  assert.equal(created.approvalId, `awspush-${MAX_AWS_PUSH_APPROVALS + 1}`);
  assert.equal(ledger.get('awspush-2'), null);
  assert.notEqual(ledger.get('awspush-1'), null);
  assert.equal(ledger.snapshot().approvals.length, MAX_AWS_PUSH_APPROVALS);
  ledger.reject('awspush-1', 'bob@platform', null);
  const overflow = ledger.request(baseInput({ requestedBy: 'second@platform' }));
  assert.equal(overflow.approvalId, `awspush-${MAX_AWS_PUSH_APPROVALS + 2}`);
  assert.equal(ledger.get('awspush-1'), null);
  assert.equal(ledger.snapshot().approvals.length, MAX_AWS_PUSH_APPROVALS);
});

test('aws gateway gates connector pushes behind approval and executes on approval', async () => {
  const server = await startProtocolServer();
  const h = harness({
    region: 'us-east-1',
    endpoint: server.base,
    requestTimeoutMs: 2000,
    extension: defineAwsExtension({
      credentials: () => async () => ({
        accessKeyId: 'AKIAAPPROVALKEY',
        secretAccessKey: 'secret-approval',
      }),
    }),
  });
  try {
    const registered = await h.call('POST', '/admin/connectors', {
      body: { id: 'bucket', kind: 's3', location: 's3://approval-bucket', approval: 'required' },
    });
    assert.equal(registered.status, 200);
    const listedConnectors = await h.call('GET', '/admin/connectors');
    const connectors = (listedConnectors.results as {
      readonly connectors: readonly { readonly approval: string; readonly capabilities: readonly string[] }[];
    }).connectors;
    assert.equal(connectors[0]?.approval, 'required');
    assert.deepEqual(connectors[0]?.capabilities, ['batch-read', 'batch-write']);

    await rejectsCode(
      () => h.call('POST', '/connectors/bucket/push', { body: {} }),
      'E_AWS_BAD_QUERY',
      422,
    );
    await rejectsCode(
      () => h.call('POST', '/connectors/bucket/push', { body: { items: [] } }),
      'E_AWS_BAD_QUERY',
      422,
    );
    await rejectsCode(
      () => h.call('POST', '/connectors/bucket/push', { body: { items: [7] } }),
      'E_AWS_BAD_QUERY',
      422,
    );
    await rejectsCode(
      () =>
        h.call('POST', '/connectors/bucket/push', {
          body: {
            items: Array.from({ length: 101 }, (_, index) => ({
              key: `k${index}`,
              body: 'value',
            })),
          },
        }),
      'E_AWS_BAD_QUERY',
      422,
    );
    await rejectsCode(
      () =>
        h.call('POST', '/connectors/bucket/push', {
          body: { items: [{ key: 'k', body: 'v' }], reason: 7 },
        }),
      'E_AWS_BAD_APPROVAL',
      422,
    );
    await rejectsCode(
      () => h.call('POST', '/connectors/bucket/push', { body: 'nope' }),
      'E_AWS_BAD_QUERY',
      422,
    );
    assert.equal(server.requests.length, 0);

    const requested = await h.call('POST', '/connectors/bucket/push', {
      principal: 'alice@platform',
      body: { items: [{ key: 'k1', body: 'v1' }], reason: '  sync  ' },
    });
    assert.equal(requested.status, 202);
    const pending = (requested.results as { readonly approval: Record<string, unknown> }).approval;
    assert.deepEqual(pending, {
      approvalId: 'awspush-1',
      connectorId: 'bucket',
      connectorKind: 's3',
      state: 'pending',
      requestedBy: 'alice@platform',
      requestedAt: pending['requestedAt'],
      expiresAt: pending['expiresAt'],
      quorum: 1,
      reason: 'sync',
      decisionReason: null,
      itemCount: 1,
      approvals: [],
      decidedBy: null,
      decidedAt: null,
      result: null,
      error: null,
      history: [
        {
          event: 'requested',
          at: pending['requestedAt'],
          actor: 'alice@platform',
          reason: 'sync',
        },
      ],
    });
    assert.equal(typeof pending['requestedAt'], 'number');
    assert.equal(
      pending['expiresAt'],
      (pending['requestedAt'] as number) + DEFAULT_AWS_PUSH_APPROVAL_TTL_MS,
    );
    assert.equal('items' in pending, false);
    assert.equal(server.requests.length, 0);

    const listed = await h.call('GET', '/aws/push-approvals');
    assert.equal((listed.results as { readonly approvals: readonly unknown[] }).approvals.length, 1);
    const filtered = await h.call('GET', '/aws/push-approvals?state=pending&connectorId=bucket&limit=5');
    assert.equal((filtered.results as { readonly approvals: readonly unknown[] }).approvals.length, 1);
    const emptyState = await h.call('GET', '/aws/push-approvals?state=completed');
    assert.equal((emptyState.results as { readonly approvals: readonly unknown[] }).approvals.length, 0);
    const otherConnector = await h.call('GET', '/aws/push-approvals?connectorId=other');
    assert.equal(
      (otherConnector.results as { readonly approvals: readonly unknown[] }).approvals.length,
      0,
    );
    assert.equal((listed.results as { readonly approvals: readonly unknown[] }).approvals.length, 1);

    for (const query of [
      '?nope=1',
      '?state=weird',
      '?connectorId=Bad',
      '?limit=0',
      '?limit=129',
      '?limit=abc',
    ]) {
      await rejectsCode(
        () => h.call('GET', `/aws/push-approvals${query}`),
        'E_AWS_BAD_APPROVAL',
        422,
      );
    }

    await rejectsCode(
      () =>
        h.call('POST', '/aws/push-approvals/awspush-1/approve', {
          principal: 'alice@platform',
          body: {},
        }),
      'E_AWS_APPROVAL_FORBIDDEN',
      403,
    );
    for (const body of [[], { reason: 7 }, { nope: true }]) {
      await rejectsCode(
        () =>
          h.call('POST', '/aws/push-approvals/awspush-1/approve', {
            principal: 'bob@platform',
            body,
          }),
        'E_AWS_BAD_APPROVAL',
        422,
      );
    }
    await rejectsCode(
      () =>
        h.call('POST', '/aws/push-approvals/awspush-999/approve', {
          principal: 'bob@platform',
        }),
      'E_AWS_APPROVAL_NOT_FOUND',
      404,
    );
    await rejectsCode(
      () =>
        h.call('POST', '/aws/push-approvals/awspush-999/reject', {
          principal: 'bob@platform',
        }),
      'E_AWS_APPROVAL_NOT_FOUND',
      404,
    );
    assert.equal(server.requests.length, 0);

    const approved = await h.call('POST', '/aws/push-approvals/awspush-1/approve', {
      principal: 'bob@platform',
      body: { reason: '  reviewed  ' },
    });
    assert.equal(approved.status, 200);
    const completed = (approved.results as { readonly approval: Record<string, unknown> }).approval;
    assert.equal(completed['state'], 'completed');
    assert.equal(completed['decidedBy'], 'bob@platform');
    assert.equal(completed['decisionReason'], 'reviewed');
    assert.equal(typeof completed['decidedAt'], 'number');
    assert.deepEqual(completed['result'], { applied: 1, degraded: false });
    assert.equal(completed['error'], null);
    assert.deepEqual(
      (completed['history'] as Array<{ event: string; actor: string | null }>).map((entry) => [
        entry.event,
        entry.actor,
      ]),
      [
        ['requested', 'alice@platform'],
        ['approved', 'bob@platform'],
        ['completed', 'bob@platform'],
      ],
    );
    assert.equal(server.requests.length, 1);
    const put = server.requests[0]!;
    assert.equal(put.method, 'PUT');
    assert.ok(put.path.startsWith('/approval-bucket/k1'), put.path);
    assert.match(put.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAAPPROVALKEY\//);
    assert.equal(put.body, 'v1');

    await rejectsCode(
      () =>
        h.call('POST', '/aws/push-approvals/awspush-1/approve', {
          principal: 'bob@platform',
        }),
      'E_AWS_APPROVAL_CONFLICT',
      409,
    );
    await rejectsCode(
      () =>
        h.call('POST', '/aws/push-approvals/awspush-1/reject', {
          principal: 'bob@platform',
        }),
      'E_AWS_APPROVAL_CONFLICT',
      409,
    );

    const secondRequest = await h.call('POST', '/connectors/bucket/push', {
      principal: 'alice@platform',
      body: { items: [{ key: 'k2', body: 'v2' }] },
    });
    assert.equal(secondRequest.status, 202);
    assert.equal(
      (secondRequest.results as { readonly approval: { readonly approvalId: string } }).approval
        .approvalId,
      'awspush-2',
    );
    const rejected = await h.call('POST', '/aws/push-approvals/awspush-2/reject', {
      principal: 'carol@platform',
      body: { reason: 'no' },
    });
    const rejectedView = (rejected.results as { readonly approval: Record<string, unknown> })
      .approval;
    assert.equal(rejectedView['state'], 'rejected');
    assert.equal(rejectedView['decidedBy'], 'carol@platform');
    assert.equal(rejectedView['decisionReason'], 'no');
    assert.equal(server.requests.length, 1);
    await rejectsCode(
      () =>
        h.call('POST', '/aws/push-approvals/awspush-2/approve', {
          principal: 'bob@platform',
        }),
      'E_AWS_APPROVAL_CONFLICT',
      409,
    );

    const thirdRequest = await h.call('POST', '/connectors/bucket/push', {
      principal: 'alice@platform',
      body: { items: [{ key: 'boom', body: 'v3' }] },
    });
    assert.equal(thirdRequest.status, 202);
    assert.equal(
      (thirdRequest.results as { readonly approval: { readonly approvalId: string } }).approval
        .approvalId,
      'awspush-3',
    );
    await rejectsCode(
      () =>
        h.call('POST', '/aws/push-approvals/awspush-3/approve', {
          principal: 'bob@platform',
          body: {},
        }),
      'E_AWS_CONNECTOR_FAILED',
      502,
    );
    const failedList = await h.call('GET', '/aws/push-approvals?state=failed');
    const failedApprovals = (failedList.results as {
      readonly approvals: readonly Record<string, unknown>[];
    }).approvals;
    assert.equal(failedApprovals.length, 1);
    assert.equal(failedApprovals[0]?.['approvalId'], 'awspush-3');
    const failedError = failedApprovals[0]?.['error'] as { code: string; detail: string };
    assert.equal(failedError.code, 'E_AWS_CONNECTOR_FAILED');
    assert.ok(failedError.detail.length > 0);

    const all = await h.call('GET', '/aws/push-approvals');
    assert.deepEqual(
      (all.results as { readonly approvals: readonly { approvalId: string }[] }).approvals.map(
        (entry) => entry.approvalId,
      ),
      ['awspush-3', 'awspush-2', 'awspush-1'],
    );
  } finally {
    await server.close();
  }
});

test('approving a push fails the approval when the connector or driver capability is missing', async () => {
  const missingLedger = createAwsPushApprovals({ now: () => 10 });
  const ghost = missingLedger.request({
    connectorId: 'ghost',
    connectorKind: 's3',
    requestedBy: 'alice@platform',
    reason: null,
    items: [{ key: 'k', body: 'v' }],
  });
  const missingHarness = harness({ approvals: missingLedger });
  await rejectsCode(
    () =>
      missingHarness.call('POST', `/aws/push-approvals/${ghost.approvalId}/approve`, {
        principal: 'bob@platform',
      }),
    'E_AWS_CONNECTOR_NOT_FOUND',
    404,
  );
  assert.equal(missingLedger.get(ghost.approvalId)?.state, 'failed');
  assert.equal(missingLedger.get(ghost.approvalId)?.error?.code, 'E_AWS_CONNECTOR_NOT_FOUND');

  const capabilityLedger = createAwsPushApprovals({ now: () => 20 });
  const capabilityHarness = harness({
    approvals: capabilityLedger,
    extension: defineAwsExtension({
      overrides: {
        s3: {
          kind: 's3',
          health: async () => ({ ok: true, message: null }),
        } satisfies AwsConnectorDriver,
      },
    }),
  });
  const registered = await capabilityHarness.call('POST', '/admin/connectors', {
    body: { id: 'bucket', kind: 's3', location: 's3://bucket-ok', approval: 'required' },
  });
  assert.equal(registered.status, 200);
  const record = capabilityLedger.request({
    connectorId: 'bucket',
    connectorKind: 's3',
    requestedBy: 'alice@platform',
    reason: null,
    items: [{ key: 'k', body: 'v' }],
  });
  await rejectsCode(
    () =>
      capabilityHarness.call('POST', `/aws/push-approvals/${record.approvalId}/approve`, {
        principal: 'bob@platform',
      }),
    'E_CAPABILITY_UNSUPPORTED',
    403,
  );
  assert.equal(capabilityLedger.get(record.approvalId)?.state, 'failed');
  assert.equal(capabilityLedger.get(record.approvalId)?.error?.code, 'E_CAPABILITY_UNSUPPORTED');
});

test('aws gateway exposes direct approve and reject controls for host surfaces', async () => {
  const server = await startProtocolServer();
  const h = harness({
    region: 'us-east-1',
    endpoint: server.base,
    requestTimeoutMs: 2000,
    extension: defineAwsExtension({
      credentials: () => async () => ({
        accessKeyId: 'AKIAHOSTCONTROL',
        secretAccessKey: 'secret-host-control',
      }),
    }),
  });
  try {
    await h.call('POST', '/admin/connectors', {
      body: { id: 'direct-bucket', kind: 's3', location: 's3://direct-bucket', approval: 'required' },
    });
    const first = await h.call('POST', '/connectors/direct-bucket/push', {
      principal: 'alice@platform',
      body: { items: [{ key: 'direct/a', body: 'a' }] },
    });
    assert.equal(first.status, 202);
    const rejected = h.gateway.rejectPush('awspush-1', 'carol@platform', 'not needed');
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.decidedBy, 'carol@platform');
    assert.equal(rejected.decisionReason, 'not needed');
    assert.equal(server.requests.length, 0);

    const second = await h.call('POST', '/connectors/direct-bucket/push', {
      principal: 'alice@platform',
      body: { items: [{ key: 'direct/b', body: 'b' }] },
    });
    assert.equal(second.status, 202);
    const completed = await h.gateway.approvePush('awspush-2', 'bob@platform', 'ship it');
    assert.equal(completed.state, 'completed');
    assert.equal(completed.decidedBy, 'bob@platform');
    assert.equal(completed.decisionReason, 'ship it');
    assert.deepEqual(completed.result, { applied: 1, degraded: false });
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]?.method, 'PUT');
    assert.match(server.requests[0]?.authorization ?? '', /^AWS4-HMAC-SHA256 Credential=AKIAHOSTCONTROL\//);

    assert.throws(
      () => h.gateway.rejectPush('awspush-404', 'bob@platform', null),
      approvalError('E_AWS_APPROVAL_NOT_FOUND', 404),
    );
    await rejectsCode(
      () => h.gateway.approvePush('awspush-2', 'carol@platform', null),
      'E_AWS_APPROVAL_CONFLICT',
      409,
    );
  } finally {
    await server.close();
  }
});

test('push approval ledger expires pending approvals and records a decision timeline', () => {
  assert.deepEqual([...AWS_PUSH_APPROVAL_EVENTS], [
    'requested',
    'approved',
    'rejected',
    'completed',
    'failed',
    'expired',
  ]);
  assert.throws(
    () => createAwsPushApprovals({ now: () => 0, ttlMs: 0 }),
    approvalError('E_AWS_BAD_APPROVAL', 422),
  );
  for (const ttlMs of [MIN_AWS_PUSH_APPROVAL_TTL_MS - 1, MAX_AWS_PUSH_APPROVAL_TTL_MS + 1, 1500.5]) {
    assert.throws(
      () => createAwsPushApprovals({ now: () => 0, ttlMs }),
      approvalError('E_AWS_BAD_APPROVAL', 422),
    );
  }

  let now = 1000;
  const snapshots: AwsPushApprovalSnapshot[] = [];
  const ledger = createAwsPushApprovals({
    now: () => now,
    ttlMs: 1000,
    onChange: (snapshot) => snapshots.push(snapshot),
  });
  const awaiting = ledger.request(baseInput({ requestedBy: 'alice@platform', reason: 'window' }));
  assert.equal(awaiting.expiresAt, 2000);
  assert.deepEqual(awaiting.history, [
    { event: 'requested', at: 1000, actor: 'alice@platform', reason: 'window' },
  ]);
  assert.equal(snapshots.length, 1);
  now = 1999;
  assert.equal(ledger.get(awaiting.approvalId)?.state, 'pending');
  assert.equal(snapshots.length, 1);
  now = 2000;
  const expired = ledger.get(awaiting.approvalId);
  assert.equal(expired?.state, 'expired');
  assert.equal(expired?.decidedBy, null);
  assert.equal(expired?.decidedAt, 2000);
  assert.equal(expired?.result, null);
  assert.equal(expired?.error, null);
  assert.deepEqual(expired?.history, [
    { event: 'requested', at: 1000, actor: 'alice@platform', reason: 'window' },
    { event: 'expired', at: 2000, actor: null, reason: null },
  ]);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[1]?.approvals[0]?.state, 'expired');
  assert.throws(
    () => ledger.claim(awaiting.approvalId, 'bob@platform', null),
    approvalError('E_AWS_APPROVAL_EXPIRED', 410),
  );
  assert.throws(
    () => ledger.reject(awaiting.approvalId, 'bob@platform', null),
    approvalError('E_AWS_APPROVAL_EXPIRED', 410),
  );
  assert.deepEqual(
    ledger.list({ state: 'expired' }).map((entry) => entry.approvalId),
    [awaiting.approvalId],
  );
  assert.equal(snapshots.length, 2);

  now = 2000;
  const approved = ledger.request(baseInput({ requestedBy: 'carol@platform', reason: 'ship' }));
  assert.equal(approved.expiresAt, 3000);
  now = 2100;
  const claimed = ledger.claim(approved.approvalId, 'bob@platform', 'ok');
  assert.equal(claimed.state, 'approved');
  now = 2200;
  const completed = ledger.complete(approved.approvalId, { applied: 2, degraded: false });
  assert.deepEqual(
    completed.history.map((entry) => [entry.event, entry.at, entry.actor, entry.reason]),
    [
      ['requested', 2000, 'carol@platform', 'ship'],
      ['approved', 2100, 'bob@platform', 'ok'],
      ['completed', 2200, 'bob@platform', null],
    ],
  );

  now = 2300;
  const failing = ledger.request(baseInput({ requestedBy: 'dave@platform', reason: null }));
  ledger.claim(failing.approvalId, 'bob@platform', null);
  const failed = ledger.fail(failing.approvalId, {
    code: 'E_AWS_CONNECTOR_FAILED',
    detail: 'boom',
  });
  assert.deepEqual(
    failed.history.map((entry) => [entry.event, entry.actor, entry.reason]),
    [
      ['requested', 'dave@platform', null],
      ['approved', 'bob@platform', null],
      ['failed', 'bob@platform', 'E_AWS_CONNECTOR_FAILED'],
    ],
  );

  now = 2400;
  const rejecting = ledger.request(baseInput({ requestedBy: 'erin@platform', reason: null }));
  const rejected = ledger.reject(rejecting.approvalId, 'frank@platform', 'not needed');
  assert.deepEqual(
    rejected.history.map((entry) => [entry.event, entry.actor, entry.reason]),
    [
      ['requested', 'erin@platform', null],
      ['rejected', 'frank@platform', 'not needed'],
    ],
  );

  let clock = 5000;
  const churn = createAwsPushApprovals({ now: () => clock, ttlMs: 1000 });
  for (let index = 1; index <= MAX_AWS_PUSH_APPROVALS; index += 1) {
    churn.request(baseInput({ requestedBy: `user-${index}@platform` }));
  }
  assert.throws(
    () => churn.request(baseInput({ requestedBy: 'blocked@platform' })),
    approvalError('E_AWS_APPROVAL_LIMIT', 409),
  );
  clock = 6100;
  const nextRecord = churn.request(baseInput({ requestedBy: 'new@platform' }));
  assert.equal(nextRecord.expiresAt, 7100);
  assert.equal(churn.get('awspush-1'), null);
  assert.equal(churn.snapshot().approvals.length, MAX_AWS_PUSH_APPROVALS);
  assert.equal(
    churn.snapshot().approvals.filter((entry) => entry.state === 'expired').length,
    MAX_AWS_PUSH_APPROVALS - 1,
  );
});

test('push approval schema 2 snapshots validate expiry and history strictly', () => {
  const ledger = createAwsPushApprovals({ now: () => 1000, ttlMs: 1000 });
  ledger.request(baseInput({ reason: 'sync' }));
  const raw = JSON.parse(JSON.stringify(ledger.snapshot())) as {
    schema: number;
    approvals: Array<Record<string, unknown>>;
  };
  assert.equal(raw.schema, 3);
  assert.equal(raw.approvals[0]?.['expiresAt'], 2000);
  const record = raw.approvals[0]!;
  const history = record['history'] as Array<Record<string, unknown>>;
  assert.deepEqual(history, [
    { event: 'requested', at: 1000, actor: 'alice@platform', reason: 'sync' },
  ]);
  const restore = (patch: Record<string, unknown>) =>
    parseAwsPushApprovalSnapshot({
      schema: 2,
      nextSeq: 1,
      approvals: [{ ...record, ...patch }],
    });
  assert.equal(parseAwsPushApprovalSnapshot(raw).approvals.length, 1);

  for (const patch of [
    { expiresAt: null },
    { expiresAt: -1 },
    { expiresAt: 1.5 },
    { expiresAt: '1500' },
  ]) {
    assert.equal(restore(patch).approvals.length, 0, `must reject ${JSON.stringify(patch)}`);
  }
  const invalidHistories: unknown[] = [
    null,
    'nope',
    [],
    7,
    Array.from({ length: MAX_AWS_PUSH_APPROVAL_HISTORY + 1 }, (_, index) => ({
      event: 'requested',
      at: index,
      actor: null,
      reason: null,
    })),
    [{ event: 'boom', at: 1, actor: null, reason: null }],
    [7],
    [{ event: 'requested', at: -1, actor: null, reason: null }],
    [{ event: 'requested', at: 1, actor: 'x'.repeat(257), reason: null }],
    [{ event: 'requested', at: 1, actor: null, reason: 7 }],
    [{ event: 'requested', at: 1, actor: null, reason: 'x'.repeat(513) }],
  ];
  for (const invalid of invalidHistories) {
    assert.equal(
      restore({ history: invalid }).approvals.length,
      0,
      `must reject history ${JSON.stringify(invalid)}`,
    );
  }

  const legacy = parseAwsPushApprovalSnapshot({
    schema: 1,
    nextSeq: 4,
    approvals: [
      {
        ...record,
        state: 'completed',
        decidedBy: 'bob@platform',
        decidedAt: 1200,
        result: { applied: 1, degraded: false },
      },
      {
        ...record,
        approvalId: 'awspush-2',
        state: 'failed',
        decidedBy: 'bob@platform',
        decidedAt: 1200,
        error: { code: 'E', detail: 'd' },
      },
    ],
  });
  assert.deepEqual(
    legacy.approvals.map((entry) => entry.history.map((step) => step.event)),
    [
      ['requested', 'approved', 'completed'],
      ['requested', 'approved', 'failed'],
    ],
  );
  assert.equal(legacy.approvals[0]?.expiresAt, 1000 + DEFAULT_AWS_PUSH_APPROVAL_TTL_MS);
  assert.equal(legacy.approvals[1]?.decidedBy, 'bob@platform');

  const approvedHistory = [
    ...history,
    { event: 'approved', at: 1200, actor: 'bob@platform', reason: 'ok' },
  ];
  const normalized = parseAwsPushApprovalSnapshot({
    schema: 2,
    nextSeq: 2,
    approvals: [
      {
        ...record,
        state: 'approved',
        decidedBy: 'bob@platform',
        decidedAt: 1200,
        history: approvedHistory,
      },
    ],
  }).approvals[0];
  assert.equal(normalized?.state, 'failed');
  assert.deepEqual(
    normalized?.history.map((entry) => entry.event),
    ['requested', 'approved', 'failed'],
  );
  assert.equal(normalized?.history[2]?.actor, 'bob@platform');

  const expiredBase = {
    ...record,
    state: 'expired',
    decidedBy: null,
    decidedAt: 2000,
    history: [...history, { event: 'expired', at: 2000, actor: null, reason: null }],
  };
  assert.equal(
    parseAwsPushApprovalSnapshot({
      schema: 2,
      nextSeq: 2,
      approvals: [expiredBase],
    }).approvals[0]?.state,
    'expired',
  );
  for (const patch of [
    { decidedBy: 'bob@platform' },
    { decidedAt: null },
    { result: { applied: 1, degraded: false } },
    { error: { code: 'E', detail: 'd' } },
  ]) {
    assert.equal(
      parseAwsPushApprovalSnapshot({
        schema: 2,
        nextSeq: 2,
        approvals: [{ ...expiredBase, ...patch }],
      }).approvals.length,
      0,
      `must reject expired patch ${JSON.stringify(patch)}`,
    );
  }
  assert.equal(
    parseAwsPushApprovalSnapshot({
      schema: 1,
      nextSeq: 2,
      approvals: [{ ...record, state: 'expired' }],
    }).approvals.length,
    0,
  );

  const longHistory = Array.from({ length: MAX_AWS_PUSH_APPROVAL_HISTORY }, (_, index) => ({
    event: 'requested',
    at: 1000 + index,
    actor: 'alice@platform',
    reason: `step-${index}`,
  }));
  const longLedger = createAwsPushApprovals({
    now: () => 2000,
    ttlMs: 5000,
    snapshot: {
      schema: 2,
      nextSeq: 2,
      approvals: [{ ...record, expiresAt: 9000, history: longHistory }],
    },
  });
  const claimed = longLedger.claim('awspush-1', 'bob@platform', 'late');
  assert.equal(claimed.history.length, MAX_AWS_PUSH_APPROVAL_HISTORY);
  assert.equal(claimed.history[0]?.reason, 'step-1');
  assert.equal(claimed.history.at(-1)?.event, 'approved');
});

test('push approval ledger enforces quorum and approver allowlists', () => {
  for (const quorum of [0, MAX_AWS_PUSH_APPROVAL_QUORUM + 1, 1.5, '2' as unknown as number]) {
    assert.throws(
      () => createAwsPushApprovals({ quorum }),
      approvalError('E_AWS_BAD_APPROVAL', 422),
    );
  }
  for (const approvers of [
    'alice' as unknown as readonly string[],
    [''],
    ['   '],
    ['a'.repeat(257)],
    ['alice', 'alice'],
    Array.from({ length: MAX_AWS_PUSH_APPROVERS + 1 }, (_, index) => `user-${index}`),
    [7 as unknown as string],
  ]) {
    assert.throws(
      () => createAwsPushApprovals({ approvers }),
      approvalError('E_AWS_BAD_APPROVAL', 422),
    );
  }

  let now = 1000;
  const snapshots: AwsPushApprovalSnapshot[] = [];
  const ledger = createAwsPushApprovals({
    now: () => now,
    ttlMs: 60000,
    quorum: 3,
    approvers: ['requester@platform', 'alice@platform', 'bob@platform', 'carol@platform'],
    onChange: (snapshot) => snapshots.push(snapshot),
  });
  const record = ledger.request(baseInput({ requestedBy: 'requester@platform', reason: 'triple' }));
  assert.equal(record.quorum, 3);
  assert.deepEqual(record.approvals, []);

  assert.throws(
    () => ledger.claim(record.approvalId, 'mallory@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.throws(
    () => ledger.reject(record.approvalId, 'mallory@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.throws(
    () => ledger.claim(record.approvalId, 'requester@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );

  now = 1100;
  const first = ledger.claim(record.approvalId, 'alice@platform', 'first look');
  assert.equal(first.state, 'pending');
  assert.equal(first.decidedBy, null);
  assert.equal(first.decidedAt, null);
  assert.equal(first.decisionReason, null);
  assert.deepEqual(first.approvals, [
    { actor: 'alice@platform', at: 1100, reason: 'first look' },
  ]);
  assert.throws(
    () => ledger.claim(record.approvalId, 'alice@platform', 'again'),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );

  now = 1200;
  const second = ledger.claim(record.approvalId, 'bob@platform', null);
  assert.equal(second.state, 'pending');
  assert.equal(second.approvals.length, 2);
  assert.equal(second.decidedBy, null);

  now = 1300;
  const third = ledger.claim(record.approvalId, 'carol@platform', 'ship');
  assert.equal(third.state, 'approved');
  assert.equal(third.decidedBy, 'carol@platform');
  assert.equal(third.decidedAt, 1300);
  assert.equal(third.decisionReason, 'ship');
  assert.deepEqual(
    third.approvals.map((grant) => [grant.actor, grant.at, grant.reason]),
    [
      ['alice@platform', 1100, 'first look'],
      ['bob@platform', 1200, null],
      ['carol@platform', 1300, 'ship'],
    ],
  );
  assert.deepEqual(
    third.history.map((entry) => [entry.event, entry.actor]),
    [
      ['requested', 'requester@platform'],
      ['approved', 'alice@platform'],
      ['approved', 'bob@platform'],
      ['approved', 'carol@platform'],
    ],
  );
  now = 1400;
  const completed = ledger.complete(record.approvalId, { applied: 3, degraded: false });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.approvals.length, 3);
  assert.deepEqual(
    completed.history.map((entry) => entry.event),
    ['requested', 'approved', 'approved', 'approved', 'completed'],
  );
  assert.throws(
    () => ledger.complete(record.approvalId, { applied: 1, degraded: false }),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );

  now = 2000;
  const mixed = ledger.request(baseInput({ requestedBy: 'requester@platform', reason: null }));
  ledger.claim(mixed.approvalId, 'alice@platform', null);
  const rejected = ledger.reject(mixed.approvalId, 'bob@platform', 'stop');
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.decidedBy, 'bob@platform');
  assert.equal(rejected.approvals.length, 1);

  now = 3000;
  const stale = ledger.request(baseInput({ requestedBy: 'requester@platform', reason: null }));
  ledger.claim(stale.approvalId, 'alice@platform', 'partial');
  now = 3000 + 60000;
  const expired = ledger.get(stale.approvalId);
  assert.equal(expired?.state, 'expired');
  assert.equal(expired?.approvals.length, 1);
  assert.equal(expired?.decidedBy, null);
  assert.throws(
    () => ledger.claim(stale.approvalId, 'bob@platform', null),
    approvalError('E_AWS_APPROVAL_EXPIRED', 410),
  );
  assert.equal(snapshots.at(-1)?.schema, 3);

  // Without an allowlist any distinct principal may decide.
  const openLedger = createAwsPushApprovals({ now: () => 5000, quorum: 2 });
  const open = openLedger.request(baseInput({ requestedBy: 'requester@platform', reason: null }));
  openLedger.claim(open.approvalId, 'alice@platform', null);
  const openRejected = openLedger.reject(open.approvalId, 'mallory@platform', 'enough');
  assert.equal(openRejected.state, 'rejected');
  assert.equal(openRejected.approvals.length, 1);
  assert.equal(createAwsPushApprovals().request(baseInput()).quorum, MIN_AWS_PUSH_APPROVAL_QUORUM);
});

test('push approval schema 3 snapshots validate quorum and grants strictly', () => {
  let now = 1000;
  const ledger = createAwsPushApprovals({ now: () => now, quorum: 2 });
  const record = ledger.request(baseInput({ requestedBy: 'alice@platform' }));
  now = 1100;
  ledger.claim(record.approvalId, 'bob@platform', 'first');
  const raw = JSON.parse(JSON.stringify(ledger.snapshot())) as {
    schema: number;
    nextSeq: number;
    approvals: Array<Record<string, unknown>>;
  };
  assert.equal(raw.schema, 3);
  const pending = raw.approvals[0]!;
  assert.equal(pending['quorum'], 2);
  assert.deepEqual(pending['approvals'], [
    { actor: 'bob@platform', at: 1100, reason: 'first' },
  ]);
  const restore = (patch: Record<string, unknown>) =>
    parseAwsPushApprovalSnapshot({
      schema: 3,
      nextSeq: 2,
      approvals: [{ ...pending, ...patch }],
    });
  assert.equal(parseAwsPushApprovalSnapshot(raw).approvals.length, 1);
  assert.equal(parseAwsPushApprovalSnapshot(raw).approvals[0]?.state, 'pending');

  for (const quorum of [null, 0, MAX_AWS_PUSH_APPROVAL_QUORUM + 1, 1.5, '2']) {
    assert.equal(
      restore({ quorum }).approvals.length,
      0,
      `must reject quorum ${JSON.stringify(quorum)}`,
    );
  }
  const bobGrant = { actor: 'bob@platform', at: 1100, reason: 'first' };
  const carolGrant = { actor: 'carol@platform', at: 1200, reason: 'ship' };
  const invalidGrants: unknown[] = [
    null,
    'nope',
    [bobGrant, { actor: 'bob@platform', at: 1200, reason: null }],
    [bobGrant, carolGrant],
    [bobGrant, { ...carolGrant, actor: 'dave@platform' }, { ...carolGrant, actor: 'erin@platform' }],
    [{ actor: '', at: 1100, reason: null }],
    [{ actor: 'bob@platform', at: -1, reason: null }],
    [{ actor: 'bob@platform', at: 1100, reason: 7 }],
    [{ actor: 'bob@platform', at: 1100, reason: 'x'.repeat(513) }],
    [7],
  ];
  for (const grants of invalidGrants) {
    assert.equal(
      restore({ quorum: 2, approvals: grants }).approvals.length,
      0,
      `must reject grants ${JSON.stringify(grants)}`,
    );
  }
  const partial = restore({ quorum: 3, approvals: [bobGrant, carolGrant] }).approvals[0];
  assert.equal(partial?.state, 'pending');
  assert.equal(partial?.quorum, 3);
  assert.equal(partial?.approvals.length, 2);
  assert.equal(partial?.decidedBy, null);

  const approvedBase = {
    ...pending,
    state: 'approved',
    decidedBy: 'carol@platform',
    decidedAt: 1200,
    decisionReason: 'ship',
    history: [
      { event: 'requested', at: 1000, actor: 'alice@platform', reason: null },
      { event: 'approved', at: 1100, actor: 'bob@platform', reason: 'first' },
      { event: 'approved', at: 1200, actor: 'carol@platform', reason: 'ship' },
    ],
    approvals: [bobGrant, carolGrant],
  };
  const approvedSnapshot = (patch: Record<string, unknown>) =>
    parseAwsPushApprovalSnapshot({
      schema: 3,
      nextSeq: 2,
      approvals: [{ ...approvedBase, ...patch }],
    }).approvals[0];
  const interrupted = approvedSnapshot({});
  assert.equal(interrupted?.state, 'failed');
  assert.equal(interrupted?.error?.code, 'E_AWS_CONNECTOR_FAILED');
  assert.deepEqual(
    interrupted?.history.map((entry) => entry.event),
    ['requested', 'approved', 'approved', 'failed'],
  );
  assert.equal(approvedSnapshot({ decidedBy: 'dave@platform' }), undefined);
  assert.equal(approvedSnapshot({ approvals: [bobGrant] }), undefined);
  const normalized = approvedSnapshot({
    decidedBy: 'mallory@platform',
    approvals: [bobGrant, { actor: 'mallory@platform', at: 1200, reason: null }],
  });
  assert.equal(normalized?.state, 'failed');
  assert.equal(normalized?.error?.code, 'E_AWS_CONNECTOR_FAILED');
  assert.deepEqual(
    normalized?.history.map((entry) => entry.event),
    ['requested', 'approved', 'approved', 'failed'],
  );
  assert.equal(
    parseAwsPushApprovalSnapshot({
      schema: 3,
      nextSeq: 2,
      approvals: [
        {
          ...approvedBase,
          state: 'rejected',
          decidedBy: 'dave@platform',
          decidedAt: 1200,
          history: [
            { event: 'requested', at: 1000, actor: 'alice@platform', reason: null },
            { event: 'rejected', at: 1200, actor: 'dave@platform', reason: null },
          ],
        },
      ],
    }).approvals.length,
    0,
  );
  assert.equal(
    restore({
      state: 'expired',
      decidedBy: null,
      decidedAt: 2000,
      approvals: [bobGrant, carolGrant],
    }).approvals.length,
    0,
  );

  const legacyTwo = parseAwsPushApprovalSnapshot({
    schema: 2,
    nextSeq: 3,
    approvals: [
      { ...pending, quorum: 2, approvals: [bobGrant] },
      {
        ...pending,
        approvalId: 'awspush-2',
        state: 'completed',
        decidedBy: 'carol@platform',
        decidedAt: 1200,
        decisionReason: 'done',
        result: { applied: 1, degraded: false },
        history: [
          { event: 'requested', at: 1000, actor: 'alice@platform', reason: null },
          { event: 'approved', at: 1200, actor: 'carol@platform', reason: 'done' },
          { event: 'completed', at: 1200, actor: 'carol@platform', reason: null },
        ],
      },
    ],
  });
  assert.equal(legacyTwo.approvals.length, 2);
  assert.equal(legacyTwo.approvals[0]?.quorum, 1);
  assert.deepEqual(legacyTwo.approvals[0]?.approvals, []);
  assert.equal(legacyTwo.approvals[1]?.quorum, 1);
  assert.deepEqual(legacyTwo.approvals[1]?.approvals, [
    { actor: 'carol@platform', at: 1200, reason: 'done' },
  ]);
  assert.deepEqual(
    legacyTwo.approvals[1]?.history.map((entry) => entry.event),
    ['requested', 'approved', 'completed'],
  );

  const legacyOne = parseAwsPushApprovalSnapshot({
    schema: 1,
    nextSeq: 2,
    approvals: [
      {
        ...pending,
        state: 'rejected',
        decidedBy: 'dave@platform',
        decidedAt: 1200,
        decisionReason: null,
        approvals: [bobGrant],
      },
    ],
  }).approvals[0];
  assert.equal(legacyOne?.quorum, 1);
  assert.deepEqual(legacyOne?.approvals, []);
  assert.equal(legacyOne?.state, 'rejected');
  assert.deepEqual(
    legacyOne?.history.map((entry) => entry.event),
    ['requested', 'rejected'],
  );
});
