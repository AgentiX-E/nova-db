import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
  DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS,
  DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
  DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_APPROVAL_QUORUM,
  DEFAULT_SNAPSHOT_APPROVAL_TTL_MS,
  MAX_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
  MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_CACHE,
  MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS,
  MAX_SNAPSHOT_APPROVAL_CALLBACK_PREVIOUS_KEYS,
  MIN_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS,
  MAX_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS,
  MAX_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINTS,
  MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
  MAX_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
  MIN_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
  MIN_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
  MAX_SNAPSHOT_APPROVAL_QUORUM,
  MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
  MAX_SNAPSHOT_APPROVAL_TTL_MS,
  MAX_SNAPSHOT_APPROVALS,
  MIN_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
  MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
  MIN_SNAPSHOT_APPROVAL_TTL_MS,
  SNAPSHOT_APPROVALS_FILE,
  SNAPSHOT_APPROVALS_SCHEMA,
  SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH,
  SNAPSHOT_APPROVAL_CALLBACK_SECRET_MIN_LENGTH,
  SNAPSHOT_APPROVAL_CALLBACK_SIGNATURE_PATTERN,
  SNAPSHOT_APPROVAL_CALLBACK_TIMESTAMP_PATTERN,
  SNAPSHOT_APPROVAL_SEARCH_MAX_LENGTH,
  SNAPSHOT_APPROVAL_NOTIFY_DELIVERY_HEADER,
  SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN,
  SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
  SNAPSHOT_APPROVAL_NOTIFY_EVENT_HEADER,
  SNAPSHOT_APPROVAL_NOTIFY_SIGNATURE_HEADER,
  SNAPSHOT_APPROVAL_NOTIFY_SECRET_MAX_LENGTH,
  SnapshotApprovalCatalog,
  SnapshotApprovalCallbackVerifier,
  assertSnapshotApprovalDecider,
  dispatchSnapshotApprovalNotification,
  parseSnapshotApprovalDecideBody,
  parseSnapshotApprovalsOptions,
  projectSnapshotApproval,
  signSnapshotApprovalCallback,
  snapshotApprovalFailure,
  snapshotApprovalRequestDigest,
  verifySnapshotApprovalCallback,
  type ResolvedSnapshotApprovalCallbackOptions,
  type ResolvedSnapshotApprovalNotifyOptions,
  type SnapshotApprovalCallbackOptions,
  type SnapshotApprovalCallbackVerificationInput,
  type SnapshotApprovalDecideInput,
  type SnapshotApprovalNotifyEvent,
  type SnapshotApprovalRecord,
  type SnapshotApprovalsOptions,
  type SnapshotApprovalSettlement,
} from '../src/http/storage-snapshot-approvals.ts';

const BASE_MS = Date.parse('2026-12-29T00:00:00.000Z');
const BASE_ISO = new Date(BASE_MS).toISOString();

function notifyOptions(
  url: string,
  secret: string | null,
  timeoutMs: number,
  maxAttempts: number,
  maxConcurrent = 4,
): ResolvedSnapshotApprovalNotifyOptions {
  return Object.freeze({
    url,
    secret,
    timeoutMs,
    maxConcurrent,
    maxAttempts,
    endpoints: Object.freeze([
      Object.freeze({
        id: 'default',
        url,
        secret,
        timeoutMs,
        maxConcurrent,
        events: SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
      }),
    ]),
  });
}

function iso(offsetMs: number): string {
  return new Date(BASE_MS + offsetMs).toISOString();
}

function expectSyncError(fn: () => unknown, code: string, status?: number): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

function expectConfigError(fn: () => unknown, path: string): ConfigError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`);
    assert.equal(error.path, path);
    return error;
  }
  assert.fail(`expected ConfigError for ${path}`);
}

function createInput(
  overrides: Partial<Parameters<SnapshotApprovalCatalog['create']>[0]> = {},
): Parameters<SnapshotApprovalCatalog['create']>[0] {
  return {
    tenant: 'acme',
    operation: 'restore',
    snapshotId: 's1',
    targetLsn: null,
    requestedBy: 'root@platform',
    ttlMs: DEFAULT_SNAPSHOT_APPROVAL_TTL_MS,
    ...overrides,
  };
}

function restoreResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1, ...overrides };
}

function deleteResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { applied: 7, physicalRecycle: false, ...overrides };
}

function recycleResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    recycled: ['s1'],
    failed: [{ snapshotId: 's2', code: 'E_SNAPSHOT_RECYCLE_FAILED', message: 'down' }],
    ...overrides,
  };
}

function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    approvalId: 'a1',
    tenant: 'acme',
    operation: 'restore',
    snapshotId: 's1',
    targetLsn: 5,
    requestDigest: 'a'.repeat(64),
    requestedBy: 'root@platform',
    state: 'pending',
    createdAt: BASE_ISO,
    expiresAt: iso(86_400_000),
    decidedAt: null,
    decidedBy: null,
    reason: null,
    error: null,
    result: null,
    ...overrides,
  };
}

function validDoc(records: unknown[]): Record<string, unknown> {
  return { schema: 1, nextSequence: 2, approvals: records };
}

function validVote(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { principal: 'ops@acme', reason: 'checked', decidedAt: BASE_ISO, ...overrides };
}

function validRecordV2(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...validRecord(),
    requiredApprovals: 1,
    votes: [],
    ...overrides,
  };
}

function validDocV2(records: unknown[], nextSequence = 2): Record<string, unknown> {
  return { schema: 2, nextSequence, approvals: records };
}

test('parseSnapshotApprovalDecideBody validates the closed decide body', () => {
  assert.deepEqual(parseSnapshotApprovalDecideBody(undefined), { reason: null });
  assert.deepEqual(parseSnapshotApprovalDecideBody({}), { reason: null });
  assert.deepEqual(parseSnapshotApprovalDecideBody({ reason: null }), { reason: null });
  assert.deepEqual(parseSnapshotApprovalDecideBody({ reason: 'ship it' }), {
    reason: 'ship it',
  });
  expectSyncError(() => parseSnapshotApprovalDecideBody([]), 'E_VALIDATION_FAILED', 400);
  expectSyncError(() => parseSnapshotApprovalDecideBody('x'), 'E_VALIDATION_FAILED', 400);
  expectSyncError(
    () => parseSnapshotApprovalDecideBody({ reason: 'ok', extra: true }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(() => parseSnapshotApprovalDecideBody({ reason: '' }), 'E_VALIDATION_FAILED');
  expectSyncError(() => parseSnapshotApprovalDecideBody({ reason: 5 }), 'E_VALIDATION_FAILED');
  expectSyncError(
    () => parseSnapshotApprovalDecideBody({ reason: 'x'.repeat(513) }),
    'E_VALIDATION_FAILED',
  );
});

test('parseSnapshotApprovalsOptions resolves defaults and validates bounds', () => {
  const defaults = parseSnapshotApprovalsOptions(undefined);
  assert.equal(defaults.operations.size, 0);
  assert.equal(defaults.ttlMs, DEFAULT_SNAPSHOT_APPROVAL_TTL_MS);
  assert.equal(defaults.approvers, null);
  assert.equal(defaults.forbidSelfApproval, false);
  assert.equal(typeof defaults.nowMs(), 'number');

  const clock = (): number => BASE_MS;
  const resolved = parseSnapshotApprovalsOptions({
    operations: ['restore', 'delete', 'restore'],
    ttlMs: null,
    approvers: ['ops@acme', 'ops@acme', 'lead@acme'],
    forbidSelfApproval: true,
    now: clock,
  });
  assert.deepEqual([...resolved.operations].sort(), ['delete', 'restore']);
  assert.equal(resolved.ttlMs, null);
  assert.ok(resolved.approvers !== null);
  assert.equal(resolved.approvers.size, 2);
  assert.equal(resolved.forbidSelfApproval, true);
  assert.equal(resolved.nowMs(), BASE_MS);
  assert.equal(typeof parseSnapshotApprovalsOptions({}).nowMs(), 'number');
  assert.deepEqual(
    [...parseSnapshotApprovalsOptions({ operations: [], ttlMs: MIN_SNAPSHOT_APPROVAL_TTL_MS }).operations],
    [],
  );
  assert.equal(
    parseSnapshotApprovalsOptions({ ttlMs: MAX_SNAPSHOT_APPROVAL_TTL_MS }).ttlMs,
    MAX_SNAPSHOT_APPROVAL_TTL_MS,
  );

  expectConfigError(() => parseSnapshotApprovalsOptions([]), 'snapshotApprovals');
  expectConfigError(() => parseSnapshotApprovalsOptions('x'), 'snapshotApprovals');
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ unknown: true } as unknown as SnapshotApprovalsOptions),
    'snapshotApprovals',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ operations: 'restore' as unknown as string[] }),
    'snapshotApprovals.operations',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ operations: ['bogus' as 'restore'] }),
    'snapshotApprovals.operations',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ operations: [5 as unknown as 'restore'] }),
    'snapshotApprovals.operations',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ ttlMs: MIN_SNAPSHOT_APPROVAL_TTL_MS - 1 }),
    'snapshotApprovals.ttlMs',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ ttlMs: MAX_SNAPSHOT_APPROVAL_TTL_MS + 1 }),
    'snapshotApprovals.ttlMs',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ ttlMs: 1.5 }),
    'snapshotApprovals.ttlMs',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: 'ops' as unknown as string[] }),
    'snapshotApprovals.approvers',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: [] }),
    'snapshotApprovals.approvers',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: [''] }),
    'snapshotApprovals.approvers',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: [5 as unknown as string] }),
    'snapshotApprovals.approvers',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ forbidSelfApproval: 'yes' as unknown as boolean }),
    'snapshotApprovals.forbidSelfApproval',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ now: BASE_MS as unknown as () => number }),
    'snapshotApprovals.now',
  );
});

test('parseSnapshotApprovalsOptions resolves quorum and webhook options', () => {
  const defaults = parseSnapshotApprovalsOptions(undefined);
  assert.equal(defaults.requiredApprovals, DEFAULT_SNAPSHOT_APPROVAL_QUORUM);
  assert.equal(defaults.notify, null);
  const resolved = parseSnapshotApprovalsOptions({
    operations: ['restore'],
    approvers: ['ops@acme', 'lead@acme'],
    requiredApprovals: 2,
    notify: {
      url: 'http://127.0.0.1:9/hook',
      secret: 'shared-secret',
      timeoutMs: MIN_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
      maxAttempts: 1,
    },
  });
  assert.equal(resolved.requiredApprovals, 2);
  assert.deepEqual(
    resolved.notify,
    notifyOptions('http://127.0.0.1:9/hook', 'shared-secret', MIN_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS, 1),
  );
  const minimal = parseSnapshotApprovalsOptions({
    notify: { url: 'https://hooks.example.com/approvals' },
  });
  assert.deepEqual(
    minimal.notify,
    notifyOptions(
      'https://hooks.example.com/approvals',
      null,
      DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
      DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS,
    ),
  );
  assert.deepEqual(
    parseSnapshotApprovalsOptions({ notify: null }).notify,
    null,
  );
  assert.deepEqual(
    parseSnapshotApprovalsOptions({
      notify: {
        url: 'https://hooks.example.com/a',
        secret: null,
        timeoutMs: MAX_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
        maxAttempts: MAX_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS,
      },
    }).notify,
    notifyOptions(
      'https://hooks.example.com/a',
      null,
      MAX_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
      MAX_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS,
    ),
  );
  assert.equal(
    parseSnapshotApprovalsOptions({ requiredApprovals: MAX_SNAPSHOT_APPROVAL_QUORUM }).requiredApprovals,
    MAX_SNAPSHOT_APPROVAL_QUORUM,
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ requiredApprovals: 0 }),
    'snapshotApprovals.requiredApprovals',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ requiredApprovals: MAX_SNAPSHOT_APPROVAL_QUORUM + 1 }),
    'snapshotApprovals.requiredApprovals',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ requiredApprovals: 1.5 }),
    'snapshotApprovals.requiredApprovals',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ approvers: ['ops@acme'], requiredApprovals: 2 }),
    'snapshotApprovals.requiredApprovals',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ notify: 'http://127.0.0.1:9/hook' }),
    'snapshotApprovals.notify',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ notify: { url: 'http://127.0.0.1:9/hook', extra: 1 } }),
    'snapshotApprovals.notify',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ notify: {} }),
    'snapshotApprovals.notify.url',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ notify: { url: '' } }),
    'snapshotApprovals.notify.url',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ notify: { url: 'not a url' } }),
    'snapshotApprovals.notify.url',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ notify: { url: 'ftp://hooks.example.com' } }),
    'snapshotApprovals.notify.url',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ notify: { url: 'http://127.0.0.1:9/hook', secret: '' } }),
    'snapshotApprovals.notify.secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: {
          url: 'http://127.0.0.1:9/hook',
          secret: 'x'.repeat(SNAPSHOT_APPROVAL_NOTIFY_SECRET_MAX_LENGTH + 1),
        },
      }),
    'snapshotApprovals.notify.secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:9/hook', secret: 5 as unknown as string },
      }),
    'snapshotApprovals.notify.secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:9/hook', timeoutMs: MIN_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS - 1 },
      }),
    'snapshotApprovals.notify.timeoutMs',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:9/hook', timeoutMs: MAX_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS + 1 },
      }),
    'snapshotApprovals.notify.timeoutMs',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:9/hook', timeoutMs: 1.5 },
      }),
    'snapshotApprovals.notify.timeoutMs',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:9/hook', maxAttempts: 0 },
      }),
    'snapshotApprovals.notify.maxAttempts',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:9/hook', maxAttempts: MAX_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS + 1 },
      }),
    'snapshotApprovals.notify.maxAttempts',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:9/hook', maxAttempts: 1.5 },
      }),
    'snapshotApprovals.notify.maxAttempts',
  );
  const bounded = parseSnapshotApprovalsOptions({
    notify: {
      url: 'https://hooks.example.com/bounded',
      maxConcurrent: MIN_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
    },
  });
  assert.equal(DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT, 4);
  assert.equal(bounded.notify?.maxConcurrent, MIN_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT);
  assert.equal(
    bounded.notify?.endpoints[0]?.maxConcurrent,
    MIN_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
  );
  assert.deepEqual(
    parseSnapshotApprovalsOptions({
      notify: { url: 'https://hooks.example.com/top', maxConcurrent: MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT },
    }).notify,
    notifyOptions(
      'https://hooks.example.com/top',
      null,
      DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
      DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_ATTEMPTS,
      MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
    ),
  );
  for (const maxConcurrent of [
    MIN_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT - 1,
    MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT + 1,
    1.5,
    '4',
    null,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:9/hook', maxConcurrent: maxConcurrent as number },
        }),
      'snapshotApprovals.notify.maxConcurrent',
    );
  }
});

test('SnapshotApprovalCatalog collects votes to the configured quorum', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-quorum-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    let clockMs = BASE_MS;
    const catalog = new SnapshotApprovalCatalog({
      file,
      nowMs: () => clockMs,
      requiredApprovals: 2,
    });
    expectConfigError(
      () => new SnapshotApprovalCatalog({ requiredApprovals: 0 }),
      'snapshotApprovalCatalog.requiredApprovals',
    );
    expectConfigError(
      () => new SnapshotApprovalCatalog({ requiredApprovals: 1.5 }),
      'snapshotApprovalCatalog.requiredApprovals',
    );
    expectConfigError(
      () => new SnapshotApprovalCatalog({ requiredApprovals: MAX_SNAPSHOT_APPROVAL_QUORUM + 1 }),
      'snapshotApprovalCatalog.requiredApprovals',
    );

    const pending = catalog.create(createInput());
    assert.equal(pending.requiredApprovals, 2);
    assert.deepEqual(pending.votes, []);
    const early = expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: pending.approvalId,
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'approve', result: { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1 } },
        }),
      'E_VALIDATION_FAILED',
    );
    assert.match(early.message, /quorum/);

    expectSyncError(
      () => catalog.vote({ tenant: 'acme', approvalId: 'a999', actor: 'ops@acme', reason: null }),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () => catalog.vote({ tenant: 'acme', approvalId: 'a1', actor: '', reason: null }),
      'E_VALIDATION_FAILED',
    );
    expectSyncError(
      () => catalog.vote({ tenant: 'acme', approvalId: 'a1', actor: 'ops@acme', reason: '' }),
      'E_VALIDATION_FAILED',
    );
    clockMs = BASE_MS + 500;
    const voted = catalog.vote({
      tenant: 'acme',
      approvalId: 'a1',
      actor: 'ops@acme',
      reason: 'looks good',
    });
    assert.equal(voted.state, 'pending');
    assert.deepEqual(voted.votes, [
      { principal: 'ops@acme', reason: 'looks good', decidedAt: iso(500) },
    ]);
    const duplicate = expectSyncError(
      () => catalog.vote({ tenant: 'acme', approvalId: 'a1', actor: 'ops@acme', reason: null }),
      'E_SNAPSHOT_APPROVAL_STATE',
      409,
    );
    assert.deepEqual(duplicate.context, { approvalId: 'a1', state: 'pending', actor: 'ops@acme' });
    assert.match(duplicate.message, /already approved/);
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      approvals: Array<Record<string, unknown>>;
    };
    assert.equal(persisted.schema, SNAPSHOT_APPROVALS_SCHEMA);
    assert.equal((persisted.approvals[0]?.['votes'] as unknown[]).length, 1);
    assert.equal(persisted.approvals[0]?.['requiredApprovals'], 2);

    const reloaded = new SnapshotApprovalCatalog({
      file,
      nowMs: () => clockMs,
      requiredApprovals: 2,
    });
    assert.equal(reloaded.get('acme', 'a1')?.votes.length, 1);

    const duplicateDecide = expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: 'a1',
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'approve', result: { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1 } },
        }),
      'E_SNAPSHOT_APPROVAL_STATE',
      409,
    );
    assert.equal(duplicateDecide.context?.['actor'], 'ops@acme');

    clockMs = BASE_MS + 1_000;
    const completed = catalog.decide({
      tenant: 'acme',
      approvalId: 'a1',
      actor: 'lead@acme',
      reason: 'approved',
      settlement: { decision: 'approve', result: { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1 } },
    });
    assert.equal(completed.state, 'completed');
    assert.equal(completed.decidedBy, 'lead@acme');
    assert.equal(completed.reason, 'approved');
    assert.deepEqual(
      completed.votes.map((vote) => vote.principal),
      ['ops@acme', 'lead@acme'],
    );
    assert.equal(completed.votes[1]?.decidedAt, iso(1_000));
    assert.deepEqual(completed.result, restoreResult());

    const rejected = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
    assert.equal(rejected.approvalId, 'a2');
    catalog.vote({ tenant: 'acme', approvalId: 'a2', actor: 'ops@acme', reason: null });
    const rejection = catalog.decide({
      tenant: 'acme',
      approvalId: 'a2',
      actor: 'lead@acme',
      reason: 'denied',
      settlement: { decision: 'reject' },
    });
    assert.equal(rejection.state, 'rejected');
    assert.equal(rejection.votes.length, 1);

    const finalVote = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
    assert.equal(finalVote.approvalId, 'a3');
    catalog.vote({ tenant: 'acme', approvalId: 'a3', actor: 'ops@acme', reason: null });
    const directFinal = expectSyncError(
      () => catalog.vote({ tenant: 'acme', approvalId: 'a3', actor: 'lead@acme', reason: null }),
      'E_VALIDATION_FAILED',
    );
    assert.match(directFinal.message, /quorum/);
    expectSyncError(
      () =>
        catalog.vote({
          tenant: 'acme',
          approvalId: 'a1',
          actor: 'ops@acme',
          reason: null,
        }),
      'E_SNAPSHOT_APPROVAL_STATE',
      409,
    );

    const failing = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
    assert.equal(failing.approvalId, 'a4');
    catalog.vote({ tenant: 'acme', approvalId: 'a4', actor: 'ops@acme', reason: null });
    const failingOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: 'a4',
      actor: 'lead@acme',
      reason: null,
      settlement: { decision: 'approve', failure: { code: 'E_SNAPSHOT_READ_FAILED', message: 'down' } },
    });
    assert.equal(failingOutcome.state, 'failed');
    assert.equal(failingOutcome.votes.length, 2);

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog rejects partial votes hitting validation and persistence failures', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-vote-rollback-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    const catalog = new SnapshotApprovalCatalog({
      file,
      nowMs: () => BASE_MS,
      requiredApprovals: 3,
    });
    catalog.create(createInput());
    const first = catalog.vote({ tenant: 'acme', approvalId: 'a1', actor: 'ops@acme', reason: null });
    assert.equal(first.votes.length, 1);
    // A clock returning NaN fails a vote before anything changes.
    let calls = 0;
    const nanCatalog = new SnapshotApprovalCatalog({
      nowMs: () => {
        calls += 1;
        return calls === 1 ? BASE_MS : Number.NaN;
      },
      requiredApprovals: 3,
    });
    const nanRecord = nanCatalog.create(createInput());
    assert.equal(nanRecord.approvalId, 'a1');
    expectSyncError(
      () => nanCatalog.vote({ tenant: 'acme', approvalId: 'a1', actor: 'ops@acme', reason: null }),
      'E_VALIDATION_FAILED',
    );
    assert.deepEqual(nanCatalog.get('acme', 'a1')?.votes, []);
    // A removed directory makes persistence fail and restores the pending votes.
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () => catalog.vote({ tenant: 'acme', approvalId: 'a1', actor: 'lead@acme', reason: null }),
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
      500,
    );
    assert.equal(catalog.get('acme', 'a1')?.votes.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog upgrades legacy ledgers and validates quorum records', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-legacy-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    const legacy = {
      schema: 1,
      nextSequence: 6,
      approvals: [
        validRecord({ approvalId: 'a1' }),
        validRecord({
          approvalId: 'a2',
          state: 'completed',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
          reason: 'ok',
          result: restoreResult(),
        }),
        validRecord({
          approvalId: 'a3',
          operation: 'delete',
          snapshotId: 's1',
          targetLsn: null,
          state: 'failed',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
          error: { code: 'X', message: 'm' },
        }),
        validRecord({
          approvalId: 'a4',
          operation: 'recycle',
          snapshotId: null,
          targetLsn: null,
          state: 'rejected',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
        }),
        validRecord({
          approvalId: 'a5',
          operation: 'recycle',
          snapshotId: null,
          targetLsn: null,
        }),
      ],
    };
    writeFileSync(file, JSON.stringify(legacy));
    const catalog = new SnapshotApprovalCatalog({ file, nowMs: () => BASE_MS });
    const pending = catalog.get('acme', 'a1');
    assert.equal(pending?.requiredApprovals, 1);
    assert.deepEqual(pending?.votes, []);
    const completed = catalog.get('acme', 'a2');
    assert.deepEqual(completed?.votes, [
      { principal: 'ops@acme', reason: 'ok', decidedAt: BASE_ISO },
    ]);
    const failed = catalog.get('acme', 'a3');
    assert.deepEqual(failed?.votes, [{ principal: 'ops@acme', reason: null, decidedAt: BASE_ISO }]);
    assert.deepEqual(catalog.get('acme', 'a4')?.votes, []);
    const decided = catalog.decide({
      tenant: 'acme',
      approvalId: 'a1',
      actor: 'ops@acme',
      reason: null,
      settlement: { decision: 'approve', result: { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1 } },
    });
    assert.equal(decided.state, 'completed');
    const rewritten = JSON.parse(readFileSync(file, 'utf8')) as { schema: number };
    assert.equal(rewritten.schema, SNAPSHOT_APPROVALS_SCHEMA);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dispatchSnapshotApprovalNotification signs canonical payloads and retries failures', async () => {
  const received: Array<{
    headers: IncomingMessage['headers'];
    body: string;
    event: string;
  }> = [];
  let respond: (requestIndex: number, res: ServerResponse, body: string) => void = (_, res) => {
    res.writeHead(200).end('ok');
  };
  let receivedCount = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({ headers: req.headers, body, event: String(req.headers[SNAPSHOT_APPROVAL_NOTIFY_EVENT_HEADER]) });
      receivedCount += 1;
      respond(receivedCount, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const url = `http://127.0.0.1:${String(address.port)}/approvals`;
  const catalog = new SnapshotApprovalCatalog({ nowMs: () => BASE_MS });
  const record = catalog.create(createInput());
  try {
    assert.equal(
      await dispatchSnapshotApprovalNotification(null, 'requested', record),
      null,
    );

    const secret = 'shared-secret';
    const notify = notifyOptions(url, secret, 1_000, 2);
    const event: SnapshotApprovalNotifyEvent = 'requested';
    const delivered = await dispatchSnapshotApprovalNotification(notify, event, record);
    assert.deepEqual(delivered, {
      event,
      delivered: true,
      attempts: 1,
      status: 200,
      error: null,
    });
    assert.equal(received.length, 1);
    const first = received[0]!;
    assert.equal(first.event, event);
    const expectedSignature = createHmac('sha256', secret).update(first.body, 'utf8').digest('hex');
    assert.equal(
      first.headers[SNAPSHOT_APPROVAL_NOTIFY_SIGNATURE_HEADER],
      `sha256=${expectedSignature}`,
    );
    const expectedDelivery = sha256Hex(`${event}\n${first.body}`);
    assert.equal(
      first.headers[SNAPSHOT_APPROVAL_NOTIFY_DELIVERY_HEADER],
      expectedDelivery,
    );
    const payload = JSON.parse(first.body) as Record<string, unknown>;
    assert.equal(payload['schema'], 1);
    assert.equal(payload['event'], event);
    assert.deepEqual(asRecord(payload['approval'])['approvalId'], 'a1');

    receivedCount = 0;
    received.length = 0;
    respond = (index, res) => {
      if (index < 4) {
        res.writeHead(503).end('unavailable');
        return;
      }
      res.writeHead(201).end('created');
    };
    const retried = await dispatchSnapshotApprovalNotification(
      notifyOptions(url, null, 1_000, 4),
      'voted',
      record,
    );
    assert.deepEqual(retried, {
      event: 'voted',
      delivered: true,
      attempts: 4,
      status: 201,
      error: null,
    });
    assert.equal(received.length, 4);
    const deliveryIds = new Set(
      received.map((entry) => entry.headers[SNAPSHOT_APPROVAL_NOTIFY_DELIVERY_HEADER]),
    );
    assert.equal(deliveryIds.size, 1);
    for (const entry of received) {
      assert.equal(entry.headers[SNAPSHOT_APPROVAL_NOTIFY_SIGNATURE_HEADER], undefined);
    }

    receivedCount = 0;
    received.length = 0;
    respond = (_index, res) => {
      res.writeHead(502).end('bad gateway');
    };
    const failed = await dispatchSnapshotApprovalNotification(
      notifyOptions(url, secret, 1_000, 2),
      'failed',
      record,
    );
    assert.deepEqual(failed, {
      event: 'failed',
      delivered: false,
      attempts: 2,
      status: 502,
      error: 'HTTP 502',
    });

    receivedCount = 0;
    respond = (_index, res) => {
      setTimeout(() => {
        res.writeHead(200).end('late');
      }, 250);
    };
    const timedOut = await dispatchSnapshotApprovalNotification(
      notifyOptions(url, null, MIN_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS, 1),
      'completed',
      record,
    );
    assert.equal(timedOut?.delivered, false);
    assert.equal(timedOut?.attempts, 1);
    assert.equal(timedOut?.status, null);
    assert.equal(typeof timedOut?.error, 'string');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const refused = await dispatchSnapshotApprovalNotification(
    notifyOptions('http://127.0.0.1:1/approvals', null, 200, 1),
    'rejected',
    record,
  );
  assert.equal(refused?.delivered, false);
  assert.equal(refused?.status, null);
  assert.equal(typeof refused?.error, 'string');
});

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test('snapshotApprovalRequestDigest binds operation tenant snapshot and target', () => {
  const base = snapshotApprovalRequestDigest('restore', 'acme', 's1', 4);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(snapshotApprovalRequestDigest('restore', 'acme', 's1', 4), base);
  assert.notEqual(snapshotApprovalRequestDigest('delete', 'acme', 's1', 4), base);
  assert.notEqual(snapshotApprovalRequestDigest('restore', 'beta', 's1', 4), base);
  assert.notEqual(snapshotApprovalRequestDigest('restore', 'acme', 's2', 4), base);
  assert.notEqual(snapshotApprovalRequestDigest('restore', 'acme', 's1', 5), base);
  assert.notEqual(snapshotApprovalRequestDigest('restore', 'acme', 's1', null), base);
  assert.equal(
    snapshotApprovalRequestDigest('recycle', 'acme', null, null),
    snapshotApprovalRequestDigest('recycle', 'acme', null, null),
  );
});

test('projectSnapshotApproval derives expiry without mutating records', () => {
  let clockMs = BASE_MS;
  const catalog = new SnapshotApprovalCatalog({ nowMs: () => clockMs });
  const record = catalog.create(createInput({ ttlMs: 1_000 }));
  assert.equal(record.state, 'pending');
  assert.equal(record.expiresAt, iso(1_000));
  assert.equal(projectSnapshotApproval(record, BASE_MS + 999).state, 'pending');
  const expired = projectSnapshotApproval(record, BASE_MS + 1_000);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.approvalId, record.approvalId);
  assert.equal(record.state, 'pending');
  const noExpiry = catalog.create(createInput({ ttlMs: null }));
  assert.equal(noExpiry.expiresAt, null);
  assert.equal(projectSnapshotApproval(noExpiry, BASE_MS + 1e12), noExpiry);
  assert.equal(projectSnapshotApproval(record, Number.NaN), record);
  const settled = catalog.decide({
    tenant: 'acme',
    approvalId: record.approvalId,
    actor: 'ops@acme',
    reason: null,
    settlement: { decision: 'reject' },
  });
  assert.equal(projectSnapshotApproval(settled, BASE_MS + 1e12), settled);
});

test('assertSnapshotApprovalDecider enforces allowlist and self-approval rules', () => {
  const record: SnapshotApprovalRecord = {
    approvalId: 'a1',
    tenant: 'acme',
    operation: 'delete',
    snapshotId: 's1',
    targetLsn: null,
    requestDigest: 'a'.repeat(64),
    requestedBy: 'dev@acme',
    state: 'pending',
    createdAt: BASE_ISO,
    expiresAt: null,
    decidedAt: null,
    decidedBy: null,
    reason: null,
    error: null,
    result: null,
    requiredApprovals: DEFAULT_SNAPSHOT_APPROVAL_QUORUM,
    votes: [],
    remindedAt: null,
  };
  const open = parseSnapshotApprovalsOptions(undefined);
  assert.doesNotThrow(() => assertSnapshotApprovalDecider(record, 'anyone@acme', open));
  const listed = parseSnapshotApprovalsOptions({ approvers: ['ops@acme'] });
  assert.doesNotThrow(() => assertSnapshotApprovalDecider(record, 'ops@acme', listed));
  const denied = expectSyncError(
    () => assertSnapshotApprovalDecider(record, 'dev@acme', listed),
    'E_SNAPSHOT_APPROVAL_FORBIDDEN',
    403,
  );
  assert.deepEqual(denied.context, { approvalId: 'a1', actor: 'dev@acme' });
  const selfBan = parseSnapshotApprovalsOptions({ forbidSelfApproval: true });
  const self = expectSyncError(
    () => assertSnapshotApprovalDecider(record, 'dev@acme', selfBan),
    'E_SNAPSHOT_APPROVAL_FORBIDDEN',
    403,
  );
  assert.match(self.message, /self-approval/);
  assert.doesNotThrow(() => assertSnapshotApprovalDecider(record, 'ops@acme', selfBan));
});

test('SnapshotApprovalCatalog creates, lists, projects and persists approvals', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    let clockMs = BASE_MS;
    const catalog = new SnapshotApprovalCatalog({ file, nowMs: () => clockMs });
    const first = catalog.create(createInput());
    assert.equal(first.approvalId, 'a1');
    assert.equal(first.state, 'pending');
    assert.equal(first.requestDigest, snapshotApprovalRequestDigest('restore', 'acme', 's1', null));
    assert.equal(first.expiresAt, iso(DEFAULT_SNAPSHOT_APPROVAL_TTL_MS));
    assert.deepEqual(
      catalog.nextApprovalId(),
      { approvalId: `a${2}`, sequence: 2 },
      'sequence advances on explicit reservation',
    );
    const second = catalog.create(
      createInput({ tenant: 'beta', operation: 'recycle', snapshotId: null, targetLsn: null }),
    );
    assert.equal(second.approvalId, 'a3');
    const third = catalog.create(
      createInput({ operation: 'delete', snapshotId: 's2', targetLsn: null, ttlMs: 2_000 }),
    );
    assert.equal(third.approvalId, 'a4');

    assert.deepEqual(
      catalog.list('acme').map((entry) => entry.approvalId),
      ['a1', 'a4'],
    );
    assert.deepEqual(
      catalog.list('beta').map((entry) => entry.approvalId),
      ['a3'],
    );
    assert.deepEqual(catalog.list('acme', { limit: 1 }).map((entry) => entry.approvalId), ['a4']);
    assert.deepEqual(catalog.list('acme', { limit: 10 }).map((entry) => entry.approvalId), [
      'a1',
      'a4',
    ]);
    assert.deepEqual(catalog.list('acme', { state: 'pending' }).map((entry) => entry.approvalId), [
      'a1',
      'a4',
    ]);
    assert.deepEqual(catalog.list('acme', { state: 'completed' }), []);
    assert.equal(catalog.get('acme', 'a1')?.approvalId, 'a1');
    assert.equal(catalog.get('acme', 'a4')?.approvalId, 'a4');
    assert.equal(catalog.get('beta', 'a1'), null);
    assert.equal(catalog.get('acme', 'unknown'), null);
    assert.equal(catalog.get('acme', 'a999'), null);

    clockMs = BASE_MS + 2_000;
    assert.equal(catalog.list('acme', { state: 'pending' }).length, 1);
    assert.deepEqual(
      catalog.list('acme', { state: 'expired' }).map((entry) => entry.approvalId),
      ['a4'],
    );
    assert.equal(catalog.get('acme', 'a4')?.state, 'expired');
    const stateError = expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: 'a4',
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_SNAPSHOT_APPROVAL_STATE',
      409,
    );
    assert.equal(stateError.context?.['state'], 'expired');

    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(persisted['schema'], SNAPSHOT_APPROVALS_SCHEMA);
    assert.equal((persisted['approvals'] as unknown[]).length, 3);
    const reloaded = new SnapshotApprovalCatalog({ file, nowMs: () => clockMs });
    assert.deepEqual(
      reloaded.list('acme').map((entry) => entry.approvalId),
      ['a1', 'a4'],
    );
    assert.equal(reloaded.get('acme', 'a1')?.state, 'pending');
    const next = reloaded.create(createInput({ tenant: 'gamma', operation: 'recycle', snapshotId: null, targetLsn: null }));
    assert.equal(next.approvalId, 'a5');

    const mem = new SnapshotApprovalCatalog();
    assert.equal(mem.create(createInput()).approvalId, 'a1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog validates create and list inputs', () => {
  const catalog = new SnapshotApprovalCatalog();
  expectSyncError(() => catalog.create(createInput({ tenant: '' })), 'E_VALIDATION_FAILED');
  expectSyncError(
    () =>
      catalog.create(
        createInput({ operation: 'bogus' as unknown as 'restore' }),
      ),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ operation: 'restore', snapshotId: null })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ operation: 'delete', targetLsn: 3 })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ operation: 'recycle', snapshotId: 's1', targetLsn: null })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ requestedBy: '' })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.create(createInput({ ttlMs: 1 })),
    'E_VALIDATION_FAILED',
  );
  const badClock = new SnapshotApprovalCatalog({ nowMs: () => Number.NaN });
  expectSyncError(() => badClock.create(createInput()), 'E_VALIDATION_FAILED');

  assert.equal(catalog.create(createInput()).approvalId, 'a1');
  expectSyncError(
    () => catalog.list('acme', { state: 'bogus' as unknown as 'all' }),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(() => catalog.list('acme', { limit: 0 }), 'E_VALIDATION_FAILED');
  expectSyncError(
    () => catalog.list('acme', { limit: MAX_SNAPSHOT_APPROVALS + 1 }),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(() => catalog.list('acme', { limit: 1.5 }), 'E_VALIDATION_FAILED');
  assert.equal(catalog.list('acme', { limit: MAX_SNAPSHOT_APPROVALS }).length, 1);
});

test('SnapshotApprovalCatalog decides exactly once and rolls back failed writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-decide-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    const catalog = new SnapshotApprovalCatalog({ file, nowMs: () => BASE_MS });
    const pending = catalog.create(createInput({ targetLsn: 4 }));
    const approve = (settlement: SnapshotApprovalSettlement): SnapshotApprovalRecord =>
      catalog.decide({
        tenant: 'acme',
        approvalId: pending.approvalId,
        actor: 'ops@acme',
        reason: 'checked',
        settlement,
      });
    const completed = approve({
      decision: 'approve',
      result: { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1 },
    });
    assert.equal(completed.state, 'completed');
    assert.equal(completed.decidedBy, 'ops@acme');
    assert.equal(completed.decidedAt, BASE_ISO);
    assert.equal(completed.reason, 'checked');
    assert.deepEqual(completed.result, restoreResult());
    assert.equal(completed.error, null);
    const stateError = expectSyncError(() => approve({ decision: 'reject' }), 'E_SNAPSHOT_APPROVAL_STATE', 409);
    assert.equal(stateError.context?.['state'], 'completed');
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as {
      approvals: Array<Record<string, unknown>>;
    };
    assert.equal(persisted.approvals[0]?.['state'], 'completed');

    const failed = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
    const failedOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: failed.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: {
        decision: 'approve',
        failure: { code: 'E_SNAPSHOT_READ_FAILED', message: 'backend down' },
      },
    });
    assert.equal(failedOutcome.state, 'failed');
    assert.deepEqual(failedOutcome.error, {
      code: 'E_SNAPSHOT_READ_FAILED',
      message: 'backend down',
    });
    assert.equal(failedOutcome.result, null);

    const rejected = catalog.create(createInput({ operation: 'delete', snapshotId: 's1', targetLsn: null }));
    const rejectedOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: rejected.approvalId,
      actor: 'ops@acme',
      reason: 'not now',
      settlement: { decision: 'reject' },
    });
    assert.equal(rejectedOutcome.state, 'rejected');
    assert.equal(rejectedOutcome.error, null);
    assert.equal(rejectedOutcome.result, null);

    const recycle = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
    const recycleOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: recycle.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: {
        decision: 'approve',
        result: {
          recycled: ['s1'],
          failed: [{ snapshotId: 's2', code: 'E_SNAPSHOT_RECYCLE_FAILED', message: 'down' }],
        },
      },
    });
    assert.equal(recycleOutcome.state, 'completed');

    const deletion = catalog.create(createInput({ operation: 'delete', snapshotId: 's2', targetLsn: null }));
    const deletionOutcome = catalog.decide({
      tenant: 'acme',
      approvalId: deletion.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: { decision: 'approve', result: { applied: 7, physicalRecycle: false } },
    });
    assert.equal(deletionOutcome.state, 'completed');

    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: 'missing',
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'beta',
          approvalId: pending.approvalId,
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_NOT_FOUND',
      404,
    );
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: pending.approvalId,
          actor: '',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_VALIDATION_FAILED',
    );
    const badReason = catalog.create(createInput({ tenant: 'beta', operation: 'recycle', snapshotId: null, targetLsn: null }));
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'beta',
          approvalId: badReason.approvalId,
          actor: 'ops@acme',
          reason: '',
          settlement: { decision: 'reject' },
        }),
      'E_VALIDATION_FAILED',
    );
    const invalidFailure: SnapshotApprovalDecideInput = {
      tenant: 'beta',
      approvalId: badReason.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: { decision: 'approve', failure: { code: '', message: 'x' } },
    };
    expectSyncError(() => catalog.decide(invalidFailure), 'E_VALIDATION_FAILED');
    const wrongOutcome: SnapshotApprovalDecideInput = {
      tenant: 'beta',
      approvalId: badReason.approvalId,
      actor: 'ops@acme',
      reason: null,
      settlement: { decision: 'approve', result: { applied: 5, restoredTier: 'hot', targetLsn: 3, replayedRecords: 1 } },
    };
    expectSyncError(() => catalog.decide(wrongOutcome), 'E_VALIDATION_FAILED');
    let clockCalls = 0;
    const nanCatalog = new SnapshotApprovalCatalog({
      nowMs: () => {
        clockCalls += 1;
        return clockCalls === 1 ? BASE_MS : Number.NaN;
      },
    });
    const nanPending = nanCatalog.create(
      createInput({ tenant: 'beta', operation: 'recycle', snapshotId: null, targetLsn: null }),
    );
    // A NaN clock leaves the pending record unprojected, then fails the decision clock check.
    expectSyncError(
      () =>
        nanCatalog.decide({
          tenant: 'beta',
          approvalId: nanPending.approvalId,
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_VALIDATION_FAILED',
    );

    // A vanished data directory makes persistence fail and leaves the ledger unchanged.
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'beta',
          approvalId: badReason.approvalId,
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
      500,
    );
    assert.equal(catalog.get('beta', badReason.approvalId)?.state, 'pending');
    expectSyncError(
      () => catalog.create(createInput({ tenant: 'beta', operation: 'recycle', snapshotId: null, targetLsn: null })),
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
      500,
    );
    assert.equal(catalog.list('beta').length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog evicts settled records and refuses pending-only capacity', () => {
  const clock = (): number => BASE_MS;
  const catalog = new SnapshotApprovalCatalog({ nowMs: clock });
  for (let index = 0; index < MAX_SNAPSHOT_APPROVALS; index += 1) {
    catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  }
  assert.equal(catalog.list('acme').length, MAX_SNAPSHOT_APPROVALS);
  const limit = expectSyncError(
    () => catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null })),
    'E_SNAPSHOT_APPROVAL_LIMIT',
    409,
  );
  assert.equal(limit.status, 409);
  assert.equal(catalog.list('acme').length, MAX_SNAPSHOT_APPROVALS);

  catalog.decide({
    tenant: 'acme',
    approvalId: 'a2',
    actor: 'ops@acme',
    reason: null,
    settlement: { decision: 'reject' },
  });
  const replacement = catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  assert.equal(replacement.approvalId, `a${MAX_SNAPSHOT_APPROVALS + 1}`);
  assert.equal(catalog.get('acme', 'a2'), null);
  assert.equal(catalog.get('acme', 'a1')?.state, 'pending');

  const expiringClock = (() => {
    let now = BASE_MS;
    return {
      now: () => now,
      advance: (delta: number): void => {
        now += delta;
      },
    };
  })();
  const expiring = new SnapshotApprovalCatalog({ nowMs: expiringClock.now });
  for (let index = 0; index < MAX_SNAPSHOT_APPROVALS; index += 1) {
    expiring.create(
      createInput({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        ttlMs: 1_000,
      }),
    );
  }
  expiringClock.advance(1_000);
  const afterExpiry = expiring.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  assert.equal(afterExpiry.approvalId, `a${MAX_SNAPSHOT_APPROVALS + 1}`);
  assert.equal(expiring.get('acme', 'a1'), null);
});

function fileOf(doc: unknown): string {
  return JSON.stringify(doc);
}

function expectValidDoc(text: string): void {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-valid-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    writeFileSync(file, text);
    const catalog = new SnapshotApprovalCatalog({ file });
    assert.equal(catalog.get('acme', 'a1')?.approvalId, 'a1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expectCorrupt(
  writeDoc: (file: string) => void,
  label: string,
): void {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-corrupt-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    writeDoc(file);
    try {
      new SnapshotApprovalCatalog({ file });
    } catch (error) {
      assert.ok(error instanceof NovaError, `${label}: expected NovaError`);
      assert.equal(error.code, 'E_SNAPSHOT_APPROVAL_STORE_CORRUPT', label);
      return;
    }
    assert.fail(`${label}: expected corrupt state`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function corruptDoc(doc: unknown, label: string): void {
  expectCorrupt((file) => writeFileSync(file, JSON.stringify(doc)), label);
}

test('SnapshotApprovalCatalog rejects corrupt ledgers across the validation matrix', () => {
  expectCorrupt((file) => writeFileSync(file, '{not json'), 'invalid json');
  expectCorrupt((file) => writeFileSync(file, ''), 'empty file');
  corruptDoc(null, 'null document');
  corruptDoc([], 'array document');
  corruptDoc('x', 'string document');
  corruptDoc({ ...validDoc([validRecord()]), extra: 1 }, 'unknown state key');
  corruptDoc({ ...validDoc([validRecord()]), schema: 4 }, 'unsupported schema');
  corruptDoc({ ...validDoc([validRecord()]), schema: '1' }, 'string schema');
  corruptDoc(
    { ...validDocV2([validRecordV2()], 2), approvals: [{ ...validRecordV2(), requiredApprovals: undefined }] },
    'v2 missing requiredApprovals',
  );
  corruptDoc(
    validDocV2([{ ...validRecordV2(), votes: undefined }]),
    'v2 missing votes',
  );
  corruptDoc(validDocV2([validRecord()]), 'v2 document with legacy record');
  corruptDoc(validDocV2([validRecordV2({ extra: 1 })]), 'v2 unknown record key');
  corruptDoc(validDocV2([validRecordV2({ requiredApprovals: 0 })]), 'quorum below one');
  corruptDoc(
    validDocV2([validRecordV2({ requiredApprovals: MAX_SNAPSHOT_APPROVAL_QUORUM + 1 })]),
    'quorum above cap',
  );
  corruptDoc(validDocV2([validRecordV2({ requiredApprovals: 1.5 })]), 'fractional quorum');
  corruptDoc(validDocV2([validRecordV2({ requiredApprovals: '2' })]), 'string quorum');
  corruptDoc(validDocV2([validRecordV2({ votes: 'x' })]), 'non-array votes');
  corruptDoc(validDocV2([validRecordV2({ votes: [null] })]), 'non-object vote');
  corruptDoc(
    validDocV2([validRecordV2({ votes: [{ principal: 'ops@acme', reason: null }] })]),
    'vote missing decidedAt',
  );
  corruptDoc(validDocV2([validRecordV2({ votes: [validVote({ extra: 1 })] })]), 'unknown vote key');
  corruptDoc(validDocV2([validRecordV2({ votes: [validVote({ principal: 5 })] })]), 'numeric vote principal');
  corruptDoc(validDocV2([validRecordV2({ votes: [validVote({ principal: '' })] })]), 'empty vote principal');
  corruptDoc(
    validDocV2([validRecordV2({ votes: [validVote({ principal: 'x'.repeat(257) })] })]),
    'overlong vote principal',
  );
  corruptDoc(validDocV2([validRecordV2({ votes: [validVote({ reason: 5 })] })]), 'numeric vote reason');
  corruptDoc(validDocV2([validRecordV2({ votes: [validVote({ reason: '' })] })]), 'empty vote reason');
  corruptDoc(
    validDocV2([validRecordV2({ votes: [validVote({ reason: 'x'.repeat(513) })] })]),
    'overlong vote reason',
  );
  corruptDoc(validDocV2([validRecordV2({ votes: [validVote({ decidedAt: 'nope' })] })]), 'invalid vote decidedAt');
  corruptDoc(
    validDocV2([validRecordV2({ votes: [validVote({ decidedAt: iso(-1) })] })]),
    'vote decidedAt before createdAt',
  );
  corruptDoc(
    validDocV2([validRecordV2({ requiredApprovals: 2, votes: [validVote(), validVote({ reason: null })] })]),
    'duplicate vote principal',
  );
  corruptDoc(
    validDocV2([validRecordV2({ votes: [validVote(), validVote({ principal: 'lead@acme' })] })]),
    'votes exceed quorum',
  );
  corruptDoc(
    validDocV2([validRecordV2({ requiredApprovals: 2, votes: [validVote(), validVote({ principal: 'lead@acme' })] })]),
    'pending approval at quorum',
  );
  corruptDoc(
    validDocV2([
      validRecordV2({
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: restoreResult(),
      }),
    ]),
    'completed without quorum votes',
  );
  corruptDoc(
    validDocV2([
      validRecordV2({
        state: 'failed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        error: { code: 'X', message: 'm' },
        requiredApprovals: 2,
        votes: [validVote()],
      }),
    ]),
    'failed below quorum votes',
  );
  expectValidDoc(
    fileOf(validDocV2([validRecordV2({ requiredApprovals: 2, votes: [validVote()] })])),
  );
  expectValidDoc(
    fileOf(
      validDocV2([
        validRecordV2({
          requiredApprovals: 2,
          votes: [validVote(), validVote({ principal: 'lead@acme', reason: null })],
          state: 'completed',
          decidedAt: BASE_ISO,
          decidedBy: 'lead@acme',
          result: restoreResult(),
        }),
      ]),
    ),
  );
  corruptDoc({ ...validDoc([validRecord()]), nextSequence: 0 }, 'zero nextSequence');
  corruptDoc({ ...validDoc([validRecord()]), nextSequence: -1 }, 'negative nextSequence');
  corruptDoc({ ...validDoc([validRecord()]), nextSequence: 1.5 }, 'fractional nextSequence');
  corruptDoc({ ...validDoc([validRecord()]), nextSequence: '2' }, 'string nextSequence');
  corruptDoc({ ...validDoc([validRecord()]), approvals: {} }, 'non-array approvals');
  corruptDoc(
    { ...validDoc(Array.from({ length: MAX_SNAPSHOT_APPROVALS + 1 }, () => validRecord())), nextSequence: 1_000 },
    'approvals over the cap',
  );
  corruptDoc(validDoc([null]), 'non-object record');
  corruptDoc(validDoc(['x']), 'string record');
  corruptDoc(validDoc([validRecord({ extra: 1 })]), 'unknown record key');
  corruptDoc(validDoc([{ ...validRecord(), approvalId: undefined }]), 'missing approvalId');
  corruptDoc(validDoc([validRecord({ approvalId: 'x1' })]), 'bad approval id prefix');
  corruptDoc(validDoc([validRecord({ approvalId: 'a0' })]), 'zero approval id');
  corruptDoc(validDoc([validRecord({ approvalId: 'a2' })]), 'approval id beyond sequence');
  corruptDoc(validDoc([validRecord({ approvalId: 5 })]), 'numeric approval id');
  corruptDoc(validDoc([validRecord({ tenant: '' })]), 'empty tenant');
  corruptDoc(validDoc([validRecord({ tenant: 'x'.repeat(65) })]), 'overlong tenant');
  corruptDoc(validDoc([validRecord({ tenant: 5 })]), 'numeric tenant');
  corruptDoc(validDoc([validRecord({ operation: 'bogus' })]), 'unknown operation');
  corruptDoc(validDoc([validRecord({ operation: 5 })]), 'numeric operation');
  corruptDoc(validDoc([validRecord({ snapshotId: null })]), 'restore without snapshot');
  corruptDoc(validDoc([validRecord({ snapshotId: 'bad' })]), 'restore with bad snapshot');
  corruptDoc(validDoc([validRecord({ operation: 'delete', targetLsn: 3 })]), 'delete with target LSN');
  corruptDoc(
    validDoc([validRecord({ operation: 'delete', snapshotId: 's1', targetLsn: null }), validRecord({ approvalId: 'a1' })]),
    'duplicate approval id',
  );
  corruptDoc(validDoc([validRecord({ operation: 'recycle', snapshotId: 's1', targetLsn: null })]), 'recycle with snapshot');
  corruptDoc(validDoc([validRecord({ operation: 'recycle', snapshotId: null, targetLsn: 1 })]), 'recycle with target LSN');
  corruptDoc(validDoc([validRecord({ targetLsn: -1 })]), 'negative target LSN');
  corruptDoc(validDoc([validRecord({ targetLsn: 1.5 })]), 'fractional target LSN');
  corruptDoc(validDoc([validRecord({ targetLsn: '4' })]), 'string target LSN');
  corruptDoc(validDoc([validRecord({ requestDigest: 'abc' })]), 'short digest');
  corruptDoc(validDoc([validRecord({ requestDigest: 'A'.repeat(64) })]), 'uppercase digest');
  corruptDoc(validDoc([validRecord({ requestDigest: 5 })]), 'numeric digest');
  corruptDoc(validDoc([validRecord({ requestedBy: '' })]), 'empty requester');
  corruptDoc(validDoc([validRecord({ requestedBy: 'x'.repeat(257) })]), 'overlong requester');
  corruptDoc(validDoc([validRecord({ requestedBy: 5 })]), 'numeric requester');
  corruptDoc(validDoc([validRecord({ state: 'expired' })]), 'persisted expired state');
  corruptDoc(validDoc([validRecord({ state: 'bogus' })]), 'unknown state');
  corruptDoc(validDoc([validRecord({ state: 5 })]), 'numeric state');
  corruptDoc(validDoc([validRecord({ createdAt: 'nope' })]), 'invalid createdAt');
  corruptDoc(validDoc([validRecord({ createdAt: null })]), 'null createdAt');
  corruptDoc(validDoc([validRecord({ expiresAt: 'nope' })]), 'invalid expiresAt');
  corruptDoc(validDoc([validRecord({ expiresAt: BASE_ISO })]), 'expiresAt equal createdAt');
  corruptDoc(validDoc([validRecord({ expiresAt: iso(-1) })]), 'expiresAt before createdAt');
  corruptDoc(validDoc([validRecord({ decidedAt: 'nope' })]), 'invalid decidedAt');
  corruptDoc(validDoc([validRecord({ decidedAt: iso(-1) })]), 'decidedAt before createdAt');
  corruptDoc(validDoc([validRecord({ decidedBy: '' })]), 'empty decidedBy');
  corruptDoc(validDoc([validRecord({ decidedBy: 'x'.repeat(257) })]), 'overlong decidedBy');
  corruptDoc(validDoc([validRecord({ decidedBy: 5 })]), 'numeric decidedBy');
  corruptDoc(validDoc([validRecord({ reason: '' })]), 'empty reason');
  corruptDoc(validDoc([validRecord({ reason: 'x'.repeat(513) })]), 'overlong reason');
  corruptDoc(validDoc([validRecord({ reason: 5 })]), 'numeric reason');
  corruptDoc(validDoc([validRecord({ error: 'x' })]), 'string error');
  corruptDoc(validDoc([validRecord({ error: { code: 'X' } })]), 'error missing message');
  corruptDoc(validDoc([validRecord({ error: { code: 'X', message: 'm', extra: 1 } })]), 'unknown error key');
  corruptDoc(validDoc([validRecord({ error: { code: '', message: 'm' } })]), 'empty error code');
  corruptDoc(validDoc([validRecord({ error: { code: 'X', message: '' } })]), 'empty error message');
  corruptDoc(validDoc([validRecord({ result: 'x' })]), 'string result');
  corruptDoc(validDoc([validRecord({ result: restoreResult() })]), 'pending with result');
  corruptDoc(validDoc([validRecord({ decidedAt: BASE_ISO })]), 'pending with decidedAt');
  corruptDoc(validDoc([validRecord({ decidedBy: 'ops@acme' })]), 'pending with decidedBy');
  corruptDoc(validDoc([validRecord({ reason: 'x' })]), 'pending with reason');
  corruptDoc(validDoc([validRecord({ error: { code: 'X', message: 'm' } })]), 'pending with error');
  expectValidDoc(
    fileOf(validDoc([validRecord({ state: 'completed', decidedAt: BASE_ISO, decidedBy: 'ops@acme', result: restoreResult() })])),
  );
  corruptDoc(
    validDoc([validRecord({ state: 'completed', decidedBy: 'ops@acme', result: restoreResult() })]),
    'completed without decidedAt',
  );
  corruptDoc(
    validDoc([validRecord({ state: 'completed', decidedAt: BASE_ISO, result: restoreResult() })]),
    'completed without decidedBy',
  );
  corruptDoc(
    validDoc([validRecord({ state: 'completed', decidedAt: BASE_ISO, decidedBy: 'ops@acme' })]),
    'completed without result',
  );
  corruptDoc(
    validDoc([
      validRecord({
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: restoreResult(),
        error: { code: 'X', message: 'm' },
      }),
    ]),
    'completed with error',
  );
  expectValidDoc(
    fileOf(
      validDoc([
        validRecord({
          state: 'failed',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
          error: { code: 'X', message: 'm' },
        }),
      ]),
    ),
  );
  corruptDoc(
    validDoc([
      validRecord({ state: 'failed', decidedBy: 'ops@acme', error: { code: 'X', message: 'm' } }),
    ]),
    'failed without decidedAt',
  );
  corruptDoc(
    validDoc([
      validRecord({ state: 'failed', decidedAt: BASE_ISO, error: { code: 'X', message: 'm' } }),
    ]),
    'failed without decidedBy',
  );
  corruptDoc(
    validDoc([validRecord({ state: 'failed', decidedAt: BASE_ISO, decidedBy: 'ops@acme' })]),
    'failed without error',
  );
  corruptDoc(
    validDoc([
      validRecord({
        state: 'failed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        error: { code: 'X', message: 'm' },
        result: restoreResult(),
      }),
    ]),
    'failed with result',
  );
  expectValidDoc(
    fileOf(validDoc([validRecord({ state: 'rejected', decidedAt: BASE_ISO, decidedBy: 'ops@acme' })])),
  );
  corruptDoc(
    validDoc([validRecord({ state: 'rejected', decidedBy: 'ops@acme' })]),
    'rejected without decidedAt',
  );
  corruptDoc(
    validDoc([validRecord({ state: 'rejected', decidedAt: BASE_ISO })]),
    'rejected without decidedBy',
  );
  corruptDoc(
    validDoc([
      validRecord({
        state: 'rejected',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        error: { code: 'X', message: 'm' },
      }),
    ]),
    'rejected with error',
  );
  corruptDoc(
    validDoc([
      validRecord({
        state: 'rejected',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: restoreResult(),
      }),
    ]),
    'rejected with result',
  );
  corruptDoc(validDoc([validRecord({ result: { applied: 1 } })]), 'restore result missing fields');
  corruptDoc(
    validDoc([validRecord({ result: { ...restoreResult(), extra: 1 } })]),
    'restore result unknown field',
  );
  corruptDoc(
    validDoc([validRecord({ result: restoreResult({ applied: -1 }) })]),
    'restore result negative applied',
  );
  corruptDoc(
    validDoc([validRecord({ result: restoreResult({ restoredTier: 'cold' }) })]),
    'restore result bad tier',
  );
  corruptDoc(
    validDoc([validRecord({ result: restoreResult({ targetLsn: -1 }) })]),
    'restore result negative target',
  );
  corruptDoc(
    validDoc([validRecord({ result: restoreResult({ replayedRecords: -1 }) })]),
    'restore result negative replayed',
  );
  expectValidDoc(
    fileOf(
      validDoc([
        validRecord({
          operation: 'delete',
          snapshotId: 's1',
          targetLsn: null,
          state: 'completed',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
          result: deleteResult(),
        }),
      ]),
    ),
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'delete',
        snapshotId: 's1',
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: deleteResult({ applied: -1 }),
      }),
    ]),
    'delete result negative applied',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'delete',
        snapshotId: 's1',
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: deleteResult({ physicalRecycle: true }),
      }),
    ]),
    'delete result physical recycle true',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'delete',
        snapshotId: 's1',
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: restoreResult(),
      }),
    ]),
    'delete result carries restore keys',
  );
  expectValidDoc(
    fileOf(
      validDoc([
        validRecord({
          operation: 'recycle',
          snapshotId: null,
          targetLsn: null,
          state: 'completed',
          decidedAt: BASE_ISO,
          decidedBy: 'ops@acme',
          result: recycleResult(),
        }),
      ]),
    ),
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ recycled: 's1' }),
      }),
    ]),
    'recycle recycled not array',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ recycled: ['bad'] }),
      }),
    ]),
    'recycle bad snapshot id',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ recycled: [5] }),
      }),
    ]),
    'recycle non-string snapshot id',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: {} }),
      }),
    ]),
    'recycle failed not array',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: ['x'] }),
      }),
    ]),
    'recycle failed entry not object',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 's2', code: 'X', message: 'm', extra: 1 }] }),
      }),
    ]),
    'recycle failed entry unknown key',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 's2', message: 'm' }] }),
      }),
    ]),
    'recycle failed entry missing code',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 'bad', code: 'X', message: 'm' }] }),
      }),
    ]),
    'recycle failed entry bad snapshot id',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 's2', code: '', message: 'm' }] }),
      }),
    ]),
    'recycle failed entry empty code',
  );
  corruptDoc(
    validDoc([
      validRecord({
        operation: 'recycle',
        snapshotId: null,
        targetLsn: null,
        state: 'completed',
        decidedAt: BASE_ISO,
        decidedBy: 'ops@acme',
        result: recycleResult({ failed: [{ snapshotId: 's2', code: 'X', message: '' }] }),
      }),
    ]),
    'recycle failed entry empty message',
  );

  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-empty-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    writeFileSync(file, JSON.stringify({ schema: 1, nextSequence: 1, approvals: [] }));
    const empty = new SnapshotApprovalCatalog({ file });
    assert.deepEqual(empty.list('acme'), []);

    const directoryAsFile = mkdtempSync(join(tmpdir(), 'novadb-approvals-dir-'));
    try {
      expectSyncError(
        () => new SnapshotApprovalCatalog({ file: directoryAsFile }),
        'E_SNAPSHOT_APPROVAL_STORE_FAILED',
        500,
      );
    } finally {
      rmSync(directoryAsFile, { recursive: true, force: true });
    }
    const broken = new SnapshotApprovalCatalog({
      file: join(root, 'missing-dir', 'state.json'),
    });
    expectSyncError(
      () => broken.create(createInput()),
      'E_SNAPSHOT_APPROVAL_STORE_FAILED',
      500,
    );
    assert.equal(broken.list('acme').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog rolls back created records when persistence fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-rollback-'));
  const file = join(root, SNAPSHOT_APPROVALS_FILE);
  const catalog = new SnapshotApprovalCatalog({ file, nowMs: () => BASE_MS });
  for (let index = 0; index < MAX_SNAPSHOT_APPROVALS; index += 1) {
    catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  }
  catalog.decide({
    tenant: 'acme',
    approvalId: 'a1',
    actor: 'ops@acme',
    reason: null,
    settlement: { decision: 'reject' },
  });
  rmSync(root, { recursive: true, force: true });
  expectSyncError(
    () =>
      catalog.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null })),
    'E_SNAPSHOT_APPROVAL_STORE_FAILED',
    500,
  );
  assert.equal(catalog.list('acme').length, MAX_SNAPSHOT_APPROVALS);
  assert.equal(catalog.get('acme', 'a1')?.state, 'rejected');
  assert.equal(catalog.get('acme', `a${MAX_SNAPSHOT_APPROVALS + 1}`), null);
  const retried = new SnapshotApprovalCatalog();
  for (let index = 0; index < MAX_SNAPSHOT_APPROVALS; index += 1) {
    retried.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  }
  retried.decide({
    tenant: 'acme',
    approvalId: 'a1',
    actor: 'ops@acme',
    reason: null,
    settlement: { decision: 'reject' },
  });
  const next = retried.create(createInput({ operation: 'recycle', snapshotId: null, targetLsn: null }));
  assert.equal(next.approvalId, `a${MAX_SNAPSHOT_APPROVALS + 1}`);
});

test('snapshotApprovalFailure normalizes errors and strings', () => {
  const nova = snapshotApprovalFailure(new NovaError('E_SNAPSHOT_READ_FAILED', 'wal down'));
  assert.deepEqual(nova, { code: 'E_SNAPSHOT_READ_FAILED', message: 'wal down' });
  assert.deepEqual(snapshotApprovalFailure(new Error('boom')), {
    code: 'E_INTERNAL',
    message: 'boom',
  });
  assert.deepEqual(snapshotApprovalFailure('weird'), { code: 'E_INTERNAL', message: 'weird' });
  assert.deepEqual(snapshotApprovalFailure(7), { code: 'E_INTERNAL', message: '7' });
});

test('parseSnapshotApprovalsOptions validates the reminder lead time', () => {
  assert.equal(parseSnapshotApprovalsOptions(undefined).remindBeforeMs, null);
  assert.equal(parseSnapshotApprovalsOptions({}).remindBeforeMs, null);
  assert.equal(
    parseSnapshotApprovalsOptions({ ttlMs: 60_000, remindBeforeMs: 30_000 }).remindBeforeMs,
    30_000,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({ ttlMs: 60_000, remindBeforeMs: null }).remindBeforeMs,
    null,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      ttlMs: MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
      remindBeforeMs: MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
    }).remindBeforeMs,
    MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      ttlMs: MAX_SNAPSHOT_APPROVAL_TTL_MS,
      remindBeforeMs: MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
    }).remindBeforeMs,
    MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS,
  );
  for (const bad of [
    MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS - 1,
    MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS + 1,
    1.5,
    '5000',
    true,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          ttlMs: MAX_SNAPSHOT_APPROVAL_TTL_MS,
          remindBeforeMs: bad as unknown as number,
        }),
      'snapshotApprovals.remindBeforeMs',
    );
  }
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ ttlMs: null, remindBeforeMs: 5_000 }),
    'snapshotApprovals.remindBeforeMs',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ ttlMs: 10_000, remindBeforeMs: 20_000 }),
    'snapshotApprovals.remindBeforeMs',
  );
});

test('SnapshotApprovalCatalog sweeps expiry and stamps reminders once per tenant', () => {
  expectConfigError(
    () => new SnapshotApprovalCatalog({ reminderLeadMs: MIN_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS - 1 }),
    'snapshotApprovalCatalog.reminderLeadMs',
  );
  expectConfigError(
    () => new SnapshotApprovalCatalog({ reminderLeadMs: MAX_SNAPSHOT_APPROVAL_REMIND_BEFORE_MS + 1 }),
    'snapshotApprovalCatalog.reminderLeadMs',
  );
  expectConfigError(
    () => new SnapshotApprovalCatalog({ reminderLeadMs: '5000' as unknown as number }),
    'snapshotApprovalCatalog.reminderLeadMs',
  );
  let clockMs = BASE_MS;
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-sweep-'));
  try {
    const file = join(root, SNAPSHOT_APPROVALS_FILE);
    const catalog = new SnapshotApprovalCatalog({
      file,
      nowMs: () => clockMs,
      reminderLeadMs: 5_000,
    });
    const request = catalog.create(createInput({ ttlMs: 10_000 }));
    catalog.create(createInput({ tenant: 'other', ttlMs: 10_000 }));
    catalog.create(createInput({ tenant: 'other', ttlMs: null }));
    assert.equal(request.remindedAt, null);
    assert.equal(SNAPSHOT_APPROVALS_SCHEMA, 3);

    clockMs = BASE_MS + 4_999;
    assert.deepEqual(catalog.sweep('acme').reminders, []);
    assert.equal(catalog.get('acme', 'a1')?.remindedAt, null);

    clockMs = BASE_MS + 5_000;
    const reminded = catalog.sweep('acme');
    assert.deepEqual(reminded.expired, []);
    assert.deepEqual(reminded.reminders.map((record) => record.approvalId), ['a1']);
    assert.equal(reminded.reminders[0]?.remindedAt, iso(5_000));
    assert.equal(catalog.get('acme', 'a1')?.remindedAt, iso(5_000));
    assert.equal(catalog.get('other', 'a2')?.remindedAt, null);
    const secondSweep = catalog.sweep('acme');
    assert.deepEqual(secondSweep.expired, []);
    assert.deepEqual(secondSweep.reminders, []);

    clockMs = BASE_MS + 9_999;
    assert.deepEqual(catalog.sweep('acme').expired, []);

    clockMs = BASE_MS + 10_000;
    const expired = catalog.sweep('acme');
    assert.deepEqual(expired.reminders, []);
    assert.deepEqual(expired.expired.map((record) => record.approvalId), ['a1']);
    assert.equal(expired.expired[0]?.state, 'expired');
    assert.equal(catalog.get('acme', 'a1')?.state, 'expired');
    expectSyncError(
      () =>
        catalog.decide({
          tenant: 'acme',
          approvalId: 'a1',
          actor: 'ops@acme',
          reason: null,
          settlement: { decision: 'reject' },
        }),
      'E_SNAPSHOT_APPROVAL_STATE',
      409,
    );
    assert.equal(catalog.get('other', 'a2')?.remindedAt, null);
    assert.deepEqual(
      catalog.sweep('other').expired.map((record) => record.approvalId),
      ['a2'],
    );
    assert.deepEqual(catalog.sweep('other').reminders, []);

    const reloaded = new SnapshotApprovalCatalog({ file });
    assert.equal(reloaded.get('acme', 'a1')?.state, 'expired');
    assert.equal(reloaded.get('acme', 'a1')?.remindedAt, iso(5_000));
    assert.equal(reloaded.get('other', 'a2')?.state, 'expired');
    assert.equal(reloaded.get('other', 'a3')?.state, 'pending');
    assert.equal(reloaded.get('other', 'a3')?.remindedAt, null);

    expectSyncError(() => catalog.sweep(''), 'E_VALIDATION_FAILED', 400);
    expectSyncError(() => catalog.sweep('x'.repeat(65)), 'E_VALIDATION_FAILED', 400);
    let brokenClock = true;
    const flaky = new SnapshotApprovalCatalog({
      nowMs: () => (brokenClock ? BASE_MS : Number.NaN),
    });
    flaky.create(createInput({ ttlMs: 1_000 }));
    brokenClock = false;
    expectSyncError(() => flaky.sweep('acme'), 'E_VALIDATION_FAILED', 400);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalCatalog rolls back sweep transitions when persistence fails', () => {
  let clockMs = BASE_MS;
  const root = mkdtempSync(join(tmpdir(), 'novadb-approvals-sweep-rollback-'));
  const file = join(root, SNAPSHOT_APPROVALS_FILE);
  const catalog = new SnapshotApprovalCatalog({ file, nowMs: () => clockMs, reminderLeadMs: 5_000 });
  catalog.create(createInput({ ttlMs: 10_000 }));
  rmSync(root, { recursive: true, force: true });
  clockMs = BASE_MS + 6_000;
  expectSyncError(() => catalog.sweep('acme'), 'E_SNAPSHOT_APPROVAL_STORE_FAILED', 500);
  assert.equal(catalog.get('acme', 'a1')?.remindedAt, null);
  assert.equal(catalog.get('acme', 'a1')?.state, 'pending');
  clockMs = BASE_MS + 10_000;
  expectSyncError(() => catalog.sweep('acme'), 'E_SNAPSHOT_APPROVAL_STORE_FAILED', 500);
  clockMs = BASE_MS + 5_000;
  assert.equal(catalog.get('acme', 'a1')?.state, 'pending');
});

test('SnapshotApprovalCatalog pages filters and searches approvals', () => {
  const catalog = new SnapshotApprovalCatalog({ nowMs: () => BASE_MS });
  catalog.create(
    createInput({ operation: 'recycle', snapshotId: null, targetLsn: null, requestedBy: 'root@platform' }),
  );
  catalog.create(
    createInput({ operation: 'delete', snapshotId: 's7', targetLsn: null, requestedBy: 'dev@platform' }),
  );
  catalog.create(
    createInput({ operation: 'restore', snapshotId: 's9', targetLsn: 250, requestedBy: 'dev@platform' }),
  );
  catalog.create(createInput({ tenant: 'other', snapshotId: 's7' }));
  catalog.create(
    createInput({ operation: 'delete', snapshotId: 's7', targetLsn: null, requestedBy: 'dev@platform' }),
  );
  catalog.decide({
    tenant: 'acme',
    approvalId: 'a3',
    actor: 'lead@acme',
    reason: 'too risky',
    settlement: { decision: 'reject' },
  });

  assert.deepEqual(
    catalog.page('acme', { operation: 'delete' }).approvals.map((record) => record.approvalId),
    ['a2', 'a5'],
  );
  assert.equal(catalog.page('acme', { operation: 'delete' }).nextBefore, null);
  assert.deepEqual(
    catalog.page('acme', { operation: 'restore' }).approvals.map((record) => record.approvalId),
    ['a3'],
  );
  assert.deepEqual(
    catalog.page('acme', { q: 'S9' }).approvals.map((record) => record.approvalId),
    ['a3'],
  );
  assert.deepEqual(
    catalog.page('acme', { q: 'DEV@' }).approvals.map((record) => record.approvalId),
    ['a2', 'a3', 'a5'],
  );
  assert.deepEqual(
    catalog.page('acme', { q: 'recycle' }).approvals.map((record) => record.approvalId),
    ['a1'],
  );
  assert.deepEqual(
    catalog.page('acme', { q: 'risky' }).approvals.map((record) => record.approvalId),
    ['a3'],
  );
  assert.deepEqual(
    catalog.page('acme', { q: 'lead@' }).approvals.map((record) => record.approvalId),
    ['a3'],
  );
  assert.deepEqual(
    catalog.page('acme', { q: 'missing' }).approvals,
    [],
  );
  assert.deepEqual(
    catalog.page('other', { q: 'dev@' }).approvals,
    [],
  );

  const quorumCatalog = new SnapshotApprovalCatalog({ requiredApprovals: 2, nowMs: () => BASE_MS });
  quorumCatalog.create(createInput({ ttlMs: 60_000 }));
  quorumCatalog.vote({
    tenant: 'acme',
    approvalId: 'a1',
    actor: 'ops@acme',
    reason: 'oncall ack',
  });
  assert.deepEqual(
    quorumCatalog.page('acme', { q: 'ONCALL' }).approvals.map((record) => record.approvalId),
    ['a1'],
  );

  const newest = catalog.page('acme', { limit: 2 });
  assert.deepEqual(newest.approvals.map((record) => record.approvalId), ['a3', 'a5']);
  assert.equal(newest.nextBefore, 'a3');
  const older = catalog.page('acme', { limit: 2, before: 'a3' });
  assert.deepEqual(older.approvals.map((record) => record.approvalId), ['a1', 'a2']);
  assert.equal(older.nextBefore, null);
  const single = catalog.page('acme', { limit: 1 });
  assert.deepEqual(single.approvals.map((record) => record.approvalId), ['a5']);
  assert.equal(single.nextBefore, 'a5');
  const nextSingle = catalog.page('acme', { limit: 1, before: 'a5' });
  assert.deepEqual(nextSingle.approvals.map((record) => record.approvalId), ['a3']);
  assert.equal(nextSingle.nextBefore, 'a3');
  assert.deepEqual(catalog.page('acme', { before: 'a1' }).approvals, []);
  assert.equal(catalog.page('acme', { operation: 'delete', limit: 1 }).nextBefore, 'a5');
  assert.deepEqual(
    catalog.list('acme').map((record) => record.approvalId),
    ['a1', 'a2', 'a3', 'a5'],
  );
  assert.deepEqual(
    catalog.list('acme', { limit: 1 }).map((record) => record.approvalId),
    ['a5'],
  );

  expectSyncError(() => catalog.page(''), 'E_VALIDATION_FAILED', 400);
  expectSyncError(
    () => catalog.page('x'.repeat(65)),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () => catalog.page('acme', { state: 'bogus' as unknown as 'pending' }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () => catalog.page('acme', { operation: 'bogus' as unknown as 'restore' }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(() => catalog.page('acme', { limit: 0 }), 'E_VALIDATION_FAILED', 400);
  expectSyncError(
    () => catalog.page('acme', { limit: MAX_SNAPSHOT_APPROVALS + 1 }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(() => catalog.page('acme', { q: '' }), 'E_VALIDATION_FAILED', 400);
  expectSyncError(
    () => catalog.page('acme', { q: 'x'.repeat(SNAPSHOT_APPROVAL_SEARCH_MAX_LENGTH + 1) }),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(() => catalog.page('acme', { before: 'x1' }), 'E_VALIDATION_FAILED', 400);
});

test('snapshot approval ledgers read schema 3 expiry and reminder fields', () => {
  const record = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...validRecordV2(),
    remindedAt: null,
    ...overrides,
  });
  const doc = (records: unknown[], nextSequence = 2): Record<string, unknown> => ({
    schema: 3,
    nextSequence,
    approvals: records,
  });
  corruptDoc(doc([validRecordV2()]), 'v3 record missing remindedAt');
  corruptDoc(doc([{ ...record(), extra: 1 }]), 'v3 unknown record key');
  corruptDoc(doc([{ ...record(), remindedAt: undefined }]), 'v3 undefined remindedAt');
  corruptDoc(doc([record({ remindedAt: 'nope' })]), 'v3 invalid remindedAt');
  corruptDoc(doc([record({ remindedAt: 5 })]), 'v3 numeric remindedAt');
  corruptDoc(doc([record({ remindedAt: iso(-1) })]), 'v3 remindedAt before createdAt');
  corruptDoc(doc([record({ expiresAt: null, remindedAt: BASE_ISO })]), 'v3 remindedAt without expiresAt');
  corruptDoc(doc([record({ remindedAt: iso(86_400_001) })]), 'v3 remindedAt after expiresAt');
  corruptDoc(doc([record({ state: 'expired', expiresAt: null })]), 'v3 expired without expiresAt');
  corruptDoc(doc([record({ state: 'expired', decidedAt: BASE_ISO })]), 'v3 expired with decidedAt');
  corruptDoc(doc([record({ state: 'expired', decidedBy: 'ops@acme' })]), 'v3 expired with decidedBy');
  corruptDoc(doc([record({ state: 'expired', reason: 'late' })]), 'v3 expired with reason');
  corruptDoc(
    doc([record({ state: 'expired', error: { code: 'X', message: 'm' } })]),
    'v3 expired with error',
  );
  corruptDoc(doc([record({ state: 'expired', result: restoreResult() })]), 'v3 expired with result');
  corruptDoc(
    doc([
      record({
        state: 'expired',
        requiredApprovals: 2,
        votes: [validVote(), validVote({ principal: 'lead@acme' })],
      }),
    ]),
    'v3 expired at quorum',
  );
  corruptDoc(
    validDocV2([
      validRecordV2({
        state: 'expired',
        decidedAt: null,
        decidedBy: null,
      }),
    ]),
    'v2 persisted expired',
  );
  corruptDoc(
    validDocV2([{ ...validRecordV2(), remindedAt: null }]),
    'v2 remindedAt key',
  );
  expectValidDoc(fileOf(doc([record({ remindedAt: iso(5_000) })])));
  expectValidDoc(fileOf(doc([record({ state: 'expired' })])));
  expectValidDoc(
    fileOf(
      doc([
        record({
          state: 'expired',
          requiredApprovals: 2,
          votes: [validVote()],
          remindedAt: iso(5_000),
        }),
      ]),
    ),
  );
});

test('parseSnapshotApprovalsOptions routes events across multiple webhook endpoints', () => {
  const parsed = parseSnapshotApprovalsOptions({
    notify: {
      timeoutMs: 500,
      maxAttempts: 2,
      endpoints: [
        {
          id: 'ops',
          url: 'https://ops.example.com/hook',
          secret: 'ops-secret',
          events: ['requested', 'completed'],
        },
        { id: 'audit', url: 'https://audit.example.com/hook', timeoutMs: 750 },
      ],
    },
  });
  assert.deepEqual(parsed.notify, {
    url: 'https://ops.example.com/hook',
    secret: 'ops-secret',
    timeoutMs: 500,
    maxConcurrent: 4,
    maxAttempts: 2,
    endpoints: [
      {
        id: 'ops',
        url: 'https://ops.example.com/hook',
        secret: 'ops-secret',
        timeoutMs: 500,
        maxConcurrent: 4,
        events: ['requested', 'completed'],
      },
      {
        id: 'audit',
        url: 'https://audit.example.com/hook',
        secret: null,
        timeoutMs: 750,
        maxConcurrent: 4,
        events: SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
      },
    ],
  });
  assert.match('ops', SNAPSHOT_APPROVAL_NOTIFY_ENDPOINT_ID_PATTERN);
  const single = parseSnapshotApprovalsOptions({
    notify: { url: 'https://one.example.com/hook' },
  });
  assert.deepEqual(single.notify?.endpoints, [
    {
      id: 'default',
      url: 'https://one.example.com/hook',
      secret: null,
      timeoutMs: DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_TIMEOUT_MS,
      maxConcurrent: 4,
      events: SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
    },
  ]);
  const routed = parseSnapshotApprovalsOptions({
    notify: {
      maxConcurrent: 2,
      endpoints: [
        { id: 'ops', url: 'https://ops.example.com/hook', maxConcurrent: 7 },
        { id: 'audit', url: 'https://audit.example.com/hook' },
      ],
    },
  });
  assert.equal(routed.notify?.maxConcurrent, 7);
  assert.deepEqual(
    routed.notify?.endpoints.map((endpoint) => endpoint.maxConcurrent),
    [7, 2],
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: {
          url: 'https://x.example.com/hook',
          endpoints: [{ id: 'ops', url: 'https://ops.example.com/hook' }],
        },
      }),
    'snapshotApprovals.notify.endpoints',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: {
          secret: 'shared-secret',
          endpoints: [{ id: 'ops', url: 'https://ops.example.com/hook' }],
        },
      }),
    'snapshotApprovals.notify.endpoints',
  );
  const badEndpoints: [string, unknown, string][] = [
    ['not array', { id: 'ops', url: 'https://ops.example.com/hook' }, 'snapshotApprovals.notify.endpoints'],
    ['empty', [], 'snapshotApprovals.notify.endpoints'],
    [
      'too many',
      Array.from({ length: MAX_SNAPSHOT_APPROVAL_NOTIFY_ENDPOINTS + 1 }, (_, index) => ({
        id: `e${String(index)}`,
        url: 'https://ops.example.com/hook',
      })),
      'snapshotApprovals.notify.endpoints',
    ],
    ['entry not object', ['ops'], 'snapshotApprovals.notify.endpoints'],
    [
      'unknown key',
      [{ id: 'ops', url: 'https://ops.example.com/hook', retries: 1 }],
      'snapshotApprovals.notify.endpoints',
    ],
    ['bad id', [{ id: 'Ops', url: 'https://ops.example.com/hook' }], 'snapshotApprovals.notify.endpoints'],
    [
      'duplicate id',
      [
        { id: 'ops', url: 'https://a.example.com/hook' },
        { id: 'ops', url: 'https://b.example.com/hook' },
      ],
      'snapshotApprovals.notify.endpoints',
    ],
    ['bad url', [{ id: 'ops', url: 'ftp://ops.example.com/hook' }], 'snapshotApprovals.notify.endpoints.url'],
    [
      'bad secret',
      [{ id: 'ops', url: 'https://ops.example.com/hook', secret: 7 }],
      'snapshotApprovals.notify.endpoints.secret',
    ],
    [
      'bad timeout',
      [{ id: 'ops', url: 'https://ops.example.com/hook', timeoutMs: 1 }],
      'snapshotApprovals.notify.endpoints.timeoutMs',
    ],
    [
      'events not array',
      [{ id: 'ops', url: 'https://ops.example.com/hook', events: 'requested' }],
      'snapshotApprovals.notify.endpoints.events',
    ],
    [
      'empty events',
      [{ id: 'ops', url: 'https://ops.example.com/hook', events: [] }],
      'snapshotApprovals.notify.endpoints.events',
    ],
    [
      'unknown event',
      [{ id: 'ops', url: 'https://ops.example.com/hook', events: ['deleted'] }],
      'snapshotApprovals.notify.endpoints.events',
    ],
    [
      'duplicate event',
      [{ id: 'ops', url: 'https://ops.example.com/hook', events: ['requested', 'requested'] }],
      'snapshotApprovals.notify.endpoints.events',
    ],
    [
      'zero maxConcurrent',
      [{ id: 'ops', url: 'https://ops.example.com/hook', maxConcurrent: 0 }],
      'snapshotApprovals.notify.endpoints.maxConcurrent',
    ],
    [
      'excessive maxConcurrent',
      [
        {
          id: 'ops',
          url: 'https://ops.example.com/hook',
          maxConcurrent: MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT + 1,
        },
      ],
      'snapshotApprovals.notify.endpoints.maxConcurrent',
    ],
    [
      'fractional maxConcurrent',
      [{ id: 'ops', url: 'https://ops.example.com/hook', maxConcurrent: 1.5 }],
      'snapshotApprovals.notify.endpoints.maxConcurrent',
    ],
    [
      'string maxConcurrent',
      [{ id: 'ops', url: 'https://ops.example.com/hook', maxConcurrent: '4' }],
      'snapshotApprovals.notify.endpoints.maxConcurrent',
    ],
  ];
  for (const [label, endpoints, path] of badEndpoints) {
    const error = expectConfigError(
      () => parseSnapshotApprovalsOptions({ notify: { endpoints } }),
      path,
    );
    assert.ok(error.message.length > 0, label);
  }
});

test('dispatchSnapshotApprovalNotification fans out to subscribed endpoints', async () => {
  const received: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push(req.url ?? '');
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const base = `http://127.0.0.1:${String(address.port)}`;
  const notify = Object.freeze({
    url: `${base}/ops`,
    secret: null,
    timeoutMs: 1_000,
    maxConcurrent: 4,
    maxAttempts: 1,
    endpoints: Object.freeze([
      Object.freeze({
        id: 'ops',
        url: `${base}/ops`,
        secret: null,
        timeoutMs: 1_000,
        maxConcurrent: 4,
        events: Object.freeze(['requested'] as const),
      }),
      Object.freeze({
        id: 'audit',
        url: `${base}/audit`,
        secret: null,
        timeoutMs: 1_000,
        maxConcurrent: 4,
        events: SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
      }),
    ]),
  });
  try {
    const catalog = new SnapshotApprovalCatalog({ nowMs: () => BASE_MS });
    const record = catalog.create(createInput());
    const delivered = await dispatchSnapshotApprovalNotification(notify, 'requested', record);
    assert.equal(delivered?.delivered, true);
    assert.equal(delivered?.event, 'requested');
    assert.deepEqual(received, ['/ops', '/audit']);
    received.length = 0;
    const matched = await dispatchSnapshotApprovalNotification(notify, 'failed', record);
    assert.equal(matched?.delivered, true);
    assert.deepEqual(received, ['/audit']);
    received.length = 0;
    const none = await dispatchSnapshotApprovalNotification(
      Object.freeze({
        ...notify,
        endpoints: Object.freeze([
          Object.freeze({
            id: 'ops',
            url: `${base}/ops`,
            secret: null,
            timeoutMs: 1_000,
            maxConcurrent: 4,
            events: Object.freeze(['completed'] as const),
          }),
        ]),
      }),
      'requested',
      record,
    );
    assert.equal(none, null);
    assert.deepEqual(received, []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('parseSnapshotApprovalsOptions resolves signed inbound callback options', () => {
  const defaults = parseSnapshotApprovalsOptions(undefined);
  assert.equal(defaults.callback, null);
  assert.equal(parseSnapshotApprovalsOptions({ callback: null }).callback, null);
  const minimalSecret = 's'.repeat(SNAPSHOT_APPROVAL_CALLBACK_SECRET_MIN_LENGTH);
  assert.deepEqual(
    parseSnapshotApprovalsOptions({ callback: { secret: minimalSecret } }).callback,
    {
      secret: minimalSecret,
      keyId: null,
      previousKeys: [],
      maxSkewMs: DEFAULT_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
      nonceTtlMs: null,
    },
  );
  const maxSecret = 'k'.repeat(SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH);
  assert.deepEqual(
    parseSnapshotApprovalsOptions({
      callback: { secret: maxSecret, maxSkewMs: MAX_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS },
    }).callback,
    {
      secret: maxSecret,
      keyId: null,
      previousKeys: [],
      maxSkewMs: MAX_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
      nonceTtlMs: null,
    },
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      callback: {
        secret: maxSecret,
        maxSkewMs: MIN_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
      },
    }).callback?.maxSkewMs,
    MIN_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: 'secret' as unknown as SnapshotApprovalCallbackOptions,
      }),
    'snapshotApprovals.callback',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: minimalSecret,
          extra: true,
        } as unknown as SnapshotApprovalCallbackOptions,
      }),
    'snapshotApprovals.callback',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {} as unknown as SnapshotApprovalCallbackOptions,
      }),
    'snapshotApprovals.callback.secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: 's'.repeat(SNAPSHOT_APPROVAL_CALLBACK_SECRET_MIN_LENGTH - 1) },
      }),
    'snapshotApprovals.callback.secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: 's'.repeat(SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH + 1) },
      }),
    'snapshotApprovals.callback.secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: 42 as unknown as string },
      }),
    'snapshotApprovals.callback.secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: minimalSecret,
          maxSkewMs: MIN_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS - 1,
        },
      }),
    'snapshotApprovals.callback.maxSkewMs',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: minimalSecret,
          maxSkewMs: MAX_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS + 1,
        },
      }),
    'snapshotApprovals.callback.maxSkewMs',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: minimalSecret, maxSkewMs: 1_000.5 },
      }),
    'snapshotApprovals.callback.maxSkewMs',
  );
});

test('signSnapshotApprovalCallback binds action tenant principal reason and timestamp', () => {
  const options = {
    secret: 'callback-secret-0001',
    keyId: null,
    previousKeys: [],
    maxSkewMs: 5_000,
    nonceTtlMs: null,
  };
  const base = {
    action: 'approve' as const,
    approvalId: 'a1',
    tenant: 'acme',
    principal: 'ops@acme',
    reason: 'checked',
    timestamp: String(BASE_MS),
  };
  const signature = signSnapshotApprovalCallback(options.secret, base);
  assert.match(signature, SNAPSHOT_APPROVAL_CALLBACK_SIGNATURE_PATTERN);
  assert.match(base.timestamp, SNAPSHOT_APPROVAL_CALLBACK_TIMESTAMP_PATTERN);
  const verify = (overrides: Partial<SnapshotApprovalCallbackVerificationInput> = {}): void => {
    verifySnapshotApprovalCallback(options, {
      ...base,
      signature,
      nowMs: BASE_MS,
      ...overrides,
    });
  };
  verify();
  verify({ nowMs: BASE_MS + options.maxSkewMs });
  verify({ nowMs: BASE_MS - options.maxSkewMs });
  const tampered: Array<Partial<SnapshotApprovalCallbackVerificationInput>> = [
    { action: 'reject' },
    { approvalId: 'a2' },
    { tenant: 'other' },
    { principal: 'lead@acme' },
    { reason: 'tampered' },
    { timestamp: String(BASE_MS + 1) },
    { signature: `sha256=${'0'.repeat(64)}` },
    { signature: signSnapshotApprovalCallback('other-secret-0001', base) },
  ];
  for (const override of tampered) {
    const error = expectSyncError(() => verify(override), 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID', 401);
    assert.match(error.message, /signature does not match/);
  }
  const expiredFuture = expectSyncError(
    () => verify({ nowMs: BASE_MS + options.maxSkewMs + 1 }),
    'E_SNAPSHOT_APPROVAL_CALLBACK_EXPIRED',
    401,
  );
  assert.match(expiredFuture.message, /outside the 5000 ms window/);
  assert.deepEqual(expiredFuture.context, {
    timestamp: base.timestamp,
    now: BASE_MS + options.maxSkewMs + 1,
    maxSkewMs: options.maxSkewMs,
  });
  expectSyncError(
    () => verify({ nowMs: BASE_MS - options.maxSkewMs - 1 }),
    'E_SNAPSHOT_APPROVAL_CALLBACK_EXPIRED',
    401,
  );
  const invalidTimestamps: Array<string | null> = [null, '', 'abc', '-1', '1.5', '1'.repeat(17)];
  for (const timestamp of invalidTimestamps) {
    expectSyncError(
      () => verify({ timestamp }),
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      401,
    );
  }
  const invalidSignatures: Array<string | null> = [
    null,
    '',
    'deadbeef',
    `sha256=${'A'.repeat(64)}`,
    `sha256=${'a'.repeat(63)}`,
    `md5=${'a'.repeat(64)}`,
  ];
  for (const badSignature of invalidSignatures) {
    expectSyncError(
      () => verify({ signature: badSignature }),
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      401,
    );
  }
  const noReason = { ...base, reason: null };
  verifySnapshotApprovalCallback(options, {
    ...noReason,
    signature: signSnapshotApprovalCallback(options.secret, noReason),
    nowMs: BASE_MS,
  });
});

test('parseSnapshotApprovalsOptions resolves callback rotation keys and nonce window', () => {
  const primarySecret = 'callback-primary-secret-01';
  const previousSecret = 'callback-previous-secret-1';
  const resolved = parseSnapshotApprovalsOptions({
    callback: {
      secret: primarySecret,
      keyId: 'primary-2026',
      previousKeys: [{ keyId: 'legacy-2025', secret: previousSecret }],
      nonceTtlMs: 60_000,
    },
  }).callback;
  assert.deepEqual(resolved, {
    secret: primarySecret,
    keyId: 'primary-2026',
    previousKeys: [{ keyId: 'legacy-2025', secret: previousSecret }],
    maxSkewMs: DEFAULT_SNAPSHOT_APPROVAL_CALLBACK_MAX_SKEW_MS,
    nonceTtlMs: 60_000,
  });
  assert.ok(Object.isFrozen(resolved));
  assert.ok(Object.isFrozen(resolved?.previousKeys));
  assert.ok(Object.isFrozen(resolved?.previousKeys[0]));
  assert.equal(
    parseSnapshotApprovalsOptions({
      callback: { secret: primarySecret, nonceTtlMs: MIN_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS },
    }).callback?.nonceTtlMs,
    MIN_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      callback: { secret: primarySecret, nonceTtlMs: MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS },
    }).callback?.nonceTtlMs,
    MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      callback: { secret: primarySecret, nonceTtlMs: null },
    }).callback?.nonceTtlMs,
    null,
  );
  const maxPrevious = Array.from(
    { length: MAX_SNAPSHOT_APPROVAL_CALLBACK_PREVIOUS_KEYS },
    (_, index) => ({ keyId: `old-${index}`, secret: `previous-secret-${String(index).padStart(2, '0')}` }),
  );
  assert.equal(
    parseSnapshotApprovalsOptions({ callback: { secret: primarySecret, previousKeys: maxPrevious } })
      .callback?.previousKeys.length,
    MAX_SNAPSHOT_APPROVAL_CALLBACK_PREVIOUS_KEYS,
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: primarySecret, keyId: 'bad key' },
      }),
    'snapshotApprovals.callback.keyId',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: primarySecret, keyId: 'k'.repeat(65) },
      }),
    'snapshotApprovals.callback.keyId',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: primarySecret, keyId: 7 as unknown as string },
      }),
    'snapshotApprovals.callback.keyId',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: primarySecret, previousKeys: 'old' as unknown as [] },
      }),
    'snapshotApprovals.callback.previousKeys',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          previousKeys: [...maxPrevious, { keyId: 'extra', secret: previousSecret }],
        },
      }),
    'snapshotApprovals.callback.previousKeys',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          previousKeys: ['old'] as unknown as [],
        },
      }),
    'snapshotApprovals.callback.previousKeys[0]',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          previousKeys: [{ keyId: 'old', secret: previousSecret, extra: true } as unknown as {
            keyId: string;
            secret: string;
          }],
        },
      }),
    'snapshotApprovals.callback.previousKeys[0]',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          previousKeys: [{ keyId: 'bad id', secret: previousSecret }],
        },
      }),
    'snapshotApprovals.callback.previousKeys[0].keyId',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          previousKeys: [{ keyId: 'same', secret: previousSecret }, { keyId: 'same', secret: previousSecret }],
        },
      }),
    'snapshotApprovals.callback.previousKeys[1].keyId',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          keyId: 'current',
          previousKeys: [{ keyId: 'current', secret: previousSecret }],
        },
      }),
    'snapshotApprovals.callback.previousKeys[0].keyId',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          previousKeys: [{ keyId: 'old', secret: 'short' }],
        },
      }),
    'snapshotApprovals.callback.previousKeys[0].secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          previousKeys: [{ keyId: 'old', secret: 's'.repeat(SNAPSHOT_APPROVAL_CALLBACK_SECRET_MAX_LENGTH + 1) }],
        },
      }),
    'snapshotApprovals.callback.previousKeys[0].secret',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          nonceTtlMs: MIN_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS - 1,
        },
      }),
    'snapshotApprovals.callback.nonceTtlMs',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: {
          secret: primarySecret,
          nonceTtlMs: MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_TTL_MS + 1,
        },
      }),
    'snapshotApprovals.callback.nonceTtlMs',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        callback: { secret: primarySecret, nonceTtlMs: 1_000.5 },
      }),
    'snapshotApprovals.callback.nonceTtlMs',
  );
});

test('SnapshotApprovalCallbackVerifier rotates keys and rejects replayed nonces', () => {
  const primarySecret = 'callback-primary-secret-01';
  const previousSecret = 'callback-previous-secret-1';
  const options: ResolvedSnapshotApprovalCallbackOptions = Object.freeze({
    secret: primarySecret,
    keyId: 'k2',
    previousKeys: Object.freeze([Object.freeze({ keyId: 'k1', secret: previousSecret })]),
    maxSkewMs: 5_000,
    nonceTtlMs: 1_000,
  });
  const verifier = new SnapshotApprovalCallbackVerifier(options);
  const policy = verifier.policy();
  assert.deepEqual(policy, {
    enabled: true,
    maxSkewMs: 5_000,
    keyId: 'k2',
    previousKeyIds: ['k1'],
    nonceTtlMs: 1_000,
  });
  assert.ok(Object.isFrozen(policy));
  assert.ok(Object.isFrozen(policy.previousKeyIds));

  const base = {
    action: 'approve' as const,
    approvalId: 'a1',
    tenant: 'acme',
    principal: 'ops@acme',
    reason: 'checked',
    timestamp: String(BASE_MS),
  };
  const signed = (
    secret: string,
    keyId: string | null,
    nonce: string | null,
  ): { keyId: string | null; nonce: string | null; signature: string } => ({
    keyId,
    nonce,
    signature: signSnapshotApprovalCallback(secret, { ...base, keyId, nonce }),
  });
  const legacy = signed(previousSecret, 'k1', 'nonce-00000001');
  verifier.verify({ ...base, ...legacy, nowMs: BASE_MS });
  const replay = expectSyncError(
    () => verifier.verify({ ...base, ...legacy, nowMs: BASE_MS + 1 }),
    'E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED',
    409,
  );
  assert.match(replay.message, /nonce nonce-00000001 was already used/);
  assert.deepEqual(replay.context, { nonce: 'nonce-00000001', keyId: 'k1' });

  // Same nonce under another key id is tracked separately.
  const primary = signed(primarySecret, 'k2', 'nonce-00000001');
  verifier.verify({ ...base, ...primary, nowMs: BASE_MS + 2 });

  // Nonce entries expire after their window; a fresh timestamp may reuse them.
  const later = BASE_MS + 1_001;
  verifier.verify({
    ...base,
    timestamp: String(later),
    signature: signSnapshotApprovalCallback(previousSecret, {
      ...base,
      timestamp: String(later),
      keyId: 'k1',
      nonce: 'nonce-00000001',
    }),
    keyId: 'k1',
    nonce: 'nonce-00000001',
    nowMs: later,
  });

  expectSyncError(
    () =>
      verifier.verify({
        ...base,
        signature: signSnapshotApprovalCallback(primarySecret, { ...base, nonce: null }),
        nonce: null,
        nowMs: BASE_MS,
      }),
    'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
    401,
  );
  const unknownKey = signed(previousSecret, 'k9', 'nonce-00000002');
  const unknownError = expectSyncError(
    () => verifier.verify({ ...base, ...unknownKey, nowMs: BASE_MS }),
    'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
    401,
  );
  assert.match(unknownError.message, /key id k9 is not recognised/);
  assert.deepEqual(unknownError.context, { keyId: 'k9' });
  for (const keyId of ['bad key', 'k'.repeat(65)]) {
    const malformedKey = signed(previousSecret, keyId, 'nonce-00000003');
    const malformedKeyError = expectSyncError(
      () => verifier.verify({ ...base, ...malformedKey, nowMs: BASE_MS }),
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      401,
    );
    assert.match(malformedKeyError.message, /malformed x-nova-callback-key-id/);
  }
  for (const nonce of ['short', 'bad nonce!', 'n'.repeat(129)]) {
    const malformedNonce = signed(primarySecret, 'k2', nonce);
    const malformedNonceError = expectSyncError(
      () => verifier.verify({ ...base, ...malformedNonce, nowMs: BASE_MS }),
      'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
      401,
    );
    assert.match(malformedNonceError.message, /malformed x-nova-callback-nonce/);
  }
  // A signature computed without the key id or nonce does not match headers that carry them.
  const unsignedKey = {
    keyId: 'k2',
    nonce: 'nonce-00000004',
    signature: signSnapshotApprovalCallback(primarySecret, base),
  };
  const mismatch = expectSyncError(
    () => verifier.verify({ ...base, ...unsignedKey, nowMs: BASE_MS }),
    'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
    401,
  );
  assert.match(mismatch.message, /signature does not match/);

  // Without nonce protection, a malformed nonce is still rejected when supplied.
  const open = new SnapshotApprovalCallbackVerifier({
    secret: primarySecret,
    keyId: null,
    previousKeys: [],
    maxSkewMs: 5_000,
    nonceTtlMs: null,
  });
  open.verify({
    ...base,
    keyId: null,
    nonce: null,
    signature: signSnapshotApprovalCallback(primarySecret, base),
    nowMs: BASE_MS,
  });
  expectSyncError(
    () =>
      open.verify({
        ...base,
        keyId: null,
        nonce: 'short',
        signature: signSnapshotApprovalCallback(primarySecret, { ...base, nonce: 'short' }),
        nowMs: BASE_MS,
      }),
    'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID',
    401,
  );

  // The cache is bounded: the earliest-expiring entry is evicted at capacity.
  const bounded = new SnapshotApprovalCallbackVerifier({
    secret: primarySecret,
    keyId: null,
    previousKeys: [],
    maxSkewMs: 86_400_000,
    nonceTtlMs: 86_400_000,
  });
  for (let index = 0; index <= MAX_SNAPSHOT_APPROVAL_CALLBACK_NONCE_CACHE; index += 1) {
    const nonce = `nonce-${String(index).padStart(8, '0')}`;
    bounded.verify({
      ...base,
      keyId: null,
      nonce,
      signature: signSnapshotApprovalCallback(primarySecret, { ...base, nonce }),
      nowMs: BASE_MS,
    });
  }
  bounded.verify({
    ...base,
    keyId: null,
    nonce: 'nonce-00000000',
    signature: signSnapshotApprovalCallback(primarySecret, { ...base, nonce: 'nonce-00000000' }),
    nowMs: BASE_MS,
  });
  const replayedWithoutKeyId = expectSyncError(
    () =>
      bounded.verify({
        ...base,
        keyId: null,
        nonce: 'nonce-00000002',
        signature: signSnapshotApprovalCallback(primarySecret, { ...base, nonce: 'nonce-00000002' }),
        nowMs: BASE_MS,
      }),
    'E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED',
    409,
  );
  assert.deepEqual(replayedWithoutKeyId.context, { nonce: 'nonce-00000002' });
});
