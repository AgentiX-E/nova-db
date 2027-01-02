import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AWS_PUSH_APPROVAL_AUDIT_FORMATS,
  AWS_PUSH_APPROVAL_AUDIT_GENESIS,
  AWS_PUSH_APPROVAL_EVENTS,
  AWS_PUSH_APPROVAL_GROUP_PATTERN,
  DEFAULT_AWS_PUSH_APPROVAL_AUDIT_LIMIT,
  DEFAULT_AWS_PUSH_APPROVAL_TTL_MS,
  MAX_AWS_PUSH_APPROVAL_AUDIT,
  MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT,
  MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS,
  MAX_AWS_PUSH_APPROVAL_GROUPS,
  MAX_AWS_PUSH_APPROVAL_HISTORY,
  MAX_AWS_PUSH_APPROVAL_QUORUM,
  MAX_AWS_PUSH_APPROVAL_TTL_MS,
  MAX_AWS_PUSH_APPROVALS,
  MAX_AWS_PUSH_APPROVERS,
  MIN_AWS_PUSH_APPROVAL_QUORUM,
  MIN_AWS_PUSH_APPROVAL_TTL_MS,
  NovaError,
  awsPushApprovalAuditDigest,
  createAwsGateway,
  createAwsPushApprovals,
  defineAwsExtension,
  formatAwsPushApproval,
  formatAwsPushApprovalAuditCsv,
  formatAwsPushApprovalAuditJsonl,
  observeAwsPushApprovalSnapshot,
  parseAwsPushApprovalReason,
  parseAwsPushApprovalSnapshot,
  verifyAwsPushApprovalAudit,
} from '../src/index.ts';
import type {
  AwsConnectorDriver,
  AwsConnectorKind,
  AwsGateway,
  AwsGatewayHost,
  AwsHttpContext,
  AwsHttpReply,
  AwsPushApprovalAuditEntry,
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
  assert.equal(snapshots.at(-1)?.schema, 6);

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
      groups: null,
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
  assert.equal(raw.schema, 6);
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
  assert.equal(snapshots.at(-1)?.schema, 6);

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
  assert.equal(raw.schema, 6);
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

test('push approval audit log chains lifecycle events, pages and exports', () => {
  let now = 1000;
  const ledger = createAwsPushApprovals({ now: () => now });
  assert.equal(ledger.verifyAudit().valid, true);
  assert.deepEqual(ledger.verifyAudit(), {
    valid: true,
    checked: 0,
    head: null,
    anchor: null,
    brokenAt: null,
    reason: null,
  });
  assert.deepEqual(ledger.audit(), {
    entries: [],
    nextAfter: null,
    matched: 0,
    head: null,
    anchor: null,
    intact: true,
  });

  const completed = ledger.request(
    baseInput({ requestedBy: 'alice@platform', reason: 'rotate "values", now' }),
  );
  now = 1100;
  ledger.claim(completed.approvalId, 'bob@platform', 'looks good');
  now = 1200;
  ledger.complete(completed.approvalId, { applied: 2, degraded: false });
  now = 1300;
  const rejected = ledger.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  now = 1350;
  ledger.reject(rejected.approvalId, 'carol@platform', 'not\nexpected');
  now = 1400;
  const failed = ledger.request(
    baseInput({
      connectorId: 'events',
      connectorKind: 'sqs',
      requestedBy: 'dave@platform',
      reason: 'replay',
    }),
  );
  now = 1450;
  ledger.claim(failed.approvalId, 'erin@platform', null);
  now = 1500;
  ledger.fail(failed.approvalId, { code: 'E_AWS_CONNECTOR_FAILED', detail: 'boom' });

  const page = ledger.audit();
  assert.equal(page.intact, true);
  assert.equal(page.anchor, null);
  assert.equal(page.matched, 8);
  assert.equal(page.nextAfter, null);
  assert.deepEqual(
    page.entries.map((entry) => [entry.seq, entry.approvalId, entry.event, entry.state]),
    [
      [1, 'awspush-1', 'requested', 'pending'],
      [2, 'awspush-1', 'approved', 'approved'],
      [3, 'awspush-1', 'completed', 'completed'],
      [4, 'awspush-2', 'requested', 'pending'],
      [5, 'awspush-2', 'rejected', 'rejected'],
      [6, 'awspush-3', 'requested', 'pending'],
      [7, 'awspush-3', 'approved', 'approved'],
      [8, 'awspush-3', 'failed', 'failed'],
    ],
  );
  const first = page.entries[0]!;
  assert.equal(first.at, 1000);
  assert.equal(first.connectorId, 'orders');
  assert.equal(first.connectorKind, 'dynamodb');
  assert.equal(first.actor, 'alice@platform');
  assert.equal(first.reason, 'rotate "values", now');
  assert.equal(first.prev, AWS_PUSH_APPROVAL_AUDIT_GENESIS);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.equal(awsPushApprovalAuditDigest(first), first.digest);
  const second = page.entries[1]!;
  assert.equal(second.prev, first.digest);
  assert.equal(second.at, 1100);
  assert.equal(second.actor, 'bob@platform');
  assert.equal(second.reason, 'looks good');
  const third = page.entries[2]!;
  assert.equal(third.prev, second.digest);
  assert.equal(third.actor, 'bob@platform');
  assert.equal(third.reason, null);
  const last = page.entries[7]!;
  assert.equal(last.at, 1500);
  assert.equal(last.actor, 'erin@platform');
  assert.equal(last.reason, 'E_AWS_CONNECTOR_FAILED');
  assert.deepEqual(page.head, { seq: 8, digest: last.digest });
  assert.deepEqual(ledger.verifyAudit(), {
    valid: true,
    checked: 8,
    head: { seq: 8, digest: last.digest },
    anchor: null,
    brokenAt: null,
    reason: null,
  });
  assert.deepEqual(ledger.snapshot().audit, {
    anchor: null,
    entries: page.entries,
    intact: true,
  });

  // Two-grant quorum records each grant as an event with its intermediate state.
  let quorumNow = 2000;
  const quorumLedger = createAwsPushApprovals({ now: () => quorumNow, quorum: 2 });
  const partial = quorumLedger.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  quorumNow = 2100;
  quorumLedger.claim(partial.approvalId, 'bob@platform', 'first');
  quorumNow = 2200;
  quorumLedger.claim(partial.approvalId, 'carol@platform', 'second');
  quorumNow = 2300;
  quorumLedger.complete(partial.approvalId, { applied: 1, degraded: false });
  assert.deepEqual(
    quorumLedger.audit().entries.map((entry) => [entry.event, entry.state, entry.actor]),
    [
      ['requested', 'pending', 'alice@platform'],
      ['approved', 'pending', 'bob@platform'],
      ['approved', 'approved', 'carol@platform'],
      ['completed', 'completed', 'carol@platform'],
    ],
  );

  // Expiry settles the pending request into an audit entry at its expiry time.
  let expiryNow = 3000;
  const expiryLedger = createAwsPushApprovals({ now: () => expiryNow, ttlMs: 1000 });
  const leaving = expiryLedger.request(baseInput({ requestedBy: 'alice@platform', reason: 'lease' }));
  expiryNow = 4000;
  assert.equal(expiryLedger.get(leaving.approvalId)?.state, 'expired');
  const expiredEntry = expiryLedger.audit().entries.at(-1);
  assert.equal(expiredEntry?.event, 'expired');
  assert.equal(expiredEntry?.state, 'expired');
  assert.equal(expiredEntry?.at, 4000);
  assert.equal(expiredEntry?.actor, null);
  assert.equal(expiredEntry?.reason, null);
  assert.equal(expiryLedger.verifyAudit().valid, true);

  // Filters, cursor pagination and query validation.
  assert.deepEqual(
    ledger.audit({ approvalId: 'awspush-2' }).entries.map((entry) => entry.seq),
    [4, 5],
  );
  assert.deepEqual(
    ledger.audit({ event: 'approved' }).entries.map((entry) => entry.seq),
    [2, 7],
  );
  const firstPage = ledger.audit({ limit: 3 });
  assert.equal(firstPage.entries.length, 3);
  assert.equal(firstPage.matched, 8);
  assert.equal(firstPage.nextAfter, 3);
  const secondPage = ledger.audit({ after: 3, limit: 3 });
  assert.deepEqual(secondPage.entries.map((entry) => entry.seq), [4, 5, 6]);
  assert.equal(secondPage.matched, 5);
  assert.equal(secondPage.nextAfter, 6);
  const tail = ledger.audit({ after: 6, limit: 3 });
  assert.deepEqual(tail.entries.map((entry) => entry.seq), [7, 8]);
  assert.equal(tail.matched, 2);
  assert.equal(tail.nextAfter, null);
  const beyond = ledger.audit({ after: 99 });
  assert.deepEqual(beyond.entries, []);
  assert.equal(beyond.matched, 0);
  assert.equal(beyond.nextAfter, null);
  assert.deepEqual(beyond.head, page.head);
  assert.equal(DEFAULT_AWS_PUSH_APPROVAL_AUDIT_LIMIT, 100);
  for (const query of [
    { after: -1 },
    { after: 1.5 },
    { limit: 0 },
    { limit: MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT + 1 },
    { limit: 1.5 },
    { event: 'withdrawn' as unknown as 'approved' },
    { approvalId: 'bad' },
  ]) {
    assert.throws(() => ledger.audit(query), approvalError('E_AWS_BAD_APPROVAL', 422));
  }

  // Export formats.
  assert.deepEqual([...AWS_PUSH_APPROVAL_AUDIT_FORMATS], ['json', 'jsonl', 'csv']);
  const jsonl = formatAwsPushApprovalAuditJsonl(page.entries);
  const jsonlLines = jsonl.trimEnd().split('\n');
  assert.equal(jsonlLines.length, 8);
  assert.deepEqual(JSON.parse(jsonlLines[0]!), first);
  assert.equal(formatAwsPushApprovalAuditJsonl([]), '');
  const simpleCsv = formatAwsPushApprovalAuditCsv(page.entries.slice(0, 3));
  const csvRows = simpleCsv.trimEnd().split('\n');
  assert.equal(csvRows.length, 4);
  assert.equal(
    csvRows[0],
    'seq,at,approvalId,connectorId,connectorKind,event,state,actor,reason,prev,digest',
  );
  assert.equal(
    csvRows[1],
    `1,1000,awspush-1,orders,dynamodb,requested,pending,alice@platform,"rotate ""values"", now",${AWS_PUSH_APPROVAL_AUDIT_GENESIS},${first.digest}`,
  );
  assert.equal(
    csvRows[2],
    `2,1100,awspush-1,orders,dynamodb,approved,approved,bob@platform,looks good,${first.digest},${second.digest}`,
  );
  assert.equal(
    csvRows[3],
    `3,1200,awspush-1,orders,dynamodb,completed,completed,bob@platform,,${second.digest},${third.digest}`,
  );
  assert.ok(formatAwsPushApprovalAuditCsv(page.entries).includes('"not\nexpected"'));
  assert.equal(
    formatAwsPushApprovalAuditCsv([]),
    'seq,at,approvalId,connectorId,connectorKind,event,state,actor,reason,prev,digest\n',
  );

  // Standalone verification reports the exact broken link.
  assert.deepEqual(verifyAwsPushApprovalAudit(page.entries), {
    valid: true,
    checked: 8,
    head: { seq: 8, digest: last.digest },
    anchor: null,
    brokenAt: null,
    reason: null,
  });
  const anchored = verifyAwsPushApprovalAudit(page.entries.slice(3), {
    seq: 3,
    digest: third.digest,
  });
  assert.equal(anchored.valid, true);
  assert.equal(anchored.checked, 5);
  assert.deepEqual(anchored.head, { seq: 8, digest: last.digest });
  assert.deepEqual(anchored.anchor, { seq: 3, digest: third.digest });
  assert.deepEqual(
    verifyAwsPushApprovalAudit([{ ...first, reason: 'edited' }, ...page.entries.slice(1)]),
    {
      valid: false,
      checked: 0,
      head: null,
      anchor: null,
      brokenAt: 1,
      reason: 'digest mismatch',
    },
  );
  assert.deepEqual(verifyAwsPushApprovalAudit([first, ...page.entries.slice(2)]), {
    valid: false,
    checked: 1,
    head: { seq: 1, digest: first.digest },
    anchor: null,
    brokenAt: 3,
    reason: 'audit sequence gap',
  });
  assert.deepEqual(verifyAwsPushApprovalAudit([first, { ...second, prev: 'f'.repeat(64) }]), {
    valid: false,
    checked: 1,
    head: { seq: 1, digest: first.digest },
    anchor: null,
    brokenAt: 2,
    reason: 'previous digest mismatch',
  });
});

test('push approval audit log detects tampering, trims and migrates older snapshots', () => {
  let now = 1000;
  const ledger = createAwsPushApprovals({ now: () => now });
  const record = ledger.request(baseInput({ requestedBy: 'alice@platform', reason: 'one' }));
  now = 1100;
  ledger.claim(record.approvalId, 'bob@platform', 'two');
  now = 1200;
  ledger.complete(record.approvalId, { applied: 1, degraded: false });
  const snapshot = JSON.parse(JSON.stringify(ledger.snapshot())) as {
    schema: number;
    nextSeq: number;
    approvals: unknown[];
    audit: { anchor: unknown; entries: Array<Record<string, unknown>>; intact: boolean };
  };
  assert.equal(snapshot.schema, 6);
  assert.equal(snapshot.audit.intact, true);
  assert.equal(snapshot.audit.entries.length, 3);
  assert.equal(snapshot.audit.anchor, null);
  const entries = snapshot.audit.entries as unknown as AwsPushApprovalAuditEntry[];

  const restore = (audit: unknown) =>
    createAwsPushApprovals({
      now: () => 2000,
      snapshot: { schema: 4, nextSeq: 2, approvals: snapshot.approvals, audit },
    });

  // Editing one recorded field breaks the digest at that entry.
  const tampered = restore({
    anchor: null,
    entries: entries.map((entry, index) => (index === 1 ? { ...entry, reason: 'edited' } : entry)),
    intact: true,
  });
  assert.equal(tampered.audit().intact, true);
  assert.deepEqual(tampered.verifyAudit(), {
    valid: false,
    checked: 1,
    head: { seq: 1, digest: entries[0]!.digest },
    anchor: null,
    brokenAt: 2,
    reason: 'digest mismatch',
  });

  // Deleting a middle entry leaves a sequence gap.
  const deleted = restore({
    anchor: null,
    entries: [entries[0], entries[2]],
    intact: true,
  });
  assert.equal(deleted.verifyAudit().valid, false);
  assert.equal(deleted.verifyAudit().brokenAt, 3);
  assert.equal(deleted.verifyAudit().reason, 'audit sequence gap');

  // Duplicate entries mark the stored log as not intact.
  const duplicated = restore({
    anchor: null,
    entries: [entries[0], entries[0], entries[2]],
    intact: true,
  });
  assert.equal(duplicated.audit().intact, false);
  assert.equal(duplicated.verifyAudit().valid, false);
  assert.equal(
    duplicated.verifyAudit().reason,
    'audit log was missing or malformed in the stored snapshot',
  );

  const invalidEntries: unknown[] = [
    'not-an-object',
    { ...entries[0], seq: '1' },
    { ...entries[0], seq: 1.5 },
    { ...entries[0], seq: 0 },
    { ...entries[0], at: 'x' },
    { ...entries[0], at: 1.5 },
    { ...entries[0], at: -1 },
    { ...entries[0], approvalId: 7 },
    { ...entries[0], approvalId: 'bad' },
    { ...entries[0], connectorId: 7 },
    { ...entries[0], connectorId: 'Orders' },
    { ...entries[0], connectorKind: 7 },
    { ...entries[0], connectorKind: 'oracle' },
    { ...entries[0], event: 7 },
    { ...entries[0], event: 'withdrawn' },
    { ...entries[0], state: 7 },
    { ...entries[0], state: 'withdrawn' },
    { ...entries[0], actor: '' },
    { ...entries[0], actor: 7 },
    { ...entries[0], actor: 'a'.repeat(257) },
    { ...entries[0], reason: 7 },
    { ...entries[0], reason: 'x'.repeat(513) },
    { ...entries[0], prev: 7 },
    { ...entries[0], prev: 'x' },
    { ...entries[0], digest: 7 },
    { ...entries[0], digest: 'x' },
  ];
  for (const invalid of invalidEntries) {
    const log = restore({ anchor: null, entries: [invalid], intact: true }).audit();
    assert.equal(log.intact, false, `must reject audit entry ${JSON.stringify(invalid)}`);
    assert.equal(log.entries.length, 0);
  }

  // Missing or malformed audit containers are reported as not intact.
  for (const audit of [
    undefined,
    null,
    'x',
    { anchor: null, entries: 'nope' },
    { anchor: 'x', entries: [] },
    { anchor: { seq: 0, digest: 'x'.repeat(64) }, entries: [] },
    { anchor: { seq: 1, digest: 'x' }, entries: [] },
  ]) {
    const brokenCase = restore(audit);
    assert.equal(brokenCase.audit().intact, false);
    const verification = brokenCase.verifyAudit();
    assert.equal(verification.valid, false);
    assert.equal(
      verification.reason,
      'audit log was missing or malformed in the stored snapshot',
    );
  }

  // A broken load stays flagged after new lifecycle events append to it.
  const broken = restore({ anchor: null, entries: 'nope' });
  const fresh = broken.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  assert.equal(fresh.approvalId, 'awspush-2');
  assert.equal(broken.audit().entries.length, 1);
  const afterRequest = broken.verifyAudit();
  assert.equal(afterRequest.valid, false);
  assert.match(afterRequest.reason ?? '', /missing or malformed/);

  // Expiry detected inside a decision settles the pending approval first.
  let lateNow = 5000;
  const lateLedger = createAwsPushApprovals({ now: () => lateNow, ttlMs: 1000 });
  const late = lateLedger.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  lateNow = 6000;
  assert.throws(
    () => lateLedger.claim(late.approvalId, 'bob@platform', null),
    approvalError('E_AWS_APPROVAL_EXPIRED', 410),
  );
  assert.deepEqual(
    lateLedger.audit().entries.map((entry) => [entry.event, entry.state]),
    [
      ['requested', 'pending'],
      ['expired', 'expired'],
    ],
  );
  assert.equal(lateLedger.verifyAudit().valid, true);

  // An anchor without retained entries continues the chain from the anchor digest.
  const anchorDigest = 'b'.repeat(64);
  const anchoredRestore = restore({
    anchor: { seq: 9, digest: anchorDigest },
    entries: [],
    intact: true,
  });
  assert.equal(anchoredRestore.verifyAudit().valid, true);
  assert.equal(anchoredRestore.verifyAudit().checked, 0);
  const anchoredAppend = anchoredRestore.request(
    baseInput({ requestedBy: 'alice@platform', reason: null }),
  );
  assert.equal(anchoredAppend.approvalId, 'awspush-2');
  const anchoredEntry = anchoredRestore.audit().entries[0];
  assert.equal(anchoredEntry?.seq, 10);
  assert.equal(anchoredEntry?.prev, anchorDigest);
  assert.equal(anchoredRestore.verifyAudit().valid, true);

  // Trimming keeps the newest window and anchors the dropped prefix.
  let trimNow = 10_000;
  const trimLedger = createAwsPushApprovals({ now: () => trimNow, quorum: 5 });
  const approvers = ['b1@platform', 'b2@platform', 'b3@platform', 'b4@platform', 'b5@platform'];
  const recordCount = Math.ceil(MAX_AWS_PUSH_APPROVAL_AUDIT / 7);
  for (let index = 0; index < recordCount; index += 1) {
    trimNow += 1;
    const created = trimLedger.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
    for (const actor of approvers) {
      trimNow += 1;
      trimLedger.claim(created.approvalId, actor, null);
    }
    trimNow += 1;
    trimLedger.complete(created.approvalId, { applied: 1, degraded: false });
  }
  const totalAudit = recordCount * 7;
  const trimmed = trimLedger.audit();
  assert.equal(totalAudit, 518);
  assert.equal(trimmed.matched, MAX_AWS_PUSH_APPROVAL_AUDIT);
  assert.equal(trimmed.anchor?.seq, totalAudit - MAX_AWS_PUSH_APPROVAL_AUDIT);
  assert.match(trimmed.anchor?.digest ?? '', /^[0-9a-f]{64}$/);
  const trimVerification = trimLedger.verifyAudit();
  assert.equal(trimVerification.valid, true);
  assert.equal(trimVerification.checked, MAX_AWS_PUSH_APPROVAL_AUDIT);
  assert.deepEqual(trimVerification.anchor, trimmed.anchor);
  assert.equal(trimVerification.head?.seq, totalAudit);
  const restoredTrim = createAwsPushApprovals({ snapshot: trimLedger.snapshot() });
  assert.deepEqual(restoredTrim.snapshot(), trimLedger.snapshot());
  assert.deepEqual(restoredTrim.verifyAudit(), trimVerification);
  const retainedFirst = restoredTrim.audit({
    after: trimmed.anchor?.seq ?? 0,
    limit: 1,
  }).entries[0];
  assert.equal(retainedFirst?.seq, (trimmed.anchor?.seq ?? 0) + 1);
  assert.equal(retainedFirst?.prev, trimmed.anchor?.digest);
  assert.equal(
    restoredTrim.audit({ limit: MAX_AWS_PUSH_APPROVAL_AUDIT_LIMIT }).entries.length,
    200,
  );

  // Schema 3 snapshots synthesize an audit chain from record histories.
  const legacyApprovals = [
    {
      approvalId: 'awspush-1',
      connectorId: 'orders',
      connectorKind: 'dynamodb',
      state: 'completed',
      requestedBy: 'alice@platform',
      requestedAt: 1000,
      expiresAt: 86_401_000,
      quorum: 2,
      reason: 'bulk',
      decisionReason: 'ship',
      items: [{ key: 'k' }],
      approvals: [
        { actor: 'bob@platform', at: 1100, reason: 'first' },
        { actor: 'carol@platform', at: 1200, reason: 'ship' },
      ],
      decidedBy: 'carol@platform',
      decidedAt: 1200,
      result: { applied: 1, degraded: false },
      error: null,
      history: [
        { event: 'requested', at: 1000, actor: 'alice@platform', reason: 'bulk' },
        { event: 'approved', at: 1100, actor: 'bob@platform', reason: 'first' },
        { event: 'approved', at: 1200, actor: 'carol@platform', reason: 'ship' },
        { event: 'completed', at: 1300, actor: 'carol@platform', reason: null },
      ],
    },
    {
      approvalId: 'awspush-2',
      connectorId: 'events',
      connectorKind: 'sqs',
      state: 'rejected',
      requestedBy: 'dave@platform',
      requestedAt: 1050,
      expiresAt: 86_401_050,
      quorum: 1,
      reason: null,
      decisionReason: 'no',
      items: [{ key: 'k2' }],
      approvals: [],
      decidedBy: 'erin@platform',
      decidedAt: 1150,
      result: null,
      error: null,
      history: [
        { event: 'requested', at: 1050, actor: 'dave@platform', reason: null },
        { event: 'rejected', at: 1150, actor: 'erin@platform', reason: 'no' },
      ],
    },
    {
      approvalId: 'awspush-3',
      connectorId: 'orders',
      connectorKind: 'dynamodb',
      state: 'expired',
      requestedBy: 'dave@platform',
      requestedAt: 1060,
      expiresAt: 1150,
      quorum: 1,
      reason: null,
      decisionReason: null,
      items: [{ key: 'k3' }],
      approvals: [],
      decidedBy: null,
      decidedAt: 1150,
      result: null,
      error: null,
      history: [
        { event: 'requested', at: 1060, actor: 'dave@platform', reason: null },
        { event: 'expired', at: 1150, actor: null, reason: null },
      ],
    },
    {
      approvalId: 'awspush-4',
      connectorId: 'orders',
      connectorKind: 'dynamodb',
      state: 'failed',
      requestedBy: 'alice@platform',
      requestedAt: 1070,
      expiresAt: 86_401_070,
      quorum: 1,
      reason: null,
      decisionReason: null,
      items: [{ key: 'k4' }],
      approvals: [{ actor: 'bob@platform', at: 1105, reason: null }],
      decidedBy: 'bob@platform',
      decidedAt: 1105,
      result: null,
      error: { code: 'E_AWS_CONNECTOR_FAILED', detail: 'boom' },
      history: [
        { event: 'requested', at: 1070, actor: 'alice@platform', reason: null },
        { event: 'approved', at: 1105, actor: 'bob@platform', reason: null },
        { event: 'failed', at: 1140, actor: 'bob@platform', reason: 'E_AWS_CONNECTOR_FAILED' },
      ],
    },
  ];
  const legacy = parseAwsPushApprovalSnapshot({
    schema: 3,
    nextSeq: 5,
    approvals: legacyApprovals,
  });
  assert.equal(legacy.schema, 6);
  assert.equal(legacy.audit.intact, true);
  assert.equal(legacy.audit.anchor, null);
  assert.deepEqual(
    legacy.audit.entries.map((entry) => [
      entry.seq,
      entry.approvalId,
      entry.event,
      entry.state,
    ]),
    [
      [1, 'awspush-1', 'requested', 'pending'],
      [2, 'awspush-2', 'requested', 'pending'],
      [3, 'awspush-3', 'requested', 'pending'],
      [4, 'awspush-4', 'requested', 'pending'],
      [5, 'awspush-1', 'approved', 'pending'],
      [6, 'awspush-4', 'approved', 'approved'],
      [7, 'awspush-4', 'failed', 'failed'],
      [8, 'awspush-2', 'rejected', 'rejected'],
      [9, 'awspush-3', 'expired', 'expired'],
      [10, 'awspush-1', 'approved', 'approved'],
      [11, 'awspush-1', 'completed', 'completed'],
    ],
  );
  assert.equal(legacy.audit.entries[0]?.prev, AWS_PUSH_APPROVAL_AUDIT_GENESIS);
  assert.equal(verifyAwsPushApprovalAudit(legacy.audit.entries).valid, true);
  const migrated = createAwsPushApprovals({
    snapshot: { schema: 3, nextSeq: 5, approvals: legacyApprovals },
    now: () => 5000,
  });
  assert.equal(migrated.verifyAudit().valid, true);
  assert.equal(migrated.verifyAudit().checked, 11);
  const appended = migrated.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  assert.equal(appended.approvalId, 'awspush-5');
  const afterLegacy = migrated.audit({ after: 11 });
  assert.deepEqual(afterLegacy.entries.map((entry) => entry.seq), [12]);
  assert.equal(afterLegacy.entries[0]?.prev, legacy.audit.entries[10]?.digest);
  assert.equal(migrated.verifyAudit().valid, true);

  // Schema 1 snapshots synthesize their history and audit chain together.
  const legacyOne = parseAwsPushApprovalSnapshot({
    schema: 1,
    nextSeq: 2,
    approvals: [
      {
        approvalId: 'awspush-1',
        connectorId: 'orders',
        connectorKind: 'dynamodb',
        state: 'failed',
        requestedBy: 'alice@platform',
        requestedAt: 1000,
        reason: null,
        decisionReason: 'ok',
        items: [{ key: 'k' }],
        decidedBy: 'bob@platform',
        decidedAt: 1100,
        result: null,
        error: { code: 'E_AWS_CONNECTOR_FAILED', detail: 'boom' },
      },
    ],
  });
  assert.deepEqual(
    legacyOne.audit.entries.map((entry) => [entry.event, entry.state]),
    [
      ['requested', 'pending'],
      ['approved', 'approved'],
      ['failed', 'failed'],
    ],
  );
  assert.equal(verifyAwsPushApprovalAudit(legacyOne.audit.entries).valid, true);

  // Unparseable snapshots start with an empty, valid chain.
  assert.deepEqual(parseAwsPushApprovalSnapshot(null).audit, {
    anchor: null,
    entries: [],
    intact: true,
  });
  assert.deepEqual(parseAwsPushApprovalSnapshot({ schema: 9 }).audit, {
    anchor: null,
    entries: [],
    intact: true,
  });
});

test('aws gateway exposes chained push approval audit routes', async () => {
  let now = 1000;
  const approvals = createAwsPushApprovals({ now: () => now });
  const h = harness({ approvals });
  const record = approvals.request(baseInput({ requestedBy: 'alice@platform', reason: 'sync' }));
  now = 1100;
  approvals.claim(record.approvalId, 'bob@platform', 'ok');
  now = 1200;
  approvals.complete(record.approvalId, { applied: 1, degraded: false });

  const json = await h.call('GET', '/aws/push-approvals/audit');
  assert.equal(json.status, 200);
  const audit = (json.results as { audit: Record<string, unknown> }).audit;
  assert.equal(audit['matched'], 3);
  assert.equal((audit['entries'] as unknown[]).length, 3);
  assert.equal((audit['head'] as { seq: number }).seq, 3);
  assert.equal(audit['anchor'], null);
  assert.equal(audit['intact'], true);

  const filtered = await h.call(
    'GET',
    '/aws/push-approvals/audit?approvalId=awspush-1&event=approved&after=1&limit=1&format=json',
  );
  assert.equal(filtered.status, 200);
  const filteredAudit = (filtered.results as { audit: Record<string, unknown> }).audit;
  assert.equal(filteredAudit['matched'], 1);
  assert.deepEqual(
    (filteredAudit['entries'] as Array<{ seq: number }>).map((entry) => entry.seq),
    [2],
  );
  assert.equal(filteredAudit['nextAfter'], null);

  const jsonl = await h.call('GET', '/aws/push-approvals/audit?format=jsonl');
  assert.equal(jsonl.status, 200);
  assert.equal(jsonl.results, null);
  assert.equal(jsonl.raw?.status, 200);
  assert.equal(jsonl.raw?.contentType, 'application/x-ndjson; charset=utf-8');
  assert.equal(
    jsonl.raw?.headers?.['content-disposition'],
    'attachment; filename="aws-push-approval-audit.jsonl"',
  );
  assert.equal(jsonl.raw?.headers?.['x-nova-applied'], '17');
  const lines = (jsonl.raw?.body ?? '').trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.equal((JSON.parse(lines[0]!) as { event: string }).event, 'requested');

  const csv = await h.call('GET', '/aws/push-approvals/audit?format=csv&limit=2');
  assert.equal(csv.status, 200);
  assert.equal(csv.raw?.contentType, 'text/csv; charset=utf-8');
  assert.equal(
    csv.raw?.headers?.['content-disposition'],
    'attachment; filename="aws-push-approval-audit.csv"',
  );
  const csvLines = (csv.raw?.body ?? '').trimEnd().split('\n');
  assert.equal(csvLines.length, 3);
  assert.match(csvLines[0]!, /^seq,at,approvalId,/);

  const verify = await h.call('GET', '/aws/push-approvals/audit/verify');
  assert.equal(verify.status, 200);
  const verification = (verify.results as { verification: Record<string, unknown> })
    .verification;
  assert.equal(verification['valid'], true);
  assert.equal(verification['checked'], 3);

  for (const query of [
    'extra=1',
    'approvalId=bad',
    'event=withdrawn',
    'after=-1',
    'after=01',
    'limit=0',
    'limit=201',
    'limit=1.5',
    'format=pdf',
  ]) {
    await rejectsCode(
      () => h.call('GET', `/aws/push-approvals/audit?${query}`),
      'E_AWS_BAD_APPROVAL',
      422,
    );
  }
  await rejectsCode(
    () => h.call('GET', '/aws/push-approvals/audit/verify?x=1'),
    'E_AWS_BAD_APPROVAL',
    422,
  );

  // Approving a push whose connector is no longer registered settles it as failed.
  const orphanLedger = createAwsPushApprovals({ now: () => 1000 });
  const orphanGateway = harness({ approvals: orphanLedger });
  const orphanRegister = await orphanGateway.call('POST', '/admin/connectors', {
    body: {
      id: 'orders',
      kind: 's3',
      location: 's3://orders-bucket',
      approval: 'required',
    },
  });
  assert.equal(orphanRegister.status, 200);
  const orphanPush = await orphanGateway.call('POST', '/connectors/orders/push', {
    body: { items: [{ key: 'kv/orphan', body: 'orphan-payload' }] },
  });
  assert.equal(orphanPush.status, 202);
  const orphanId = (orphanPush.results as { approval: { approvalId: string } }).approval
    .approvalId;
  const emptyGateway = harness({ approvals: orphanLedger });
  await rejectsCode(
    () => emptyGateway.gateway.approvePush(orphanId, 'bob@platform', null),
    'E_AWS_CONNECTOR_NOT_FOUND',
    404,
  );
  const orphanView = orphanLedger.get(orphanId);
  assert.equal(orphanView?.state, 'failed');
  assert.equal(orphanView?.error?.code, 'E_AWS_CONNECTOR_NOT_FOUND');
  assert.equal(orphanView?.error?.detail, 'AWS connector orders is not registered');
  assert.deepEqual(
    orphanLedger.audit().entries.map((entry) => [entry.event, entry.state]),
    [
      ['requested', 'pending'],
      ['approved', 'approved'],
      ['failed', 'failed'],
    ],
  );
});

test('push approval requests apply per-request quorum, approvers and TTL overrides', () => {
  let clock = 1_000;
  const ledger = createAwsPushApprovals({
    now: () => clock,
    ttlMs: 60_000,
    quorum: 1,
    approvers: ['node-ops', 'node-sre'],
  });
  const scoped = ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: 'rotate',
    items: [{ key: 'a' }],
    quorum: 2,
    approvers: ['ops@platform', 'sre@platform'],
    ttlMs: 5_000,
  });
  assert.equal(scoped.quorum, 2);
  assert.equal(scoped.expiresAt, 6_000);
  assert.deepEqual(scoped.approvers, ['ops@platform', 'sre@platform']);
  const view = ledger.get(scoped.approvalId);
  assert.equal(view?.quorum, 2);
  assert.equal(view?.expiresAt, 6_000);
  assert.throws(
    () => ledger.claim(scoped.approvalId, 'node-ops', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  const firstGrant = ledger.claim(scoped.approvalId, 'ops@platform', 'reviewed');
  assert.equal(firstGrant.state, 'pending');
  assert.throws(
    () => ledger.claim(scoped.approvalId, 'ops@platform', null),
    approvalError('E_AWS_APPROVAL_CONFLICT', 409),
  );
  const approved = ledger.claim(scoped.approvalId, 'sre@platform', 'second');
  assert.equal(approved.state, 'approved');
  assert.equal(approved.decidedBy, 'sre@platform');
  const completed = ledger.complete(scoped.approvalId, { applied: 1, degraded: false });
  assert.equal(completed.state, 'completed');

  const rejectedScoped = ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: null,
    items: [{ key: 'b' }],
    approvers: ['only@platform'],
  });
  assert.equal(rejectedScoped.quorum, 1);
  assert.equal(rejectedScoped.expiresAt, 61_000);
  assert.throws(
    () => ledger.reject(rejectedScoped.approvalId, 'node-ops', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  const rejected = ledger.reject(rejectedScoped.approvalId, 'only@platform', 'no');
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.decidedBy, 'only@platform');

  const quorumOnly = ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: null,
    items: [{ key: 'c' }],
    quorum: 2,
  });
  assert.equal(quorumOnly.quorum, 2);
  assert.equal(quorumOnly.approvers, null);
  assert.equal(ledger.claim(quorumOnly.approvalId, 'node-ops', null).state, 'pending');
  assert.equal(ledger.claim(quorumOnly.approvalId, 'node-sre', null).state, 'approved');

  clock = 100_000;
  const shortLived = ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: null,
    items: [{ key: 'd' }],
    ttlMs: 1_000,
  });
  assert.equal(shortLived.expiresAt, 101_000);
  clock = 101_000;
  assert.equal(ledger.get(shortLived.approvalId)?.state, 'expired');

  const openLedger = createAwsPushApprovals({ now: () => 500 });
  const restricted = openLedger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: null,
    items: [{ key: 'e' }],
    approvers: ['a@platform'],
  });
  assert.equal(restricted.quorum, 1);
  assert.throws(
    () => openLedger.claim(restricted.approvalId, 'b@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.equal(openLedger.claim(restricted.approvalId, 'a@platform', null).state, 'approved');

  const invalid = [
    { quorum: 0 },
    { quorum: MAX_AWS_PUSH_APPROVAL_QUORUM + 1 },
    { quorum: 1.5 },
    { quorum: '2' as unknown as number },
    { approvers: [] },
    { approvers: 'ops' as unknown as string[] },
    { approvers: [7 as unknown as string] },
    { approvers: [' '] },
    { approvers: ['a'.repeat(257)] },
    { approvers: ['a', 'a'] },
    { approvers: Array.from({ length: MAX_AWS_PUSH_APPROVERS + 1 }, (_, index) => `p${index}`) },
    { ttlMs: MIN_AWS_PUSH_APPROVAL_TTL_MS - 1 },
    { ttlMs: MAX_AWS_PUSH_APPROVAL_TTL_MS + 1 },
    { ttlMs: 1.5 },
    { ttlMs: '1000' as unknown as number },
    { quorum: 3, approvers: ['a', 'b'] },
  ];
  for (const override of invalid) {
    assert.throws(
      () =>
        ledger.request({
          connectorId: 'orders-bucket',
          connectorKind: 's3',
          requestedBy: 'bob@platform',
          reason: null,
          items: [{ key: 'f' }],
          ...override,
        }),
      approvalError('E_AWS_BAD_APPROVAL', 422),
      `must reject ${JSON.stringify(override)}`,
    );
  }
  const narrow = createAwsPushApprovals({ now: () => 700, approvers: ['one', 'two'] });
  assert.throws(
    () =>
      narrow.request({
        connectorId: 'orders-bucket',
        connectorKind: 's3',
        requestedBy: 'bob@platform',
        reason: null,
        items: [{ key: 'g' }],
        quorum: 3,
      }),
    approvalError('E_AWS_BAD_APPROVAL', 422),
  );
});

test('per-connector approvers persist in schema 5 snapshots and validate strictly', () => {
  let clock = 1_000;
  const ledger = createAwsPushApprovals({ now: () => clock });
  const record = ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: 'rotate',
    items: [{ key: 'a' }],
    quorum: 2,
    approvers: ['ops@platform', 'sre@platform'],
  });
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.schema, 6);
  assert.deepEqual(snapshot.approvals[0]?.approvers, ['ops@platform', 'sre@platform']);

  const cloned = JSON.parse(JSON.stringify(snapshot)) as {
    schema: number;
    approvals: Array<Record<string, unknown>>;
  };
  const restored = createAwsPushApprovals({ snapshot: cloned, now: () => clock });
  assert.deepEqual(restored.snapshot().approvals[0]?.approvers, ['ops@platform', 'sre@platform']);
  assert.throws(
    () => restored.claim(record.approvalId, 'root@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.equal(restored.claim(record.approvalId, 'ops@platform', null).state, 'pending');
  assert.equal(restored.claim(record.approvalId, 'sre@platform', null).state, 'approved');
  assert.deepEqual(restored.snapshot().approvals[0]?.approvers, ['ops@platform', 'sre@platform']);

  const legacySnapshot = JSON.parse(JSON.stringify(snapshot)) as {
    schema: number;
    approvals: Array<Record<string, unknown>>;
  };
  legacySnapshot.schema = 4;
  delete legacySnapshot.approvals[0]!['approvers'];
  const legacy = createAwsPushApprovals({
    snapshot: legacySnapshot,
    now: () => clock,
    approvers: ['node-ops', 'node-sre'],
  });
  assert.equal(legacy.snapshot().approvals[0]?.approvers, null);
  assert.throws(
    () => legacy.claim(record.approvalId, 'root@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.equal(legacy.claim(record.approvalId, 'node-ops', null).state, 'pending');
  assert.equal(legacy.claim(record.approvalId, 'node-sre', null).state, 'approved');

  const base = JSON.parse(JSON.stringify(snapshot)) as {
    schema: number;
    approvals: Array<Record<string, unknown>>;
  };
  const valid = base.approvals[0]!;
  const invalidApprovers: Array<[string, unknown]> = [
    ['missing', undefined],
    ['string', 'ops'],
    ['empty', []],
    ['too many', Array.from({ length: MAX_AWS_PUSH_APPROVERS + 1 }, (_, index) => `p${index}`)],
    ['non-string', [7]],
    ['blank', [' ']],
    ['too long', ['a'.repeat(257)]],
    ['duplicate', ['a', 'a']],
  ];
  for (const [label, value] of invalidApprovers) {
    const candidate = {
      ...base,
      approvals: [{ ...valid, approvers: value }],
    };
    if (value === undefined) delete candidate.approvals[0]!['approvers'];
    assert.equal(parseAwsPushApprovalSnapshot(candidate).approvals.length, 0, label);
  }
  const tooWide = { ...base, approvals: [{ ...valid, quorum: 3 }] };
  assert.equal(parseAwsPushApprovalSnapshot(tooWide).approvals.length, 0);
  const outsiderGrant = {
    ...base,
    approvals: [
      {
        ...valid,
        quorum: 1,
        approvers: ['ops@platform'],
        state: 'approved',
        decidedBy: 'outsider@platform',
        decidedAt: 1_500,
        approvals: [{ actor: 'outsider@platform', at: 1_500, reason: null }],
        history: [
          { event: 'requested', at: 1_000, actor: 'bob@platform', reason: 'rotate' },
          { event: 'approved', at: 1_500, actor: 'outsider@platform', reason: null },
        ],
      },
    ],
  };
  assert.equal(parseAwsPushApprovalSnapshot(outsiderGrant).approvals.length, 0);
  const acceptedGrant = {
    ...base,
    approvals: [
      {
        ...outsiderGrant.approvals[0]!,
        decidedBy: 'ops@platform',
        approvals: [{ actor: 'ops@platform', at: 1_500, reason: null }],
        history: [
          { event: 'requested', at: 1_000, actor: 'bob@platform', reason: 'rotate' },
          { event: 'approved', at: 1_500, actor: 'ops@platform', reason: null },
        ],
      },
    ],
  };
  const parsedGrant = parseAwsPushApprovalSnapshot(acceptedGrant);
  assert.equal(parsedGrant.approvals.length, 1);
  assert.deepEqual(parsedGrant.approvals[0]?.approvers, ['ops@platform']);
});

test('push approval requests validate the batch deeply before recording an approval', async () => {
  const ledger = createAwsPushApprovals({ now: () => 1000 });
  const h = harness({ approvals: ledger, endpoint: 'http://127.0.0.1:1' });
  await h.call('POST', '/admin/connectors', {
    body: { id: 'bucket', kind: 's3', location: 's3://approval-bucket', approval: 'required' },
  });
  await h.call('POST', '/admin/connectors', {
    body: { id: 'log-group', kind: 'cloudwatch-logs', location: 'cloudwatch-logs://novadb', approval: 'required' },
  });
  const invalidBodies: ReadonlyArray<{ readonly id: string; readonly body: unknown }> = [
    { id: 'bucket', body: { items: [{ key: 'k' }] } },
    { id: 'bucket', body: { items: [{ key: 'k', body: 'v' }, { key: 'k2' }] } },
    { id: 'bucket', body: { items: [{ key: 7, body: 'v' }] } },
    { id: 'log-group', body: { items: [{ message: 'm' }] } },
  ];
  for (const { id, body } of invalidBodies) {
    await rejectsCode(() => h.call('POST', `/connectors/${id}/push`, { body }), 'E_AWS_BAD_QUERY', 422);
  }
  assert.deepEqual(ledger.list(), []);
  assert.deepEqual(ledger.audit().entries, []);
  const accepted = await h.call('POST', '/connectors/bucket/push', {
    body: { items: [{ key: 'k', body: 'v' }] },
  });
  assert.equal(accepted.status, 202);
  const approval = (accepted.results as { readonly approval: { readonly approvalId: string } }).approval;
  assert.equal(approval.approvalId, 'awspush-1');

  const legacy = ledger.request({
    connectorId: 'bucket',
    connectorKind: 's3',
    requestedBy: 'alice@platform',
    reason: null,
    items: [{ key: 'legacy-only' }],
  });
  await rejectsCode(
    () => h.gateway.approvePush(legacy.approvalId, 'bob@platform', null),
    'E_AWS_BAD_QUERY',
    422,
  );
  assert.equal(ledger.get(legacy.approvalId)?.state, 'failed');
  assert.equal(ledger.get(legacy.approvalId)?.error?.code, 'E_AWS_BAD_QUERY');
});

test('read-only snapshot observation keeps claims unsettled, expires due approvals and verifies audit', () => {
  let now = 1000;
  const ledger = createAwsPushApprovals({ now: () => now, ttlMs: 5000 });
  const first = ledger.request(baseInput({ requestedBy: 'alice@platform', reason: 'one' }));
  now = 1100;
  const second = ledger.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  now = 1200;
  ledger.claim(first.approvalId, 'bob@platform', 'ok');
  const snapshot = JSON.parse(JSON.stringify(ledger.snapshot())) as unknown;

  // A ledger restore settles the claimed-but-unfinished approval as interrupted.
  const restored = createAwsPushApprovals({ now: () => 1300, snapshot });
  assert.equal(restored.get(first.approvalId)?.state, 'failed');
  const settled = parseAwsPushApprovalSnapshot(snapshot, { settleInterrupted: true });
  assert.equal(
    settled.approvals.find((record) => record.approvalId === first.approvalId)?.state,
    'failed',
  );

  // The read-only observation keeps the stored approved state and lists newest first.
  const observed = observeAwsPushApprovalSnapshot(snapshot, { now: () => 1300 });
  assert.deepEqual(
    observed.approvals.map((view) => [view.approvalId, view.state]),
    [
      [second.approvalId, 'pending'],
      [first.approvalId, 'approved'],
    ],
  );
  assert.equal(observed.audit.valid, true);
  assert.equal(observed.audit.checked, 3);

  // Once the pending lifetime elapsed it reads as expired; the claim stays approved.
  const late = observeAwsPushApprovalSnapshot(snapshot, { now: () => 6100 });
  assert.deepEqual(
    late.approvals.map((view) => [view.approvalId, view.state]),
    [
      [second.approvalId, 'expired'],
      [first.approvalId, 'approved'],
    ],
  );
  assert.equal(late.approvals[0]?.decidedAt, 6100);
  assert.equal(late.approvals[0]?.history.at(-1)?.event, 'expired');
  assert.equal(
    (snapshot as { approvals: Array<{ state: string }> }).approvals[1]?.state,
    'pending',
  );

  // Equal request timestamps order by approval sequence, newest first.
  const tiedNow = 5000;
  const tied = createAwsPushApprovals({ now: () => tiedNow, ttlMs: 5000 });
  tied.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  tied.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  const tiedObserved = observeAwsPushApprovalSnapshot(
    JSON.parse(JSON.stringify(tied.snapshot())) as unknown,
    { now: () => 5000 },
  );
  assert.deepEqual(
    tiedObserved.approvals.map((view) => view.approvalId),
    ['awspush-2', 'awspush-1'],
  );

  // A malformed stored audit log projects as invalid with the documented reason.
  const broken = observeAwsPushApprovalSnapshot(
    {
      schema: 4,
      nextSeq: 3,
      approvals: (JSON.parse(JSON.stringify(ledger.snapshot())) as { approvals: unknown[] }).approvals,
      audit: { anchor: null, entries: 'nope' },
    },
    { now: () => 1300 },
  );
  assert.equal(broken.audit.valid, false);
  assert.equal(broken.audit.reason, 'audit log was missing or malformed in the stored snapshot');
  assert.deepEqual(
    broken.approvals.map((view) => view.state),
    ['pending', 'approved'],
  );

  // A ledger list() that settles a due pending approval publishes the settlement.
  let listNow = 5000;
  const published: AwsPushApprovalSnapshot[] = [];
  const expiring = createAwsPushApprovals({
    now: () => listNow,
    ttlMs: 1000,
    onChange: (snapshot) => {
      published.push(snapshot);
    },
  });
  expiring.request(baseInput({ requestedBy: 'alice@platform', reason: null }));
  listNow = 6500;
  assert.equal(expiring.list()[0]?.state, 'expired');
  assert.equal(published.length, 2);

  // Default options use the wall clock and tolerate a non-snapshot value.
  const empty = observeAwsPushApprovalSnapshot(null);
  assert.deepEqual(empty.approvals, []);
  assert.equal(empty.audit.valid, true);
  assert.equal(empty.audit.checked, 0);
});

test('push approval groups gate decisions and persist in schema 6 snapshots', () => {
  assert.equal(AWS_PUSH_APPROVAL_GROUP_PATTERN.test('release-approvers'), true);
  assert.equal(AWS_PUSH_APPROVAL_GROUP_PATTERN.test('Release'), false);
  let clock = 1_000;
  const ledger = createAwsPushApprovals({
    now: () => clock,
    ttlMs: 60_000,
    quorum: 2,
    approvers: ['node-ops@platform'],
    groups: [
      { name: 'release-approvers', members: ['alice@platform', 'bob@platform'] },
      { name: 'security-reviewers', members: ['carol@platform'] },
    ],
  });
  const pending = ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: 'rotate',
    items: [{ key: 'a' }],
    groups: ['release-approvers', 'security-reviewers'],
  });
  assert.equal(pending.approvers, null);
  assert.deepEqual(pending.groups, ['release-approvers', 'security-reviewers']);
  assert.deepEqual(ledger.get(pending.approvalId)?.groups, [
    'release-approvers',
    'security-reviewers',
  ]);
  // The effective allowlist is the union of explicit approvers and group members.
  assert.throws(
    () => ledger.claim(pending.approvalId, 'dave@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  // The requester still cannot approve their own request even as a group member.
  assert.throws(
    () => ledger.claim(pending.approvalId, 'bob@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.equal(ledger.claim(pending.approvalId, 'node-ops@platform', null).state, 'pending');
  const approved = ledger.claim(pending.approvalId, 'alice@platform', 'looks good');
  assert.equal(approved.state, 'approved');
  assert.equal(approved.decidedBy, 'alice@platform');
  assert.equal(
    ledger.complete(pending.approvalId, { applied: 1, degraded: false }).state,
    'completed',
  );

  // Rejection is gated by the same pool; per-request allowlists replace only the
  // explicit principals while named groups still expand.
  const guarded = ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'bob@platform',
    reason: null,
    items: [{ key: 'b' }],
    quorum: 1,
    approvers: ['ops@platform'],
    groups: ['security-reviewers'],
  });
  assert.throws(
    () => ledger.reject(guarded.approvalId, 'node-ops@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.equal(ledger.reject(guarded.approvalId, 'carol@platform', 'no').state, 'rejected');

  // Schema 6 snapshots persist named groups and restore them through the group registry.
  const roundTrip = createAwsPushApprovals({
    now: () => clock,
    ttlMs: 60_000,
    quorum: 2,
    approvers: ['node-ops@platform'],
    groups: [{ name: 'release-approvers', members: ['alice@platform', 'bob@platform'] }],
  });
  const record = roundTrip.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'dave@platform',
    reason: null,
    items: [{ key: 'c' }],
    groups: ['release-approvers'],
  });
  const snapshot = roundTrip.snapshot();
  assert.equal(snapshot.schema, 6);
  assert.deepEqual(snapshot.approvals[0]?.groups, ['release-approvers']);
  const restored = createAwsPushApprovals({
    snapshot: JSON.parse(JSON.stringify(snapshot)) as unknown,
    now: () => clock,
    groups: [{ name: 'release-approvers', members: ['alice@platform', 'bob@platform'] }],
  });
  assert.deepEqual(restored.snapshot().approvals[0]?.groups, ['release-approvers']);
  assert.throws(
    () => restored.claim(record.approvalId, 'dave@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.equal(restored.claim(record.approvalId, 'alice@platform', null).state, 'pending');
  assert.equal(restored.claim(record.approvalId, 'bob@platform', null).state, 'approved');

  // Explicit principals that are also group members expand once, and a stored
  // group removed from the registry contributes no members after restore.
  const overlap = ledger.request({
    connectorId: 'orders-bucket',
    connectorKind: 's3',
    requestedBy: 'dave@platform',
    reason: null,
    items: [{ key: 'e' }],
    quorum: 1,
    approvers: ['alice@platform'],
    groups: ['release-approvers'],
  });
  assert.equal(ledger.claim(overlap.approvalId, 'alice@platform', null).state, 'approved');
  const shrunk = createAwsPushApprovals({
    snapshot: JSON.parse(JSON.stringify(snapshot)) as unknown,
    now: () => clock,
    approvers: ['alice@platform'],
  });
  assert.throws(
    () => shrunk.claim(record.approvalId, 'bob@platform', null),
    approvalError('E_AWS_APPROVAL_FORBIDDEN', 403),
  );
  assert.equal(shrunk.claim(record.approvalId, 'alice@platform', null).state, 'pending');

  // Schema 5 snapshots load without groups and fall back to explicit approvers.
  const legacy = JSON.parse(JSON.stringify(snapshot)) as {
    schema: number;
    approvals: Array<Record<string, unknown>>;
  };
  legacy.schema = 5;
  delete legacy.approvals[0]!['groups'];
  assert.equal(parseAwsPushApprovalSnapshot(legacy).approvals[0]?.groups, null);

  // Request validation rejects unknown, malformed, duplicate and oversized groups.
  const base = {
    connectorId: 'orders-bucket',
    connectorKind: 's3' as const,
    requestedBy: 'bob@platform',
    reason: null,
    items: [{ key: 'd' }],
  };
  assert.throws(
    () => ledger.request({ ...base, groups: ['missing-group'] }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_AWS_BAD_APPROVAL' &&
      error.status === 422 &&
      (error.context as Record<string, unknown> | undefined)?.['group'] === 'missing-group',
  );
  const invalidRequestGroups: unknown[] = [
    'release-approvers',
    [],
    [7],
    ['Release'],
    ['a'.repeat(33)],
    ['security-reviewers', 'security-reviewers'],
    Array.from({ length: MAX_AWS_PUSH_APPROVAL_GROUPS + 1 }, () => 'security-reviewers'),
  ];
  for (const groups of invalidRequestGroups) {
    assert.throws(
      () => ledger.request({ ...base, groups } as never),
      approvalError('E_AWS_BAD_APPROVAL', 422),
      `must reject request groups ${JSON.stringify(groups)}`,
    );
  }
  // A quorum larger than the combined allowlist is rejected before recording.
  assert.throws(
    () =>
      ledger.request({
        ...base,
        quorum: 3,
        approvers: ['ops@platform'],
        groups: ['security-reviewers'],
      }),
    approvalError('E_AWS_BAD_APPROVAL', 422),
  );

  // The ledger validates the group registry itself.
  const invalidRegistries: unknown[] = [
    'not-an-array',
    [7],
    [null],
    [{ members: ['alice@platform'] }],
    [{ name: 'release-approvers', members: 'alice@platform' }],
    [{ name: 'release-approvers', members: [7] }],
    [{ name: 'Release', members: ['alice@platform'] }],
    [{ name: 'release-approvers', members: [] }],
    [{ name: 'release-approvers', members: [' '] }],
    [{ name: 'release-approvers', members: ['alice@platform', 'alice@platform'] }],
    [
      {
        name: 'release-approvers',
        members: Array.from(
          { length: MAX_AWS_PUSH_APPROVAL_GROUP_MEMBERS + 1 },
          (_, index) => `p${index}`,
        ),
      },
    ],
    [{ name: 'release-approvers', members: ['alice@platform'], extra: true }],
    [
      { name: 'release-approvers', members: ['alice@platform'] },
      { name: 'release-approvers', members: ['bob@platform'] },
    ],
    Array.from({ length: MAX_AWS_PUSH_APPROVAL_GROUPS + 1 }, (_, index) => ({
      name: `group-${index}`,
      members: ['alice@platform'],
    })),
  ];
  for (const groups of invalidRegistries) {
    assert.throws(
      () => createAwsPushApprovals({ groups } as never),
      approvalError('E_AWS_BAD_APPROVAL', 422),
      `must reject group registry ${JSON.stringify(groups)}`,
    );
  }

  // Schema 6 records carrying malformed or missing groups are skipped on restore.
  const invalidStored: Array<[string, unknown]> = [
    ['missing', undefined],
    ['string', 'release-approvers'],
    ['empty', []],
    ['bad name', ['Release']],
    ['non-string', [7]],
    ['duplicate', ['release-approvers', 'release-approvers']],
    [
      'too many',
      Array.from({ length: MAX_AWS_PUSH_APPROVAL_GROUPS + 1 }, (_, index) => `group-${index}`),
    ],
  ];
  for (const [label, value] of invalidStored) {
    const candidate = JSON.parse(JSON.stringify(snapshot)) as {
      schema: number;
      approvals: Array<Record<string, unknown>>;
    };
    if (value === undefined) delete candidate.approvals[0]!['groups'];
    else candidate.approvals[0]!['groups'] = value;
    assert.equal(parseAwsPushApprovalSnapshot(candidate).approvals.length, 0, label);
  }

  // A ledger without a group registry records group-free approvals and rejects
  // any named group, while a registry alone leaves requests group-free.
  const plain = createAwsPushApprovals({ now: () => clock });
  assert.equal(plain.request(base).groups, null);
  assert.throws(
    () => plain.request({ ...base, groups: ['release-approvers'] }),
    approvalError('E_AWS_BAD_APPROVAL', 422),
  );
  const registryOnly = createAwsPushApprovals({
    now: () => clock,
    groups: [{ name: 'release-approvers', members: ['alice@platform'] }],
  });
  assert.equal(registryOnly.request(base).groups, null);
});
