import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS,
  DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS,
  MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS,
  MIN_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS,
  SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
  buildSnapshotApprovalWebhookPayload,
  parseSnapshotApprovalsOptions,
  type ResolvedSnapshotApprovalNotifyOptions,
  type ResolvedSnapshotApprovalOutboxOptions,
  type SnapshotApprovalNotifyEvent,
  type SnapshotApprovalRecord,
} from '../src/http/storage-snapshot-approvals.ts';
import {
  EMPTY_SNAPSHOT_APPROVAL_OUTBOX_METRICS,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES,
  SNAPSHOT_APPROVAL_OUTBOX_BODY_MAX_LENGTH,
  SNAPSHOT_APPROVAL_OUTBOX_ERROR_MAX_LENGTH,
  SNAPSHOT_APPROVAL_OUTBOX_FILE,
  SNAPSHOT_APPROVAL_OUTBOX_SCHEMA,
  SnapshotApprovalOutbox,
  attemptSnapshotApprovalDelivery,
  deliverSnapshotApprovalEvent,
  deliverSnapshotApprovalEventToEndpoints,
  enqueueSnapshotApprovalEventToEndpoints,
  flushDueSnapshotApprovalOutbox,
  flushSnapshotApprovalOutbox,
  replaySnapshotApprovalOutboxDelivery,
  sendSnapshotApprovalWebhook,
  type SnapshotApprovalOutboxAttemptInput,
  type SnapshotApprovalOutboxEnqueueInput,
  type SnapshotApprovalOutboxEntry,
} from '../src/http/storage-snapshot-approval-outbox.ts';

const BASE_MS = Date.parse('2026-12-29T00:00:00.000Z');
const BASE_ISO = new Date(BASE_MS).toISOString();
const DIGEST = 'a'.repeat(64);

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

async function expectAsyncError(
  fn: () => Promise<unknown>,
  code: string,
  status?: number,
): Promise<NovaError> {
  try {
    await fn();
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

function enqueueInput(
  overrides: Partial<SnapshotApprovalOutboxEnqueueInput> = {},
): SnapshotApprovalOutboxEnqueueInput {
  return {
    tenant: 'acme',
    approvalId: 'a1',
    event: 'requested',
    digest: DIGEST,
    body: '{"schema":1}',
    ...overrides,
  };
}

const POLICY: ResolvedSnapshotApprovalOutboxOptions = Object.freeze({
  maxAttempts: 3,
  retryBaseMs: 1_000,
  retryMaxDelayMs: 5_000,
  autoFlushMs: null,
  retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
});

function attemptInput(
  overrides: Partial<SnapshotApprovalOutboxAttemptInput> = {},
): SnapshotApprovalOutboxAttemptInput {
  return {
    tenant: 'acme',
    deliveryId: 'd1',
    ok: true,
    status: 200,
    error: null,
    policy: POLICY,
    ...overrides,
  };
}

function makeRecord(overrides: Partial<SnapshotApprovalRecord> = {}): SnapshotApprovalRecord {
  return Object.freeze({
    approvalId: 'a1',
    tenant: 'acme',
    operation: 'restore',
    snapshotId: 's1',
    targetLsn: null,
    requestDigest: DIGEST,
    requestedBy: 'root@platform',
    state: 'pending',
    createdAt: BASE_ISO,
    expiresAt: iso(86_400_000),
    decidedAt: null,
    decidedBy: null,
    reason: null,
    error: null,
    result: null,
    requiredApprovals: 1,
    votes: Object.freeze([]),
    remindedAt: null,
    ...overrides,
  });
}

function validEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deliveryId: 'd1',
    tenant: 'acme',
    approvalId: 'a1',
    endpointId: 'default',
    event: 'requested',
    digest: DIGEST,
    body: '{"schema":1}',
    state: 'pending',
    attempts: 0,
    createdAt: BASE_ISO,
    nextAttemptAt: BASE_ISO,
    lastAttemptAt: null,
    lastStatus: null,
    lastError: null,
    deliveredAt: null,
    priority: 'normal',
    expiresAt: null,
    expiredAt: null,
    ...overrides,
  };
}

function validDoc(
  entries: unknown[] = [validEntry()],
  nextSequence = 2,
  breakers: unknown[] = [],
): Record<string, unknown> {
  return { schema: SNAPSHOT_APPROVAL_OUTBOX_SCHEMA, nextSequence, entries, breakers };
}

interface WebhookRecord {
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

interface TestWebhook {
  readonly url: string;
  readonly received: WebhookRecord[];
  setStatus(status: number): void;
  close(): Promise<void>;
}

async function startWebhook(status = 200): Promise<TestWebhook> {
  const received: WebhookRecord[] = [];
  let current = status;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(current).end(current === 200 ? 'ok' : 'failed');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${String(address.port)}/webhook`,
    received,
    setStatus(next: number): void {
      current = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test('parseSnapshotApprovalsOptions validates the outbox policy matrix', () => {
  const defaults = parseSnapshotApprovalsOptions(undefined);
  assert.equal(defaults.outbox, null);
  assert.equal(parseSnapshotApprovalsOptions({}).outbox, null);
  assert.equal(
    parseSnapshotApprovalsOptions({ notify: { url: 'http://127.0.0.1:1/hook' } }).outbox,
    null,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: null,
    }).outbox,
    null,
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ outbox: {} }),
    'snapshotApprovals.outbox',
  );
  expectConfigError(
    () => parseSnapshotApprovalsOptions({ notify: { url: 'http://127.0.0.1:1/hook' }, outbox: [] }),
    'snapshotApprovals.outbox',
  );
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:1/hook' },
        outbox: { extra: true },
      }),
    'snapshotApprovals.outbox',
  );
  const resolved = parseSnapshotApprovalsOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
    outbox: {},
  }).outbox;
  assert.deepEqual(resolved, {
    maxAttempts: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS,
    retryBaseMs: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS,
    retryMaxDelayMs: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS,
    autoFlushMs: null,
    retryJitterPercent: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  });
  const explicit = parseSnapshotApprovalsOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
    outbox: {
      maxAttempts: 10,
      retryBaseMs: 500,
      retryMaxDelayMs: 10_000,
      autoFlushMs: 250,
      retryJitterPercent: 25, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
    },
  }).outbox;
  assert.deepEqual(explicit, {
    maxAttempts: 10,
    retryBaseMs: 500,
    retryMaxDelayMs: 10_000,
    autoFlushMs: 250,
    retryJitterPercent: 25, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  });
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { autoFlushMs: null },
    }).outbox?.autoFlushMs,
    null,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { autoFlushMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS },
    }).outbox?.autoFlushMs,
    MIN_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { autoFlushMs: MAX_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS },
    }).outbox?.autoFlushMs,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS,
  );
  for (const autoFlushMs of [
    MIN_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS - 1,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_AUTO_FLUSH_MS + 1,
    'x',
    1.5,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { autoFlushMs },
        }),
      'snapshotApprovals.outbox.autoFlushMs',
    );
  }
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { retryJitterPercent: MIN_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000 },
    }).outbox?.retryJitterPercent,
    MIN_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { retryJitterPercent: MAX_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000 },
    }).outbox?.retryJitterPercent,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT,
  );
  for (const retryJitterPercent of [
    MIN_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT - 1,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_JITTER_PERCENT + 1,
    'x',
    1.5,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { retryJitterPercent },
        }),
      'snapshotApprovals.outbox.retryJitterPercent',
    );
  }
  for (const maxAttempts of [
    0,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS + 1,
    'x',
    1.5,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { maxAttempts },
        }),
      'snapshotApprovals.outbox.maxAttempts',
    );
  }
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { maxAttempts: MIN_SNAPSHOT_APPROVAL_OUTBOX_MAX_ATTEMPTS },
    }).outbox?.maxAttempts,
    1,
  );
  for (const retryBaseMs of [
    MIN_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS - 1,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_BASE_MS + 1,
    'x',
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { retryBaseMs },
        }),
      'snapshotApprovals.outbox.retryBaseMs',
    );
  }
  for (const retryMaxDelayMs of [999, MAX_SNAPSHOT_APPROVAL_OUTBOX_RETRY_MAX_DELAY_MS + 1, 'x']) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { retryBaseMs: 1_000, retryMaxDelayMs },
        }),
      'snapshotApprovals.outbox.retryMaxDelayMs',
    );
  }
  const lowBreaker = parseSnapshotApprovalsOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
    outbox: {
      breakerFailureThreshold: MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD,
      breakerCooldownMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS,
    },
  }).outbox;
  assert.equal(
    lowBreaker?.breakerFailureThreshold,
    MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD,
  );
  assert.equal(lowBreaker?.breakerCooldownMs, MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS);
  const highBreaker = parseSnapshotApprovalsOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
    outbox: {
      breakerFailureThreshold: MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD,
      breakerCooldownMs: MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS,
    },
  }).outbox;
  assert.equal(
    highBreaker?.breakerFailureThreshold,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD,
  );
  assert.equal(highBreaker?.breakerCooldownMs, MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS);
  for (const breakerFailureThreshold of [
    MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD - 1,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_THRESHOLD + 1,
    'x',
    1.5,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { breakerFailureThreshold },
        }),
      'snapshotApprovals.outbox.breakerFailureThreshold',
    );
  }
  for (const breakerCooldownMs of [
    MIN_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS - 1,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_BREAKER_COOLDOWN_MS + 1,
    'x',
    1.5,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { breakerCooldownMs },
        }),
      'snapshotApprovals.outbox.breakerCooldownMs',
    );
  }
  const lowLease = parseSnapshotApprovalsOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
    outbox: { claimLeaseMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS },
  }).outbox;
  assert.equal(lowLease?.claimLeaseMs, MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS);
  const highLease = parseSnapshotApprovalsOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
    outbox: { claimLeaseMs: MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS },
  }).outbox;
  assert.equal(highLease?.claimLeaseMs, MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS);
  assert.equal(DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS, 60_000);
  for (const claimLeaseMs of [
    MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS - 1,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS + 1,
    'x',
    1.5,
    null,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { claimLeaseMs },
        }),
      'snapshotApprovals.outbox.claimLeaseMs',
    );
  }
});

test('SnapshotApprovalOutbox persists deliveries and reloads them', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-'));
  try {
    const file = join(root, SNAPSHOT_APPROVAL_OUTBOX_FILE);
    const memory = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
    assert.equal(memory.enqueue(enqueueInput()).deliveryId, 'd1');
    assert.equal(memory.get('acme', 'd1')?.state, 'pending');
    const wallClock = new SnapshotApprovalOutbox();
    assert.ok(Date.parse(wallClock.enqueue(enqueueInput()).createdAt) > 0);

    const catalog = new SnapshotApprovalOutbox({ file, nowMs: () => BASE_MS });
    const first = catalog.enqueue(enqueueInput());
    assert.equal(first.deliveryId, 'd1');
    assert.equal(first.createdAt, BASE_ISO);
    assert.equal(first.nextAttemptAt, BASE_ISO);
    assert.equal(first.state, 'pending');
    assert.equal(first.attempts, 0);
    assert.equal(first.lastAttemptAt, null);
    assert.equal(first.lastStatus, null);
    assert.equal(first.lastError, null);
    assert.equal(first.deliveredAt, null);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(stored['schema'], SNAPSHOT_APPROVAL_OUTBOX_SCHEMA);
    assert.equal(stored['nextSequence'], 2);
    const second = catalog.enqueue(enqueueInput({ tenant: 'other', event: 'voted' }));
    assert.equal(second.deliveryId, 'd2');
    assert.equal(catalog.get('acme', 'd2'), null);
    assert.equal(catalog.get('other', 'd2')?.event, 'voted');
    assert.equal(catalog.get('acme', 'x1'), null);
    assert.equal(catalog.get('acme', 'd9'), null);

    const reloaded = new SnapshotApprovalOutbox({ file, nowMs: () => BASE_MS });
    assert.equal(reloaded.get('acme', 'd1')?.event, 'requested');
    assert.equal(reloaded.get('other', 'd2')?.event, 'voted');
    assert.equal(reloaded.enqueue(enqueueInput()).deliveryId, 'd3');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalOutbox validates enqueue inputs and clock values', () => {
  const catalog = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
  expectSyncError(() => catalog.enqueue(enqueueInput({ tenant: '' })), 'E_VALIDATION_FAILED', 400);
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ tenant: 5 as unknown as string })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ tenant: 't'.repeat(65) })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ approvalId: 'b1' })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ approvalId: 7 as unknown as string })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ event: 'unknown' as SnapshotApprovalNotifyEvent })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ event: 5 as unknown as SnapshotApprovalNotifyEvent })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ digest: 'xyz' })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ digest: 5 as unknown as string })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(() => catalog.enqueue(enqueueInput({ body: '' })), 'E_VALIDATION_FAILED');
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ body: 'x'.repeat(SNAPSHOT_APPROVAL_OUTBOX_BODY_MAX_LENGTH + 1) })),
    'E_VALIDATION_FAILED',
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ endpointId: 'Ops' })),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(
    () => catalog.enqueue(enqueueInput({ endpointId: 5 as unknown as string })),
    'E_VALIDATION_FAILED',
    400,
  );
  assert.equal(catalog.page('acme').deliveries.length, 0);
  const brokenClock = new SnapshotApprovalOutbox({ nowMs: () => Number.NaN });
  expectSyncError(() => brokenClock.enqueue(enqueueInput()), 'E_VALIDATION_FAILED', 400);
});

test('SnapshotApprovalOutbox pages and filters deliveries per tenant', () => {
  let clockMs = BASE_MS;
  const catalog = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
  for (let index = 0; index < 5; index += 1) {
    catalog.enqueue(enqueueInput({ tenant: index < 4 ? 'acme' : 'other', approvalId: `a${index + 1}` }));
  }
  catalog.recordAttempt(attemptInput()); // d1 delivered
  catalog.recordAttempt(attemptInput({ deliveryId: 'd2', ok: false, status: 500, error: 'HTTP 500', policy: { maxAttempts: 1, retryBaseMs: 1_000, retryMaxDelayMs: 5_000, autoFlushMs: null, retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES } })); // d2 dead
  const all = catalog.page('acme');
  assert.deepEqual(all.deliveries.map((entry) => entry.deliveryId), ['d1', 'd2', 'd3', 'd4']);
  assert.equal(all.nextBefore, null);
  assert.deepEqual(catalog.page('acme', { state: 'delivered' }).deliveries.map((entry) => entry.deliveryId), ['d1']);
  assert.deepEqual(catalog.page('acme', { state: 'dead' }).deliveries.map((entry) => entry.deliveryId), ['d2']);
  assert.deepEqual(catalog.page('acme', { state: 'pending' }).deliveries.map((entry) => entry.deliveryId), ['d3', 'd4']);
  const limited = catalog.page('acme', { limit: 2 });
  assert.deepEqual(limited.deliveries.map((entry) => entry.deliveryId), ['d3', 'd4']);
  assert.equal(limited.nextBefore, 'd3');
  const older = catalog.page('acme', { limit: 2, before: 'd3' });
  assert.deepEqual(older.deliveries.map((entry) => entry.deliveryId), ['d1', 'd2']);
  assert.equal(older.nextBefore, null);
  assert.deepEqual(catalog.page('acme', { limit: 1, before: 'd4' }).deliveries.map((entry) => entry.deliveryId), ['d3']);
  assert.deepEqual(catalog.page('other').deliveries.map((entry) => entry.deliveryId), ['d5']);
  assert.equal(catalog.page('other', { limit: 1 }).nextBefore, null);

  expectSyncError(() => catalog.page(''), 'E_VALIDATION_FAILED', 400);
  expectSyncError(() => catalog.page('acme', { state: 'bogus' as 'all' }), 'E_VALIDATION_FAILED');
  expectSyncError(() => catalog.page('acme', { limit: 0 }), 'E_VALIDATION_FAILED');
  expectSyncError(() => catalog.page('acme', { limit: 257 }), 'E_VALIDATION_FAILED');
  expectSyncError(() => catalog.page('acme', { before: 'x1' }), 'E_VALIDATION_FAILED');

  const due = catalog.due('acme');
  assert.deepEqual(due.map((entry) => entry.deliveryId), ['d3', 'd4']);
  clockMs = BASE_MS + 1_000;
  catalog.recordAttempt(attemptInput({ deliveryId: 'd3', ok: false, status: 503, error: null }));
  assert.equal(catalog.get('acme', 'd3')?.nextAttemptAt, iso(1_000 + POLICY.retryBaseMs));
  assert.equal(catalog.get('acme', 'd3')?.attempts, 1);
  assert.equal(catalog.get('acme', 'd3')?.lastAttemptAt, iso(1_000));
  assert.equal(catalog.get('acme', 'd3')?.lastStatus, 503);
  assert.equal(catalog.get('acme', 'd3')?.lastError, 'HTTP 503');
  assert.deepEqual(catalog.due('acme').map((entry) => entry.deliveryId), ['d4']);
  clockMs = BASE_MS + 1_000 + POLICY.retryBaseMs;
  assert.deepEqual(catalog.due('acme').map((entry) => entry.deliveryId), ['d3', 'd4']);
  expectSyncError(() => catalog.due(''), 'E_VALIDATION_FAILED', 400);
});

test('SnapshotApprovalOutbox escalates retries with exponential backoff and dead letters', () => {
  let clockMs = BASE_MS;
  const catalog = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
  catalog.enqueue(enqueueInput());
  const policy: ResolvedSnapshotApprovalOutboxOptions = {
    maxAttempts: 4,
    retryBaseMs: 100,
    retryMaxDelayMs: 250,
    autoFlushMs: null,
    retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  };
  const first = catalog.recordAttempt(
    attemptInput({ ok: false, status: 500, error: null, policy }),
  );
  assert.equal(first.state, 'pending');
  assert.equal(first.attempts, 1);
  assert.equal(first.nextAttemptAt, iso(100));
  assert.equal(first.lastError, 'HTTP 500');
  clockMs = BASE_MS + 100;
  const second = catalog.recordAttempt(
    attemptInput({ ok: false, status: null, error: 'socket hang up', policy }),
  );
  assert.equal(second.attempts, 2);
  assert.equal(second.nextAttemptAt, iso(100 + 200));
  assert.equal(second.lastStatus, null);
  assert.equal(second.lastError, 'socket hang up');
  clockMs = BASE_MS + 300;
  const third = catalog.recordAttempt(
    attemptInput({ ok: false, status: 503, error: 'x'.repeat(SNAPSHOT_APPROVAL_OUTBOX_ERROR_MAX_LENGTH + 50), policy }),
  );
  assert.equal(third.state, 'pending');
  assert.equal(third.attempts, 3);
  assert.equal(third.nextAttemptAt, iso(300 + 250));
  assert.equal(third.lastError?.length, SNAPSHOT_APPROVAL_OUTBOX_ERROR_MAX_LENGTH);
  clockMs = BASE_MS + 550;
  const dead = catalog.recordAttempt(
    attemptInput({ ok: false, status: 502, error: 'bad gateway', policy }),
  );
  assert.equal(dead.state, 'dead');
  assert.equal(dead.attempts, 4);
  assert.equal(dead.nextAttemptAt, null);
  assert.equal(dead.deliveredAt, null);
  assert.equal(dead.lastError, 'bad gateway');
  expectSyncError(
    () => catalog.recordAttempt(attemptInput({ policy })),
    'E_SNAPSHOT_APPROVAL_OUTBOX_STATE',
    409,
  );

  catalog.enqueue(enqueueInput());
  const delivered = catalog.recordAttempt(attemptInput({ deliveryId: 'd2', ok: true, status: 204 }));
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.attempts, 1);
  assert.equal(delivered.deliveredAt, iso(550));
  assert.equal(delivered.nextAttemptAt, null);
  assert.equal(delivered.lastError, null);
  assert.equal(delivered.lastStatus, 204);
  expectSyncError(
    () => catalog.recordAttempt(attemptInput({ deliveryId: 'd2' })),
    'E_SNAPSHOT_APPROVAL_OUTBOX_STATE',
  );

  catalog.enqueue(enqueueInput());
  const defaultMessage = catalog.recordAttempt(
    attemptInput({ deliveryId: 'd3', ok: false, status: null, error: '', policy }),
  );
  assert.equal(defaultMessage.lastError, 'delivery failed');
  expectSyncError(
    () => catalog.recordAttempt(attemptInput({ deliveryId: 'd3', status: 99 })),
    'E_VALIDATION_FAILED',
    400,
  );
  expectSyncError(() => catalog.recordAttempt(attemptInput({ tenant: '' })), 'E_VALIDATION_FAILED');
  expectSyncError(() => catalog.recordAttempt(attemptInput({ deliveryId: 'x1' })), 'E_VALIDATION_FAILED');
  expectSyncError(
    () => catalog.recordAttempt(attemptInput({ deliveryId: 'd9' })),
    'E_NOT_FOUND',
    404,
  );
  expectSyncError(
    () => catalog.recordAttempt(attemptInput({ tenant: 'other', deliveryId: 'd3' })),
    'E_NOT_FOUND',
  );
  const wrongClock = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
  wrongClock.enqueue(enqueueInput());
  let calls = 0;
  const flaky = new SnapshotApprovalOutbox({
    nowMs: () => {
      calls += 1;
      return calls === 1 ? BASE_MS : Number.NaN;
    },
  });
  flaky.enqueue(enqueueInput());
  expectSyncError(() => flaky.recordAttempt(attemptInput()), 'E_VALIDATION_FAILED');
});

test('SnapshotApprovalOutbox replays settled deliveries and rolls back write failures', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-replay-'));
  try {
    const file = join(root, SNAPSHOT_APPROVAL_OUTBOX_FILE);
    let clockMs = BASE_MS;
    const catalog = new SnapshotApprovalOutbox({ file, nowMs: () => clockMs });
    catalog.enqueue(enqueueInput());
    catalog.recordAttempt(
      attemptInput({
        ok: false,
        status: 500,
        error: 'HTTP 500',
        policy: { maxAttempts: 1, retryBaseMs: 1_000, retryMaxDelayMs: 5_000, autoFlushMs: null, retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES },
      }),
    );
    assert.equal(catalog.get('acme', 'd1')?.state, 'dead');
    catalog.enqueue(enqueueInput());
    catalog.recordAttempt(attemptInput({ deliveryId: 'd2', ok: true, status: 200 }));
    clockMs = BASE_MS + 5_000;
    const replayedDead = catalog.replay('acme', 'd1');
    assert.equal(replayedDead.state, 'pending');
    assert.equal(replayedDead.attempts, 0);
    assert.equal(replayedDead.nextAttemptAt, iso(5_000));
    assert.equal(replayedDead.lastAttemptAt, null);
    assert.equal(replayedDead.lastStatus, null);
    assert.equal(replayedDead.lastError, null);
    assert.equal(replayedDead.deliveredAt, null);
    const replayedDelivered = catalog.replay('acme', 'd2');
    assert.equal(replayedDelivered.state, 'pending');
    assert.equal(replayedDelivered.deliveredAt, null);
    expectSyncError(() => catalog.replay('acme', 'd1'), 'E_SNAPSHOT_APPROVAL_OUTBOX_STATE', 409);
    expectSyncError(() => catalog.replay('', 'd1'), 'E_VALIDATION_FAILED', 400);
    expectSyncError(() => catalog.replay('acme', 'x1'), 'E_VALIDATION_FAILED', 400);
    expectSyncError(() => catalog.replay('acme', 'd9'), 'E_NOT_FOUND', 404);
    expectSyncError(() => catalog.replay('other', 'd1'), 'E_NOT_FOUND', 404);

    // Persist failures roll every mutation back.
    catalog.enqueue(enqueueInput());
    catalog.enqueue(enqueueInput());
    catalog.recordAttempt(attemptInput({ deliveryId: 'd3', ok: true, status: 200 }));
    assert.equal(catalog.get('acme', 'd3')?.state, 'delivered');
    assert.equal(catalog.get('acme', 'd4')?.state, 'pending');
    assert.ok(readFileSync(file, 'utf8').length > 0);
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () => catalog.enqueue(enqueueInput()),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
      500,
    );
    expectSyncError(
      () => catalog.recordAttempt(attemptInput({ deliveryId: 'd4' })),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
    );
    expectSyncError(() => catalog.replay('acme', 'd3'), 'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED');
    assert.equal(catalog.get('acme', 'd3')?.state, 'delivered');
    assert.equal(catalog.get('acme', 'd4')?.state, 'pending');
    assert.equal(catalog.get('acme', 'd5'), null);

    const inMemory = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
    inMemory.enqueue(enqueueInput());
    inMemory.recordAttempt(attemptInput());
    assert.equal(inMemory.replay('acme', 'd1').state, 'pending');
    let replayClockMs = BASE_MS;
    const brokenReplayClock = new SnapshotApprovalOutbox({ nowMs: () => replayClockMs });
    brokenReplayClock.enqueue(enqueueInput());
    brokenReplayClock.recordAttempt(attemptInput());
    replayClockMs = Number.NaN;
    expectSyncError(() => brokenReplayClock.replay('acme', 'd1'), 'E_VALIDATION_FAILED');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalOutbox evicts the oldest entry at capacity and restores it on rollback', () => {
  const catalog = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
  for (let index = 0; index < MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES; index += 1) {
    catalog.enqueue(enqueueInput({ approvalId: `a${index + 1}` }));
  }
  assert.equal(catalog.page('acme').deliveries.length, MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES);
  catalog.enqueue(enqueueInput({ approvalId: 'a999' }));
  assert.equal(catalog.get('acme', 'd1'), null);
  assert.equal(catalog.get('acme', 'd257')?.approvalId, 'a999');
  assert.equal(catalog.page('acme').deliveries.length, MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES);

  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-cap-'));
  try {
    const file = join(root, SNAPSHOT_APPROVAL_OUTBOX_FILE);
    const persisted = new SnapshotApprovalOutbox({ file, nowMs: () => BASE_MS });
    for (let index = 0; index < MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES; index += 1) {
      persisted.enqueue(enqueueInput({ approvalId: `a${index + 1}` }));
    }
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () => persisted.enqueue(enqueueInput({ approvalId: 'a999' })),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
    );
    assert.equal(persisted.get('acme', 'd1')?.approvalId, 'a1');
    assert.equal(persisted.get('acme', 'd257'), null);
    assert.equal(persisted.page('acme').deliveries.length, MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalOutbox rejects corrupt documents and unreadable files', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-corrupt-'));
  try {
    const file = join(root, SNAPSHOT_APPROVAL_OUTBOX_FILE);
    const validDelivered = validDoc([
      validEntry({
        state: 'delivered',
        attempts: 1,
        nextAttemptAt: null,
        lastAttemptAt: BASE_ISO,
        lastStatus: 200,
        deliveredAt: BASE_ISO,
      }),
    ]);
    const validDead = validDoc([
      validEntry({
        state: 'dead',
        attempts: 2,
        nextAttemptAt: null,
        lastAttemptAt: BASE_ISO,
        lastStatus: 502,
        lastError: 'HTTP 502',
      }),
    ]);
    writeFileSync(file, JSON.stringify(validDelivered));
    const delivered = new SnapshotApprovalOutbox({ file });
    assert.equal(delivered.get('acme', 'd1')?.state, 'delivered');
    assert.equal(delivered.get('acme', 'd1')?.deliveredAt, BASE_ISO);
    writeFileSync(file, JSON.stringify(validDead));
    const dead = new SnapshotApprovalOutbox({ file });
    assert.equal(dead.get('acme', 'd1')?.state, 'dead');
    assert.equal(dead.get('acme', 'd1')?.lastError, 'HTTP 502');
    writeFileSync(file, JSON.stringify(validDoc([])));
    assert.equal(new SnapshotApprovalOutbox({ file }).page('acme').deliveries.length, 0);

    const cases: [string, unknown][] = [
      ['not json', '{'],
      ['array document', []],
      ['unknown document field', { ...validDoc(), extra: true }],
      ['missing schema', { nextSequence: 2, entries: [] }],
      ['missing nextSequence', { schema: 1, entries: [] }],
      ['missing entries', { schema: 1, nextSequence: 2 }],
      ['unsupported schema', { schema: 3, nextSequence: 2, entries: [] }],
      ['zero nextSequence', { schema: 1, nextSequence: 0, entries: [] }],
      ['string nextSequence', { schema: 1, nextSequence: '2', entries: [] }],
      ['entries not array', { schema: 1, nextSequence: 2, entries: {} }],
      [
        'too many entries',
        {
          schema: 1,
          nextSequence: MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES + 2,
          entries: Array.from({ length: MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES + 1 }, (_, index) =>
            validEntry({ deliveryId: `d${index + 1}` }),
          ),
        },
      ],
      ['entry not object', validDoc([null])],
      ['entry unknown field', validDoc([{ ...validEntry(), extra: true }])],
      ['entry missing field', validDoc([{ ...validEntry(), body: undefined }])],
      ['entry missing promoted field', (({ body: _body, ...rest }) => validDoc([rest]))(validEntry())],
      ['bad deliveryId', validDoc([validEntry({ deliveryId: 'x1' })])],
      ['non-string deliveryId', validDoc([validEntry({ deliveryId: 5 })])],
      ['bad tenant', validDoc([validEntry({ tenant: '' })])],
      ['non-string tenant', validDoc([validEntry({ tenant: 5 })])],
      ['bad approvalId', validDoc([validEntry({ approvalId: 'b1' })])],
      ['non-string approvalId', validDoc([validEntry({ approvalId: 5 })])],
      ['bad event', validDoc([validEntry({ event: 'bogus' })])],
      ['non-string event', validDoc([validEntry({ event: 5 })])],
      ['bad digest', validDoc([validEntry({ digest: 'xyz' })])],
      ['non-string digest', validDoc([validEntry({ digest: 5 })])],
      ['empty body', validDoc([validEntry({ body: '' })])],
      [
        'oversized body',
        validDoc([validEntry({ body: 'x'.repeat(SNAPSHOT_APPROVAL_OUTBOX_BODY_MAX_LENGTH + 1) })]),
      ],
      ['bad state', validDoc([validEntry({ state: 'queued' })])],
      ['negative attempts', validDoc([validEntry({ attempts: -1 })])],
      ['overflow attempts', validDoc([validEntry({ attempts: 11 })])],
      ['non-integer attempts', validDoc([validEntry({ attempts: 1.5 })])],
      ['bad createdAt', validDoc([validEntry({ createdAt: 'yesterday' })])],
      ['bad nextAttemptAt', validDoc([validEntry({ nextAttemptAt: 'later' })])],
      ['bad lastAttemptAt', validDoc([validEntry({ lastAttemptAt: 'later' })])],
      ['bad lastStatus low', validDoc([validEntry({ lastStatus: 99 })])],
      ['bad lastStatus high', validDoc([validEntry({ lastStatus: 600 })])],
      ['non-integer lastStatus', validDoc([validEntry({ lastStatus: 200.5 })])],
      ['empty lastError', validDoc([validEntry({ lastError: '' })])],
      [
        'oversized lastError',
        validDoc([validEntry({ lastError: 'x'.repeat(SNAPSHOT_APPROVAL_OUTBOX_ERROR_MAX_LENGTH + 1) })]),
      ],
      ['bad deliveredAt', validDoc([validEntry({ deliveredAt: 'never' })])],
      ['pending without nextAttemptAt', validDoc([validEntry({ nextAttemptAt: null })])],
      [
        'pending nextAttemptAt before createdAt',
        validDoc([validEntry({ nextAttemptAt: iso(-1) })]),
      ],
      ['pending with deliveredAt', validDoc([validEntry({ deliveredAt: BASE_ISO })])],
      [
        'delivered without deliveredAt',
        validDoc([validEntry({ state: 'delivered', attempts: 1, nextAttemptAt: null })]),
      ],
      [
        'delivered with nextAttemptAt',
        validDoc([
          validEntry({
            state: 'delivered',
            attempts: 1,
            deliveredAt: BASE_ISO,
            nextAttemptAt: BASE_ISO,
          }),
        ]),
      ],
      [
        'delivered without attempts',
        validDoc([validEntry({ state: 'delivered', attempts: 0, nextAttemptAt: null, deliveredAt: BASE_ISO })]),
      ],
      [
        'delivered before createdAt',
        validDoc([
          validEntry({
            state: 'delivered',
            attempts: 1,
            nextAttemptAt: null,
            deliveredAt: iso(-1),
          }),
        ]),
      ],
      [
        'dead with deliveredAt',
        validDoc([
          validEntry({ state: 'dead', attempts: 1, nextAttemptAt: null, deliveredAt: BASE_ISO }),
        ]),
      ],
      [
        'dead with nextAttemptAt',
        validDoc([
          validEntry({ state: 'dead', attempts: 1, deliveredAt: null, nextAttemptAt: BASE_ISO }),
        ]),
      ],
      [
        'dead without attempts',
        validDoc([validEntry({ state: 'dead', attempts: 0, nextAttemptAt: null })]),
      ],
      [
        'duplicate deliveryId',
        validDoc([validEntry(), validEntry()], 3),
      ],
      ['sequence at nextSequence', validDoc([validEntry({ deliveryId: 'd2' })], 2)],
      [
        'entry missing endpointId',
        validDoc([(({ endpointId: _endpointId, ...rest }) => rest)(validEntry())]),
      ],
      ['entry bad endpointId', validDoc([validEntry({ endpointId: 'Ops' })])],
      ['breakers not array', { ...validDoc(), breakers: {} }],
      ['breaker not object', { ...validDoc(), breakers: ['ops'] }],
      [
        'breaker unknown field',
        {
          ...validDoc(),
          breakers: [{ endpointId: 'default', consecutiveFailures: 1, openUntil: null, extra: true }],
        },
      ],
      [
        'breaker missing field',
        { ...validDoc(), breakers: [{ endpointId: 'default', consecutiveFailures: 1 }] },
      ],
      [
        'breaker bad endpointId',
        { ...validDoc(), breakers: [{ endpointId: 'Ops', consecutiveFailures: 1, openUntil: null }] },
      ],
      [
        'breaker bad failures low',
        { ...validDoc(), breakers: [{ endpointId: 'default', consecutiveFailures: 0, openUntil: null }] },
      ],
      [
        'breaker bad failures high',
        {
          ...validDoc(),
          breakers: [{ endpointId: 'default', consecutiveFailures: 1_000_001, openUntil: null }],
        },
      ],
      [
        'breaker bad openUntil',
        { ...validDoc(), breakers: [{ endpointId: 'default', consecutiveFailures: 1, openUntil: 'soon' }] },
      ],
      [
        'duplicate breaker',
        {
          ...validDoc(),
          breakers: [
            { endpointId: 'default', consecutiveFailures: 1, openUntil: null },
            { endpointId: 'default', consecutiveFailures: 1, openUntil: null },
          ],
        },
      ],
    ];
    for (const [name, document] of cases) {
      writeFileSync(file, typeof document === 'string' ? document : JSON.stringify(document));
      expectSyncError(
        () => new SnapshotApprovalOutbox({ file }),
        'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_CORRUPT',
        500,
      );
      void name;
    }
    const directoryFile = join(root, 'outbox-dir');
    mkdirSync(directoryFile);
    expectSyncError(
      () => new SnapshotApprovalOutbox({ file: directoryFile }),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
      500,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('deliverSnapshotApprovalEvent signs retries and flush dispatches due deliveries', async () => {
  const hook = await startWebhook(202);
  let clockMs = BASE_MS;
  const outbox = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
  const secret = 'shared-secret';
  const notify = notifyOptions(hook.url, secret, 1_000, 1);
  const policy: ResolvedSnapshotApprovalOutboxOptions = {
    maxAttempts: 2,
    retryBaseMs: 1_000,
    retryMaxDelayMs: 5_000,
    autoFlushMs: null,
    retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  };
  try {
    const record = makeRecord();
    const first = await deliverSnapshotApprovalEvent(outbox, notify, policy, 'requested', record);
    assert.equal(first.entry.deliveryId, 'd1');
    assert.equal(first.entry.state, 'delivered');
    assert.equal(first.entry.attempts, 1);
    assert.equal(first.entry.deliveredAt, BASE_ISO);
    assert.deepEqual(first.notification, {
      event: 'requested',
      delivered: true,
      attempts: 1,
      status: 202,
      error: null,
    });
    assert.equal(hook.received.length, 1);
    const payload = buildSnapshotApprovalWebhookPayload('requested', record);
    assert.equal(hook.received[0]!.body, payload.body);
    assert.equal(hook.received[0]!.headers['x-nova-event'], 'requested');
    assert.equal(hook.received[0]!.headers['x-nova-delivery'], payload.digest);
    assert.equal(
      hook.received[0]!.headers['x-nova-signature'],
      `sha256=${createHmac('sha256', secret).update(payload.body, 'utf8').digest('hex')}`,
    );
    assert.equal(payload.digest, createHash('sha256').update(`requested\n${payload.body}`, 'utf8').digest('hex'));

    hook.setStatus(500);
    const failing = makeRecord({ approvalId: 'a2' });
    const second = await deliverSnapshotApprovalEvent(outbox, notify, policy, 'voted', failing);
    assert.equal(second.entry.deliveryId, 'd2');
    assert.equal(second.entry.state, 'pending');
    assert.equal(second.entry.attempts, 1);
    assert.equal(second.entry.nextAttemptAt, iso(1_000));
    assert.equal(second.entry.lastError, 'HTTP 500');
    assert.deepEqual(second.notification, {
      event: 'voted',
      delivered: false,
      attempts: 1,
      status: 500,
      error: 'HTTP 500',
    });
    hook.setStatus(200);
    const early = await flushSnapshotApprovalOutbox(outbox, notify, policy, 'acme');
    assert.deepEqual(early, { attempted: 0, delivered: 0, retried: 0, dead: 0 });
    clockMs = BASE_MS + 1_000;
    const flushed = await flushSnapshotApprovalOutbox(outbox, notify, policy, 'acme');
    assert.deepEqual(flushed, { attempted: 1, delivered: 1, retried: 0, dead: 0 });
    assert.equal(hook.received.length, 3);
    assert.equal(hook.received[2]!.headers['x-nova-delivery'], hook.received[1]!.headers['x-nova-delivery']);
    assert.equal(hook.received[2]!.body, hook.received[1]!.body);
    const settled = outbox.get('acme', 'd2')!;
    assert.equal(settled.state, 'delivered');
    assert.equal(settled.attempts, 2);
    assert.equal(settled.deliveredAt, iso(1_000));
    assert.equal(settled.lastStatus, 200);
    assert.equal(settled.lastError, null);

    hook.setStatus(503);
    const deadEntry = await deliverSnapshotApprovalEvent(
      outbox,
      notify,
      { maxAttempts: 2, retryBaseMs: 10, retryMaxDelayMs: 100, autoFlushMs: null, retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES },
      'expired',
      makeRecord({ approvalId: 'a3' }),
    );
    assert.equal(deadEntry.entry.state, 'pending');
    clockMs = BASE_MS + 1_000 + 10;
    const deadFlush = await flushSnapshotApprovalOutbox(
      outbox,
      notify,
      { maxAttempts: 2, retryBaseMs: 10, retryMaxDelayMs: 100, autoFlushMs: null, retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES },
      'acme',
    );
    assert.deepEqual(deadFlush, { attempted: 1, delivered: 0, retried: 0, dead: 1 });
    assert.equal(outbox.get('acme', 'd3')?.state, 'dead');

    hook.setStatus(200);
    const replayed = await replaySnapshotApprovalOutboxDelivery(
      outbox,
      notify,
      { maxAttempts: 2, retryBaseMs: 10, retryMaxDelayMs: 100, autoFlushMs: null, retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES },
      'acme',
      'd3',
    );
    assert.equal(replayed.delivery.state, 'delivered');
    assert.equal(replayed.delivery.attempts, 1);
    assert.equal(replayed.notification.event, 'expired');
    assert.equal(replayed.notification.delivered, true);
    const replayBody = hook.received[hook.received.length - 1]!;
    assert.equal(replayBody.headers['x-nova-delivery'], deadEntry.entry.digest);
    assert.equal(replayBody.body, deadEntry.entry.body);

    await expectAsyncError(
      () => replaySnapshotApprovalOutboxDelivery(outbox, notify, policy, 'acme', 'd9'),
      'E_NOT_FOUND',
      404,
    );
    const replayDelivered = await replaySnapshotApprovalOutboxDelivery(
      outbox,
      notify,
      policy,
      'acme',
      'd1',
    );
    assert.equal(replayDelivered.delivery.state, 'delivered');
    assert.equal(replayDelivered.delivery.attempts, 1);
    const pendingOutbox = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
    pendingOutbox.enqueue(enqueueInput({ tenant: 'acme' }));
    await expectAsyncError(
      () => replaySnapshotApprovalOutboxDelivery(pendingOutbox, notify, policy, 'acme', 'd1'),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STATE',
      409,
    );

    // Without a signing secret no signature header is sent.
    const unsigned = await deliverSnapshotApprovalEvent(
      outbox,
      notifyOptions(hook.url, null, 1_000, 1),
      policy,
      'failed',
      makeRecord({ approvalId: 'a4' }),
    );
    assert.equal(unsigned.notification.delivered, true);
    assert.equal(hook.received[hook.received.length - 1]!.headers['x-nova-signature'], undefined);
    // A retried failure keeps the stored digest and reports retry counts.
    hook.setStatus(502);
    await deliverSnapshotApprovalEvent(
      outbox,
      notifyOptions(hook.url, null, 1_000, 1),
      policy,
      'completed',
      makeRecord({ approvalId: 'a5' }),
    );
    const retryFlush = await flushSnapshotApprovalOutbox(
      outbox,
      notifyOptions(hook.url, null, 1_000, 1),
      { maxAttempts: 3, retryBaseMs: 10, retryMaxDelayMs: 100, autoFlushMs: null, retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES },
      'acme',
    );
    assert.equal(retryFlush.attempted, 0);
    clockMs = BASE_MS + 10_000;
    const deferred = await flushSnapshotApprovalOutbox(
      outbox,
      notifyOptions(hook.url, null, 1_000, 1),
      { maxAttempts: 3, retryBaseMs: 10, retryMaxDelayMs: 100, autoFlushMs: null, retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES },
      'acme',
    );
    assert.equal(deferred.attempted, 1);
    assert.equal(deferred.retried, 1);
  } finally {
    await hook.close();
  }
});

test('sendSnapshotApprovalWebhook reports transport and timeout failures', async () => {
  const silent = createServer((_req: IncomingMessage, _res: ServerResponse) => {
    // Never respond so the attempt times out.
  });
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const address = silent.address();
  assert.ok(address !== null && typeof address === 'object');
  const silentUrl = `http://127.0.0.1:${String(address.port)}/slow`;
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const closedAddress = closed.address();
  assert.ok(closedAddress !== null && typeof closedAddress === 'object');
  const closedUrl = `http://127.0.0.1:${String(closedAddress.port)}/gone`;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  try {
    const timedOut = await sendSnapshotApprovalWebhook(
      { url: silentUrl, secret: null, timeoutMs: 25 },
      'requested',
      DIGEST,
      '{"schema":1}',
    );
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, null);
    assert.equal(typeof timedOut.error, 'string');
    assert.ok((timedOut.error ?? '').length > 0);
    const refused = await sendSnapshotApprovalWebhook(
      { url: closedUrl, secret: null, timeoutMs: 500 },
      'requested',
      DIGEST,
      '{"schema":1}',
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.status, null);
    assert.ok((refused.error ?? '').length > 0);
  } finally {
    silent.closeAllConnections();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});


test('SnapshotApprovalOutbox jitters retry delays deterministically', () => {
  let clockMs = BASE_MS;
  let sample = 0.5;
  const outbox = new SnapshotApprovalOutbox({
    nowMs: () => clockMs,
    random: () => sample,
  });
  outbox.enqueue(enqueueInput());
  const jitterPolicy = {
    maxAttempts: 3,
    retryBaseMs: 1_000,
    retryMaxDelayMs: 5_000,
    autoFlushMs: null,
    retryJitterPercent: 20, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  };
  const first = outbox.recordAttempt(
    attemptInput({ ok: false, status: 500, error: 'HTTP 500', policy: jitterPolicy }),
  );
  // base 1000 ms plus 20% of 1000 scaled by 0.5 = 100 ms.
  assert.equal(first.nextAttemptAt, iso(1_100));
  const second = outbox.recordAttempt(
    attemptInput({ ok: false, status: 500, error: 'HTTP 500', policy: jitterPolicy }),
  );
  // base 2000 ms plus 20% of 2000 scaled by 0.5 = 200 ms.
  assert.equal(second.nextAttemptAt, iso(2_200));
  assert.equal(second.attempts, 2);
  // Jitter never pushes the delay beyond the configured upper bound.
  clockMs = BASE_MS;
  sample = 0.999;
  const capped = new SnapshotApprovalOutbox({
    nowMs: () => clockMs,
    random: () => sample,
  });
  capped.enqueue(enqueueInput());
  const settled = capped.recordAttempt(
    attemptInput({
      ok: false,
      status: 500,
      error: 'HTTP 500',
      policy: {
        maxAttempts: 3,
        retryBaseMs: 4_000,
        retryMaxDelayMs: 5_000,
        autoFlushMs: null,
        retryJitterPercent: 50, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
      },
    }),
  );
  // base 4000 + floor(4000 * 50 * 0.999 / 100) = 5998, capped at 5000 ms.
  assert.equal(settled.nextAttemptAt, iso(5_000));
  // A zero jitter ratio never consumes the random source.
  const zero = new SnapshotApprovalOutbox({
    nowMs: () => clockMs,
    random: () => {
      throw new Error('random source must not be called');
    },
  });
  zero.enqueue(enqueueInput());
  const plain = zero.recordAttempt(
    attemptInput({
      ok: false,
      status: 500,
      error: 'HTTP 500',
      policy: {
        maxAttempts: 3,
        retryBaseMs: 1_000,
        retryMaxDelayMs: 5_000,
        autoFlushMs: null,
        retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
      },
    }),
  );
  assert.equal(plain.nextAttemptAt, iso(1_000));
  for (const invalidSample of [-0.1, 1, Number.NaN]) {
    sample = invalidSample;
    const broken = new SnapshotApprovalOutbox({
      nowMs: () => clockMs,
      random: () => sample,
    });
    broken.enqueue(enqueueInput());
    expectSyncError(
      () =>
        broken.recordAttempt(
          attemptInput({
            ok: false,
            status: 500,
            error: 'HTTP 500',
            policy: {
              maxAttempts: 3,
              retryBaseMs: 1_000,
              retryMaxDelayMs: 5_000,
              autoFlushMs: null,
              retryJitterPercent: 10, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
            },
          }),
        ),
      'E_VALIDATION_FAILED',
      400,
    );
  }
});

test('flushDueSnapshotApprovalOutbox drains due deliveries across tenants in id order', async () => {
  const hook = await startWebhook(500);
  let clockMs = BASE_MS;
  const outbox = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
  const notify = notifyOptions(hook.url, null, 1_000, 1);
  const policy: ResolvedSnapshotApprovalOutboxOptions = Object.freeze({
    maxAttempts: 2,
    retryBaseMs: 1_000,
    retryMaxDelayMs: 5_000,
    autoFlushMs: 50,
    retryJitterPercent: 0, breakerFailureThreshold: 3, breakerCooldownMs: 30_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  });
  try {
    const acme = makeRecord({ tenant: 'acme', approvalId: 'a1' });
    const beta = makeRecord({ tenant: 'beta', approvalId: 'a2' });
    await deliverSnapshotApprovalEvent(outbox, notify, policy, 'requested', acme);
    await deliverSnapshotApprovalEvent(outbox, notify, policy, 'requested', beta);
    assert.deepEqual(outbox.dueAll(), []);
    assert.deepEqual(
      outbox.due('acme').map((entry) => entry.deliveryId),
      [],
    );
    clockMs = BASE_MS + 1_000;
    assert.deepEqual(
      outbox.dueAll().map((entry) => `${entry.tenant}:${entry.deliveryId}`),
      ['acme:d1', 'beta:d2'],
    );
    assert.deepEqual(
      outbox.due('acme').map((entry) => entry.deliveryId),
      ['d1'],
    );
    hook.setStatus(200);
    const flushed = await flushDueSnapshotApprovalOutbox(outbox, notify, policy);
    assert.deepEqual(flushed, { attempted: 2, delivered: 2, retried: 0, dead: 0 });
    assert.equal(hook.received.length, 4);
    assert.equal(outbox.get('acme', 'd1')?.state, 'delivered');
    assert.equal(outbox.get('beta', 'd2')?.state, 'delivered');
    assert.deepEqual(outbox.dueAll(), []);
    // A delivery that fails again keeps its retry schedule for a later due flush.
    hook.setStatus(503);
    const gamma = makeRecord({ tenant: 'gamma', approvalId: 'a3' });
    await deliverSnapshotApprovalEvent(
      outbox,
      notify,
      { ...policy, maxAttempts: 3 },
      'requested',
      gamma,
    );
    hook.setStatus(200);
    clockMs = BASE_MS + 5_000;
    const retried = await flushDueSnapshotApprovalOutbox(outbox, notify, {
      ...policy,
      maxAttempts: 3,
    });
    assert.deepEqual(retried, { attempted: 1, delivered: 1, retried: 0, dead: 0 });
    assert.equal(outbox.get('gamma', 'd3')?.state, 'delivered');
  } finally {
    await hook.close();
  }
});

test('SnapshotApprovalOutbox routes deliveries per endpoint and opens circuit breakers', async () => {
  const primaryHook = await startWebhook(500);
  const backupHook = await startWebhook(200);
  let clockMs = BASE_MS;
  const outbox = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
  const policy: ResolvedSnapshotApprovalOutboxOptions = Object.freeze({
    maxAttempts: 5,
    retryBaseMs: 1_000,
    retryMaxDelayMs: 5_000,
    autoFlushMs: null,
    retryJitterPercent: 0,
    breakerFailureThreshold: 2,
    breakerCooldownMs: 5_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  });
  const notify: ResolvedSnapshotApprovalNotifyOptions = Object.freeze({
    url: primaryHook.url,
    secret: null,
    timeoutMs: 1_000,
    maxConcurrent: 4,
    maxAttempts: 1,
    endpoints: Object.freeze([
      Object.freeze({
        id: 'primary',
        url: primaryHook.url,
        secret: null,
        timeoutMs: 1_000,
        maxConcurrent: 4,
        events: Object.freeze(['requested', 'voted', 'failed'] as const),
      }),
      Object.freeze({
        id: 'backup',
        url: backupHook.url,
        secret: null,
        timeoutMs: 1_000,
        maxConcurrent: 4,
        events: SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
      }),
    ]),
  });
  try {
    const record = makeRecord();
    const requested = await deliverSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'requested',
      record,
    );
    assert.deepEqual(
      requested.map((result) => result.entry.endpointId),
      ['primary', 'backup'],
    );
    assert.equal(requested[0]!.entry.state, 'pending');
    assert.equal(requested[1]!.entry.state, 'delivered');
    assert.equal(primaryHook.received.length, 1);
    assert.equal(backupHook.received.length, 1);

    const voted = await deliverSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'voted',
      record,
    );
    assert.deepEqual(
      voted.map((result) => result.entry.endpointId),
      ['primary', 'backup'],
    );
    assert.equal(outbox.isBlocked('primary'), true);
    assert.deepEqual(outbox.endpointState('primary'), {
      endpointId: 'primary',
      consecutiveFailures: 2,
      openUntil: iso(5_000),
      blocked: true,
    });
    assert.deepEqual(outbox.endpointState('backup'), {
      endpointId: 'backup',
      consecutiveFailures: 0,
      openUntil: null,
      blocked: false,
    });

    const gated = await deliverSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'failed',
      record,
    );
    assert.deepEqual(gated[0]!.notification, {
      event: 'failed',
      delivered: false,
      attempts: 0,
      status: null,
      error: 'endpoint primary circuit is open',
    });
    assert.equal(gated[0]!.entry.attempts, 0);
    assert.equal(gated[1]!.notification.delivered, true);
    assert.equal(primaryHook.received.length, 2);

    assert.deepEqual(await flushSnapshotApprovalOutbox(outbox, notify, policy, 'acme'), {
      attempted: 0,
      delivered: 0,
      retried: 0,
      dead: 0,
    });

    clockMs = BASE_MS + 5_000;
    assert.equal(outbox.isBlocked('primary'), false);
    // The first probe failure reopens the breaker, so the remaining due
    // deliveries of the same flush are skipped.
    const probed = await flushSnapshotApprovalOutbox(outbox, notify, policy, 'acme');
    assert.deepEqual(probed, { attempted: 1, delivered: 0, retried: 1, dead: 0 });
    assert.equal(primaryHook.received.length, 3);
    assert.equal(outbox.isBlocked('primary'), true);
    assert.equal(outbox.endpointState('primary').consecutiveFailures, 3);
    assert.equal(outbox.endpointState('primary').openUntil, iso(10_000));

    primaryHook.setStatus(200);
    clockMs = BASE_MS + 10_000;
    const recovered = await flushSnapshotApprovalOutbox(outbox, notify, policy, 'acme');
    assert.deepEqual(recovered, { attempted: 3, delivered: 3, retried: 0, dead: 0 });
    assert.equal(outbox.isBlocked('primary'), false);
    assert.deepEqual(outbox.breakers(), []);
    assert.deepEqual(await flushDueSnapshotApprovalOutbox(outbox, notify, policy), {
      attempted: 0,
      delivered: 0,
      retried: 0,
      dead: 0,
    });

    const narrowed: ResolvedSnapshotApprovalNotifyOptions = Object.freeze({
      ...notify,
      endpoints: Object.freeze([notify.endpoints[0]!]),
    });
    assert.deepEqual(
      await deliverSnapshotApprovalEventToEndpoints(
        outbox,
        narrowed,
        policy,
        'completed',
        record,
      ),
      [],
    );

    primaryHook.setStatus(503);
    const deferred = await deliverSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'requested',
      makeRecord({ approvalId: 'a9' }),
    );
    assert.equal(deferred[0]!.entry.state, 'pending');
    const backupOnly: ResolvedSnapshotApprovalNotifyOptions = Object.freeze({
      ...notify,
      endpoints: Object.freeze([notify.endpoints[1]!]),
    });
    assert.deepEqual(await flushDueSnapshotApprovalOutbox(outbox, backupOnly, policy), {
      attempted: 0,
      delivered: 0,
      retried: 0,
      dead: 0,
    });
    await expectAsyncError(
      () =>
        replaySnapshotApprovalOutboxDelivery(
          outbox,
          backupOnly,
          policy,
          'acme',
          deferred[0]!.entry.deliveryId,
        ),
      'E_VALIDATION_FAILED',
      400,
    );
  } finally {
    await primaryHook.close();
    await backupHook.close();
  }
});

test('SnapshotApprovalOutbox persists breakers and reads legacy schema 1 documents', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-breakers-'));
  const file = join(root, 'outbox.json');
  const hook = await startWebhook(500);
  let clockMs = BASE_MS;
  const policy: ResolvedSnapshotApprovalOutboxOptions = Object.freeze({
    maxAttempts: 3,
    retryBaseMs: 1_000,
    retryMaxDelayMs: 5_000,
    autoFlushMs: null,
    retryJitterPercent: 0,
    breakerFailureThreshold: 1,
    breakerCooldownMs: 5_000, claimLeaseMs: 60_000, deliveryTtlMs: null, eventPriorities: DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
  });
  const notify: ResolvedSnapshotApprovalNotifyOptions = Object.freeze({
    url: hook.url,
    secret: null,
    timeoutMs: 1_000,
    maxConcurrent: 4,
    maxAttempts: 1,
    endpoints: Object.freeze([
      Object.freeze({
        id: 'ops',
        url: hook.url,
        secret: null,
        timeoutMs: 1_000,
        maxConcurrent: 4,
        events: SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
      }),
    ]),
  });
  try {
    const outbox = new SnapshotApprovalOutbox({ file, nowMs: () => clockMs });
    await deliverSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'requested',
      makeRecord(),
    );
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      entries: Array<Record<string, unknown>>;
      breakers: Array<Record<string, unknown>>;
    };
    assert.equal(stored.schema, SNAPSHOT_APPROVAL_OUTBOX_SCHEMA);
    assert.equal(stored.entries[0]!['endpointId'], 'ops');
    assert.deepEqual(stored.breakers, [
      { endpointId: 'ops', consecutiveFailures: 1, openUntil: iso(5_000) },
    ]);
    const reopened = new SnapshotApprovalOutbox({ file, nowMs: () => clockMs });
    assert.equal(reopened.isBlocked('ops'), true);
    assert.deepEqual(reopened.breakers(), [
      { endpointId: 'ops', consecutiveFailures: 1, openUntil: iso(5_000) },
    ]);

    const legacyEntry = validEntry({
      state: 'delivered',
      attempts: 1,
      nextAttemptAt: null,
      lastAttemptAt: BASE_ISO,
      lastStatus: 200,
      deliveredAt: BASE_ISO,
    });
    delete legacyEntry['endpointId'];
    writeFileSync(
      file,
      JSON.stringify({ schema: 1, nextSequence: 3, entries: [legacyEntry], breakers: [] }),
    );
    const legacy = new SnapshotApprovalOutbox({ file, nowMs: () => clockMs });
    assert.equal(legacy.get('acme', 'd1')?.endpointId, 'default');
    assert.deepEqual(legacy.breakers(), []);
    assert.deepEqual(legacy.endpointState('default'), {
      endpointId: 'default',
      consecutiveFailures: 0,
      openUntil: null,
      blocked: false,
    });
    legacy.enqueue(enqueueInput({ approvalId: 'a2', endpointId: 'ops' }));
    const upgraded = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      entries: Array<Record<string, unknown>>;
      breakers: unknown[];
    };
    assert.equal(upgraded.schema, SNAPSHOT_APPROVAL_OUTBOX_SCHEMA);
    assert.deepEqual(
      upgraded.entries.map((entry) => entry['endpointId']),
      ['default', 'ops'],
    );
    assert.deepEqual(upgraded.breakers, []);
  } finally {
    await hook.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalOutbox rolls back breaker changes when a write fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-breaker-rollback-'));
  try {
    const file = join(root, 'outbox.json');
    const outbox = new SnapshotApprovalOutbox({ file, nowMs: () => BASE_MS });
    outbox.enqueue(enqueueInput());
    const policy: ResolvedSnapshotApprovalOutboxOptions = { ...POLICY, maxAttempts: 5 };
    const failed = outbox.recordAttempt(
      attemptInput({ deliveryId: 'd1', ok: false, status: 500, error: 'HTTP 500', policy }),
    );
    assert.equal(failed.state, 'pending');
    assert.deepEqual(outbox.breakers(), [
      { endpointId: 'default', consecutiveFailures: 1, openUntil: null },
    ]);
    outbox.enqueue(enqueueInput({ approvalId: 'a2' }));
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () => outbox.recordAttempt(attemptInput({ deliveryId: 'd2', ok: true, policy })),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
    );
    assert.equal(outbox.get('acme', 'd2')?.state, 'pending');
    assert.equal(outbox.get('acme', 'd2')?.attempts, 0);
    expectSyncError(
      () =>
        outbox.recordAttempt(
          attemptInput({
            deliveryId: 'd2',
            ok: false,
            status: 500,
            error: 'HTTP 500',
            policy,
          }),
        ),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
    );
    assert.deepEqual(outbox.breakers(), [
      { endpointId: 'default', consecutiveFailures: 1, openUntil: null },
    ]);

    // A first failure on a fresh outbox must not leave a breaker behind when
    // the write fails.
    const freshRoot = mkdtempSync(join(tmpdir(), 'novadb-outbox-breaker-fresh-'));
    const fresh = new SnapshotApprovalOutbox({
      file: join(freshRoot, 'outbox.json'),
      nowMs: () => BASE_MS,
    });
    fresh.enqueue(enqueueInput());
    rmSync(freshRoot, { recursive: true, force: true });
    expectSyncError(
      () =>
        fresh.recordAttempt(
          attemptInput({ deliveryId: 'd1', ok: false, status: 500, error: 'HTTP 500', policy }),
        ),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
    );
    assert.deepEqual(fresh.breakers(), []);
    assert.equal(fresh.get('acme', 'd1')?.attempts, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalOutbox claims in-flight deliveries and reports tenant metrics', () => {
  let clockMs = BASE_MS;
  const outbox = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
  assert.deepEqual(outbox.metrics('acme'), EMPTY_SNAPSHOT_APPROVAL_OUTBOX_METRICS);
  assert.deepEqual(outbox.inFlight(), []);
  expectSyncError(() => outbox.claim('', 'd1'), 'E_VALIDATION_FAILED', 400);
  expectSyncError(() => outbox.claim('acme', 'x1'), 'E_VALIDATION_FAILED', 400);
  expectSyncError(() => outbox.release('x1'), 'E_VALIDATION_FAILED', 400);
  expectSyncError(() => outbox.metrics(''), 'E_VALIDATION_FAILED', 400);
  assert.equal(outbox.claim('acme', 'd1'), null);
  outbox.enqueue(enqueueInput());
  outbox.enqueue(enqueueInput({ tenant: 'other', approvalId: 'a2' }));
  outbox.enqueue(enqueueInput({ approvalId: 'a3', endpointId: 'ops' }));
  assert.equal(outbox.claim('other', 'd1'), null);
  assert.equal(outbox.claim('acme', 'd2'), null);
  const claimed = outbox.claim('acme', 'd1');
  assert.ok(claimed !== null);
  assert.equal(claimed.deliveryId, 'd1');
  assert.equal(outbox.claim('acme', 'd1'), null);
  assert.deepEqual(outbox.inFlight(), ['d1']);
  assert.deepEqual(outbox.metrics('acme'), {
    total: 2,
    pending: 2,
    delivered: 0,
    dead: 0,
    expired: 0,
    due: 2,
    inFlight: 1,
    latency: null,
    oldestPendingAgeMs: 0,
  });
  assert.deepEqual(outbox.metrics('other'), {
    total: 1,
    pending: 1,
    delivered: 0,
    dead: 0,
    expired: 0,
    due: 1,
    inFlight: 0,
    latency: null,
    oldestPendingAgeMs: 0,
  });
  clockMs = BASE_MS + 500;
  assert.equal(outbox.metrics('acme').oldestPendingAgeMs, 500);
  outbox.release('d1');
  outbox.release('d1');
  assert.deepEqual(outbox.inFlight(), []);
  outbox.recordAttempt(attemptInput());
  assert.equal(outbox.claim('acme', 'd1'), null);
  const retried = outbox.recordAttempt(
    attemptInput({ deliveryId: 'd3', ok: false, status: 500, error: 'HTTP 500' }),
  );
  assert.equal(retried.nextAttemptAt, iso(1_500));
  assert.equal(outbox.claim('acme', 'd3'), null);
  clockMs = BASE_MS + 1_500;
  const dueClaim = outbox.claim('acme', 'd3');
  assert.ok(dueClaim !== null);
  outbox.release('d3');
  const dead = outbox.recordAttempt({
    ...attemptInput({ deliveryId: 'd3', ok: false, status: 500, error: 'HTTP 500' }),
    policy: { ...POLICY, maxAttempts: 2 },
  });
  assert.equal(dead.state, 'dead');
  outbox.enqueue(enqueueInput({ approvalId: 'a4' }));
  clockMs = BASE_MS + 2_500;
  outbox.recordAttempt(attemptInput({ deliveryId: 'd4' }));
  assert.deepEqual(outbox.metrics('acme'), {
    total: 3,
    pending: 0,
    delivered: 2,
    dead: 1,
    expired: 0,
    due: 0,
    inFlight: 0,
    latency: { minMs: 500, maxMs: 1_000, averageMs: 750 },
    oldestPendingAgeMs: null,
  });
  assert.deepEqual(outbox.metrics('unknown'), EMPTY_SNAPSHOT_APPROVAL_OUTBOX_METRICS);
});

test('concurrent flushes claim due deliveries once and skip stale snapshots', async () => {
  const hook = await startWebhook(200);
  const outbox = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
  const notify = notifyOptions(hook.url, null, 2_000, 3);
  try {
    outbox.enqueue(enqueueInput({ approvalId: 'a1' }));
    outbox.enqueue(enqueueInput({ approvalId: 'a2' }));
    const [first, second] = await Promise.all([
      flushDueSnapshotApprovalOutbox(outbox, notify, POLICY),
      flushDueSnapshotApprovalOutbox(outbox, notify, POLICY),
    ]);
    assert.deepEqual([first, second], [
      { attempted: 1, delivered: 1, retried: 0, dead: 0 },
      { attempted: 1, delivered: 1, retried: 0, dead: 0 },
    ]);
    assert.equal(hook.received.length, 2);
    assert.deepEqual(outbox.inFlight(), []);
    assert.deepEqual(outbox.metrics('acme'), {
      total: 2,
      pending: 0,
      delivered: 2,
      dead: 0,
      expired: 0,
      due: 0,
      inFlight: 0,
      latency: { minMs: 0, maxMs: 0, averageMs: 0 },
      oldestPendingAgeMs: null,
    });
    outbox.enqueue(enqueueInput({ approvalId: 'a3' }));
    assert.ok(outbox.claim('acme', 'd3') !== null);
    assert.deepEqual(await flushDueSnapshotApprovalOutbox(outbox, notify, POLICY), {
      attempted: 0,
      delivered: 0,
      retried: 0,
      dead: 0,
    });
    outbox.release('d3');
    assert.deepEqual(await flushDueSnapshotApprovalOutbox(outbox, notify, POLICY), {
      attempted: 1,
      delivered: 1,
      retried: 0,
      dead: 0,
    });
    assert.equal(hook.received.length, 3);
  } finally {
    await hook.close();
  }
});

test('concurrent flushes settle a failing delivery once and retry after its delay', async () => {
  const hook = await startWebhook(500);
  let clockMs = BASE_MS;
  const outbox = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
  const notify = notifyOptions(hook.url, null, 2_000, 3);
  try {
    outbox.enqueue(enqueueInput());
    const results = await Promise.all([
      flushDueSnapshotApprovalOutbox(outbox, notify, POLICY),
      flushDueSnapshotApprovalOutbox(outbox, notify, POLICY),
    ]);
    assert.deepEqual(results, [
      { attempted: 1, delivered: 0, retried: 1, dead: 0 },
      { attempted: 0, delivered: 0, retried: 0, dead: 0 },
    ]);
    assert.equal(hook.received.length, 1);
    const entry = outbox.get('acme', 'd1');
    assert.equal(entry?.attempts, 1);
    assert.equal(entry?.nextAttemptAt, iso(1_000));
    assert.deepEqual(outbox.inFlight(), []);
    assert.equal(outbox.claim('acme', 'd1'), null);
    clockMs = BASE_MS + 1_000;
    hook.setStatus(200);
    assert.deepEqual(await flushDueSnapshotApprovalOutbox(outbox, notify, POLICY), {
      attempted: 1,
      delivered: 1,
      retried: 0,
      dead: 0,
    });
    assert.equal(hook.received.length, 2);
  } finally {
    await hook.close();
  }
});


test('SnapshotApprovalOutbox enforces endpoint concurrency limits and expiring claim leases', () => {
  let clockMs = BASE_MS;
  for (const claimLeaseMs of [
    MIN_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS - 1,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_CLAIM_LEASE_MS + 1,
    1.5,
  ]) {
    expectSyncError(
      () => new SnapshotApprovalOutbox({ nowMs: () => clockMs, claimLeaseMs }),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  const outbox = new SnapshotApprovalOutbox({ nowMs: () => clockMs, claimLeaseMs: 10_000 });
  for (const maxConcurrent of [0, MAX_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT + 1, 1.5, '1']) {
    expectSyncError(
      () => outbox.claim('acme', 'd1', maxConcurrent as number),
      'E_VALIDATION_FAILED',
      400,
    );
  }
  expectSyncError(() => outbox.inFlightForEndpoint('Bad'), 'E_VALIDATION_FAILED', 400);
  expectSyncError(() => outbox.inFlightForEndpoint(7 as unknown as string), 'E_VALIDATION_FAILED', 400);
  outbox.enqueue(enqueueInput());
  outbox.enqueue(enqueueInput({ approvalId: 'a2' }));
  outbox.enqueue(enqueueInput({ approvalId: 'a3', endpointId: 'ops' }));
  assert.deepEqual(outbox.inFlight(), []);
  assert.equal(outbox.inFlightForEndpoint('default'), 0);
  const first = outbox.claim('acme', 'd1', 1);
  assert.ok(first !== null);
  assert.equal(first.deliveryId, 'd1');
  assert.equal(outbox.claim('acme', 'd2', 1), null);
  const other = outbox.claim('acme', 'd3', 1);
  assert.ok(other !== null);
  assert.deepEqual(outbox.inFlight(), ['d1', 'd3']);
  assert.equal(outbox.inFlightForEndpoint('default'), 1);
  assert.equal(outbox.inFlightForEndpoint('ops'), 1);
  assert.equal(outbox.inFlightForEndpoint('audit'), 0);
  assert.equal(outbox.metrics('acme').inFlight, 2);

  clockMs = BASE_MS + 9_999;
  assert.deepEqual(outbox.inFlight(), ['d1', 'd3']);
  clockMs = BASE_MS + 10_000;
  assert.deepEqual(outbox.inFlight(), []);
  assert.equal(outbox.inFlightForEndpoint('default'), 0);
  assert.equal(outbox.inFlightForEndpoint('ops'), 0);
  assert.equal(outbox.metrics('acme').inFlight, 0);
  outbox.release('d1');
  const reclaimed = outbox.claim('acme', 'd1', 1);
  assert.ok(reclaimed !== null);
  const second = outbox.claim('acme', 'd2', 1);
  assert.equal(second, null);
  outbox.release('d1');
  const retried = outbox.claim('acme', 'd2', 1);
  assert.ok(retried !== null);
  assert.deepEqual(outbox.inFlight(), ['d2']);
  outbox.release('d2');
  outbox.release('d2');
  assert.deepEqual(outbox.inFlight(), []);
});

test('enqueueSnapshotApprovalEventToEndpoints queues without sending and concurrency limits defer attempts', async () => {
  const hook = await startWebhook(200);
  const notify: ResolvedSnapshotApprovalNotifyOptions = Object.freeze({
    url: hook.url,
    secret: null,
    timeoutMs: 1_000,
    maxConcurrent: 1,
    maxAttempts: 1,
    endpoints: Object.freeze([
      Object.freeze({
        id: 'default',
        url: hook.url,
        secret: null,
        timeoutMs: 1_000,
        maxConcurrent: 1,
        events: SNAPSHOT_APPROVAL_NOTIFY_EVENTS,
      }),
      Object.freeze({
        id: 'ops',
        url: `${hook.url}?ops`,
        secret: null,
        timeoutMs: 1_000,
        maxConcurrent: 2,
        events: Object.freeze(['completed'] as const),
      }),
    ]),
  });
  const narrow: ResolvedSnapshotApprovalNotifyOptions = Object.freeze({
    ...notify,
    endpoints: Object.freeze([
      Object.freeze({
        id: 'only',
        url: hook.url,
        secret: null,
        timeoutMs: 1_000,
        maxConcurrent: 1,
        events: Object.freeze(['completed'] as const),
      }),
    ]),
  });
  const single: ResolvedSnapshotApprovalNotifyOptions = Object.freeze({
    ...notify,
    endpoints: Object.freeze([notify.endpoints[0]!]),
  });
  const outbox = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
  const record = makeRecord();
  try {
    const queued = enqueueSnapshotApprovalEventToEndpoints(outbox, notify, POLICY, 'requested', record);
    assert.deepEqual(
      queued.map((item) => [item.endpointId, item.entry.deliveryId]),
      [['default', 'd1']],
    );
    assert.equal(hook.received.length, 0);
    assert.deepEqual(enqueueSnapshotApprovalEventToEndpoints(outbox, narrow, POLICY, 'requested', record), []);
    const queuedBoth = enqueueSnapshotApprovalEventToEndpoints(outbox, notify, POLICY, 'completed', record);
    assert.deepEqual(
      queuedBoth.map((item) => [item.endpointId, item.entry.deliveryId]),
      [['default', 'd2'], ['ops', 'd3']],
    );
    assert.equal(hook.received.length, 0);

    assert.ok(outbox.claim('acme', 'd1', 1) !== null);
    const deferred = await attemptSnapshotApprovalDelivery(outbox, notify, POLICY, 'acme', 'd2');
    assert.equal(deferred.notification.delivered, false);
    assert.equal(deferred.notification.attempts, 0);
    assert.equal(deferred.notification.status, null);
    assert.equal(deferred.notification.error, 'endpoint default concurrency limit reached');
    assert.equal(deferred.entry.state, 'pending');
    assert.equal(hook.received.length, 0);
    const busy = await attemptSnapshotApprovalDelivery(outbox, notify, POLICY, 'acme', 'd1');
    assert.equal(busy.notification.delivered, false);
    assert.equal(busy.notification.attempts, 0);
    assert.equal(busy.notification.error, 'delivery d1 is already in flight');
    assert.equal(busy.entry.state, 'pending');
    const independent = await attemptSnapshotApprovalDelivery(outbox, notify, POLICY, 'acme', 'd3');
    assert.equal(independent.notification.delivered, true);
    assert.equal(independent.entry.state, 'delivered');
    assert.equal(hook.received.length, 1);
    assert.deepEqual(await flushSnapshotApprovalOutbox(outbox, notify, POLICY, 'acme'), {
      attempted: 0,
      delivered: 0,
      retried: 0,
      dead: 0,
    });

    outbox.release('d1');
    const immediate = await attemptSnapshotApprovalDelivery(outbox, notify, POLICY, 'acme', 'd1');
    assert.equal(immediate.notification.delivered, true);
    assert.equal(immediate.entry.state, 'delivered');
    assert.equal(hook.received.length, 2);
    assert.deepEqual(await flushSnapshotApprovalOutbox(outbox, notify, POLICY, 'acme'), {
      attempted: 1,
      delivered: 1,
      retried: 0,
      dead: 0,
    });
    assert.equal(hook.received.length, 3);

    await expectAsyncError(
      () => attemptSnapshotApprovalDelivery(outbox, notify, POLICY, '', 'd1'),
      'E_VALIDATION_FAILED',
      400,
    );
    await expectAsyncError(
      () => attemptSnapshotApprovalDelivery(outbox, notify, POLICY, 'acme', 'x1'),
      'E_VALIDATION_FAILED',
      400,
    );
    await expectAsyncError(
      () => attemptSnapshotApprovalDelivery(outbox, notify, POLICY, 'acme', 'd99'),
      'E_NOT_FOUND',
      404,
    );
    await expectAsyncError(
      () => attemptSnapshotApprovalDelivery(outbox, notify, POLICY, 'other', 'd1'),
      'E_NOT_FOUND',
      404,
    );
    outbox.enqueue(enqueueInput({ tenant: 'acme', approvalId: 'a9', endpointId: 'legacy' }));
    await expectAsyncError(
      () => attemptSnapshotApprovalDelivery(outbox, single, POLICY, 'acme', 'd4'),
      'E_VALIDATION_FAILED',
      400,
    );
    assert.equal(DEFAULT_SNAPSHOT_APPROVAL_NOTIFY_MAX_CONCURRENT, 4);
  } finally {
    await hook.close();
  }
});

test('parseSnapshotApprovalsOptions resolves outbox delivery ttl and event priorities', () => {
  assert.deepEqual([...SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES], ['low', 'normal', 'high']);
  assert.equal(DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_PRIORITY, 'normal');
  const base = parseSnapshotApprovalsOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
    outbox: {},
  }).outbox;
  assert.equal(base?.deliveryTtlMs, null);
  assert.deepEqual(base?.eventPriorities, DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES);
  assert.deepEqual(Object.keys(base?.eventPriorities ?? {}), [...SNAPSHOT_APPROVAL_NOTIFY_EVENTS]);
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { deliveryTtlMs: null },
    }).outbox?.deliveryTtlMs,
    null,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { deliveryTtlMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS },
    }).outbox?.deliveryTtlMs,
    MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
  );
  assert.equal(
    parseSnapshotApprovalsOptions({
      notify: { url: 'http://127.0.0.1:1/hook' },
      outbox: { deliveryTtlMs: MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS },
    }).outbox?.deliveryTtlMs,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
  );
  for (const deliveryTtlMs of [
    MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS - 1,
    MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS + 1,
    'x',
    1.5,
  ]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { deliveryTtlMs },
        }),
      'snapshotApprovals.outbox.deliveryTtlMs',
    );
  }
  const prioritized = parseSnapshotApprovalsOptions({
    notify: { url: 'http://127.0.0.1:1/hook' },
    outbox: { eventPriorities: { completed: 'high', reminder: 'low', failed: 'normal' } },
  }).outbox;
  assert.deepEqual(prioritized?.eventPriorities, {
    ...DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
    completed: 'high',
    reminder: 'low',
  });
  for (const eventPriorities of ['x', [], null, 5]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { eventPriorities },
        }),
      'snapshotApprovals.outbox.eventPriorities',
    );
  }
  expectConfigError(
    () =>
      parseSnapshotApprovalsOptions({
        notify: { url: 'http://127.0.0.1:1/hook' },
        outbox: { eventPriorities: { requested: 'high', unknown: 'high' } },
      }),
    'snapshotApprovals.outbox.eventPriorities',
  );
  for (const priority of ['urgent', '', 5, null]) {
    expectConfigError(
      () =>
        parseSnapshotApprovalsOptions({
          notify: { url: 'http://127.0.0.1:1/hook' },
          outbox: { eventPriorities: { completed: priority } },
        }),
      'snapshotApprovals.outbox.eventPriorities.completed',
    );
  }
});

test('SnapshotApprovalOutbox orders due deliveries by priority and expires overdue entries', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-priority-'));
  try {
    const file = join(root, SNAPSHOT_APPROVAL_OUTBOX_FILE);
    let clockMs = BASE_MS;
    const outbox = new SnapshotApprovalOutbox({ file, nowMs: () => clockMs });
    const low = outbox.enqueue(enqueueInput({ priority: 'low' }));
    const normal = outbox.enqueue(enqueueInput());
    const high = outbox.enqueue(enqueueInput({ priority: 'high' }));
    const highSecond = outbox.enqueue(enqueueInput({ priority: 'high' }));
    const expiring = outbox.enqueue(
      enqueueInput({ ttlMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS }),
    );
    assert.equal(low.priority, 'low');
    assert.equal(normal.priority, 'normal');
    assert.equal(normal.expiresAt, null);
    assert.equal(normal.expiredAt, null);
    assert.equal(expiring.priority, 'normal');
    assert.equal(expiring.expiresAt, iso(MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS));
    assert.equal(expiring.expiredAt, null);
    assert.deepEqual(
      outbox.due('acme').map((entry) => entry.deliveryId),
      ['d3', 'd4', 'd2', 'd5', 'd1'],
    );
    assert.deepEqual(
      outbox.dueAll().map((entry) => entry.deliveryId),
      ['d3', 'd4', 'd2', 'd5', 'd1'],
    );
    expectSyncError(
      () => outbox.enqueue(enqueueInput({ priority: 'urgent' as unknown as 'high' })),
      'E_VALIDATION_FAILED',
      400,
    );
    for (const ttlMs of [
      MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS - 1,
      MAX_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS + 1,
      'x' as unknown as number,
      1.5,
    ]) {
      expectSyncError(
        () => outbox.enqueue(enqueueInput({ ttlMs })),
        'E_VALIDATION_FAILED',
        400,
      );
    }

    clockMs = BASE_MS + MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS;
    const expired = outbox.get('acme', 'd5');
    assert.equal(expired?.state, 'expired');
    assert.equal(expired?.expiredAt, iso(MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS));
    assert.equal(expired?.nextAttemptAt, null);
    assert.equal(expired?.attempts, 0);
    assert.deepEqual(
      outbox.due('acme').map((entry) => entry.deliveryId),
      ['d3', 'd4', 'd2', 'd1'],
    );
    assert.equal(outbox.claim('acme', 'd5'), null);
    expectSyncError(
      () => outbox.recordAttempt(attemptInput({ deliveryId: 'd5' })),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STATE',
      409,
    );
    assert.deepEqual(outbox.metrics('acme'), {
      total: 5,
      pending: 4,
      delivered: 0,
      dead: 0,
      expired: 1,
      due: 4,
      inFlight: 0,
      latency: null,
      oldestPendingAgeMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS,
    });
    assert.deepEqual(
      outbox.page('acme', { state: 'expired' }).deliveries.map((entry) => entry.deliveryId),
      ['d5'],
    );
    assert.deepEqual(
      outbox.page('acme', { priority: 'high' }).deliveries.map((entry) => entry.deliveryId),
      ['d3', 'd4'],
    );
    assert.deepEqual(
      outbox.page('acme', { priority: 'low' }).deliveries.map((entry) => entry.deliveryId),
      ['d1'],
    );
    expectSyncError(
      () => outbox.page('acme', { priority: 'urgent' as unknown as 'high' }),
      'E_VALIDATION_FAILED',
      400,
    );
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      entries: Array<Record<string, unknown>>;
    };
    assert.equal(stored.schema, SNAPSHOT_APPROVAL_OUTBOX_SCHEMA);
    const storedExpired = stored.entries.find((entry) => entry['deliveryId'] === 'd5');
    assert.equal(storedExpired?.['state'], 'expired');
    assert.equal(storedExpired?.['expiredAt'], iso(MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS));
    assert.equal(storedExpired?.['expiresAt'], iso(MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS));
    const reloaded = new SnapshotApprovalOutbox({ file, nowMs: () => clockMs });
    assert.equal(reloaded.get('acme', 'd5')?.state, 'expired');
    assert.equal(reloaded.get('acme', 'd3')?.priority, 'high');

    const replayed = outbox.replay('acme', 'd5', undefined, 2_000);
    assert.equal(replayed.state, 'pending');
    assert.equal(replayed.attempts, 0);
    assert.equal(replayed.expiredAt, null);
    assert.equal(replayed.expiresAt, iso(MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS + 2_000));
    assert.equal(outbox.metrics('acme').expired, 0);
    expectSyncError(
      () => outbox.replay('acme', 'd1', undefined, 999),
      'E_VALIDATION_FAILED',
      400,
    );
    clockMs = BASE_MS + MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS + 2_000;
    assert.equal(outbox.get('acme', 'd5')?.state, 'expired');
    const forever = outbox.replay('acme', 'd5');
    assert.equal(forever.state, 'pending');
    assert.equal(forever.expiresAt, null);
    assert.equal(forever.expiredAt, null);
    assert.equal(outbox.get('acme', 'd5')?.state, 'pending');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalOutbox loads schema 2 documents without priority and expiry fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-schema2-'));
  try {
    const file = join(root, SNAPSHOT_APPROVAL_OUTBOX_FILE);
    const legacyEntry: Record<string, unknown> = validEntry();
    delete legacyEntry['priority'];
    delete legacyEntry['expiresAt'];
    delete legacyEntry['expiredAt'];
    writeFileSync(
      file,
      JSON.stringify({ schema: 2, nextSequence: 2, entries: [legacyEntry], breakers: [] }),
      { mode: 0o600 },
    );
    const outbox = new SnapshotApprovalOutbox({ file, nowMs: () => BASE_MS });
    const loaded = outbox.get('acme', 'd1');
    assert.equal(loaded?.priority, 'normal');
    assert.equal(loaded?.expiresAt, null);
    assert.equal(loaded?.expiredAt, null);
    outbox.enqueue(enqueueInput({ approvalId: 'a2' }));
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      entries: Array<Record<string, unknown>>;
    };
    assert.equal(stored.schema, SNAPSHOT_APPROVAL_OUTBOX_SCHEMA);
    assert.equal(stored.entries[0]?.['priority'], 'normal');
    assert.equal(stored.entries[0]?.['expiresAt'], null);
    assert.equal(stored.entries[0]?.['expiredAt'], null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalOutbox rejects invalid priority expiry and expired documents', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-invalid-priority-'));
  try {
    const file = join(root, SNAPSHOT_APPROVAL_OUTBOX_FILE);
    const cases: Array<[string, Record<string, unknown>]> = [
      ['invalid priority', validEntry({ priority: 'urgent' })],
      ['invalid expiresAt type', validEntry({ expiresAt: 5 })],
      ['expiresAt before createdAt', validEntry({ expiresAt: iso(-1) })],
      ['pending with expiredAt', validEntry({ expiredAt: BASE_ISO })],
      [
        'delivered with expiredAt',
        validEntry({
          state: 'delivered',
          attempts: 1,
          nextAttemptAt: null,
          deliveredAt: BASE_ISO,
          expiredAt: BASE_ISO,
        }),
      ],
      ['expired without expiredAt', validEntry({ state: 'expired', nextAttemptAt: null })],
      [
        'expiredAt before createdAt',
        validEntry({
          state: 'expired',
          nextAttemptAt: null,
          expiresAt: BASE_ISO,
          expiredAt: iso(-1),
        }),
      ],
      [
        'expiredAt before expiresAt',
        validEntry({
          state: 'expired',
          nextAttemptAt: null,
          expiresAt: iso(5_000),
          expiredAt: iso(4_999),
        }),
      ],
      [
        'expired with nextAttemptAt',
        validEntry({
          state: 'expired',
          nextAttemptAt: BASE_ISO,
          expiredAt: BASE_ISO,
        }),
      ],
      [
        'expired with deliveredAt',
        validEntry({
          state: 'expired',
          nextAttemptAt: null,
          deliveredAt: BASE_ISO,
          expiredAt: BASE_ISO,
        }),
      ],
      [
        'dead with expiredAt',
        validEntry({
          state: 'dead',
          attempts: 1,
          nextAttemptAt: null,
          expiredAt: BASE_ISO,
        }),
      ],
      ['invalid expiredAt type', validEntry({ expiredAt: 5 })],
    ];
    for (const [label, entry] of cases) {
      writeFileSync(file, JSON.stringify(validDoc([entry])), { mode: 0o600 });
      const error = expectSyncError(
        () => new SnapshotApprovalOutbox({ file, nowMs: () => BASE_MS }),
        'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_CORRUPT',
      );
      assert.ok(error.message.length > 0, label);
    }
    const validExpired = validEntry({
      state: 'expired',
      nextAttemptAt: null,
      expiresAt: iso(5_000),
      expiredAt: iso(5_000),
    });
    writeFileSync(file, JSON.stringify(validDoc([validExpired])), { mode: 0o600 });
    const loaded = new SnapshotApprovalOutbox({ file, nowMs: () => BASE_MS });
    assert.equal(loaded.get('acme', 'd1')?.state, 'expired');
    assert.equal(loaded.get('acme', 'd1')?.expiredAt, iso(5_000));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SnapshotApprovalOutbox rolls back expiry transitions when the write fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-outbox-expiry-rollback-'));
  try {
    const file = join(root, SNAPSHOT_APPROVAL_OUTBOX_FILE);
    let clockMs = BASE_MS;
    const outbox = new SnapshotApprovalOutbox({ file, nowMs: () => clockMs });
    outbox.enqueue(enqueueInput({ ttlMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS }));
    outbox.enqueue(enqueueInput({ ttlMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS }));
    clockMs = BASE_MS + MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS;
    rmSync(root, { recursive: true, force: true });
    expectSyncError(
      () => outbox.metrics('acme'),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
    );
    expectSyncError(
      () => outbox.due('acme'),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
    );
    expectSyncError(
      () => outbox.get('acme', 'd1'),
      'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED',
    );
    const inMemory = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
    inMemory.enqueue(enqueueInput({ ttlMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS }));
    const brokenClock = new SnapshotApprovalOutbox({ nowMs: () => BASE_MS });
    brokenClock.enqueue(enqueueInput({ ttlMs: MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS }));
    assert.equal(brokenClock.get('acme', 'd1')?.state, 'pending');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('approval deliveries apply policy priorities expiry and expire before sending', async () => {
  const hook = await startWebhook(200);
  try {
    const ttl = MIN_SNAPSHOT_APPROVAL_OUTBOX_DELIVERY_TTL_MS;
    const policy: ResolvedSnapshotApprovalOutboxOptions = {
      ...POLICY,
      deliveryTtlMs: ttl,
      eventPriorities: {
        ...DEFAULT_SNAPSHOT_APPROVAL_OUTBOX_EVENT_PRIORITIES,
        completed: 'high',
        reminder: 'low',
      },
    };
    const notify = notifyOptions(hook.url, null, 2_000, 1);
    let clockMs = BASE_MS;
    const outbox = new SnapshotApprovalOutbox({ nowMs: () => clockMs });
    const record = makeRecord();
    const queuedRequested = enqueueSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'requested',
      record,
    );
    assert.equal(queuedRequested[0]?.entry.priority, 'normal');
    assert.equal(queuedRequested[0]?.entry.expiresAt, iso(ttl));
    const queuedCompleted = enqueueSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'completed',
      record,
    );
    assert.equal(queuedCompleted[0]?.entry.priority, 'high');
    const queuedReminder = enqueueSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'reminder',
      record,
    );
    assert.equal(queuedReminder[0]?.entry.priority, 'low');
    assert.deepEqual(
      outbox.due('acme').map((entry) => entry.deliveryId),
      ['d2', 'd1', 'd3'],
    );
    assert.deepEqual(await flushSnapshotApprovalOutbox(outbox, notify, policy, 'acme'), {
      attempted: 3,
      delivered: 3,
      retried: 0,
      dead: 0,
    });
    assert.deepEqual(
      hook.received.map((item) => item.headers['x-nova-event']),
      ['completed', 'requested', 'reminder'],
    );

    const queuedExpire = enqueueSnapshotApprovalEventToEndpoints(
      outbox,
      notify,
      policy,
      'requested',
      record,
    );
    const expiringId = queuedExpire[0]!.entry.deliveryId;
    clockMs = BASE_MS + ttl;
    const attempt = await attemptSnapshotApprovalDelivery(
      outbox,
      notify,
      policy,
      'acme',
      expiringId,
    );
    assert.equal(attempt.entry.state, 'expired');
    assert.equal(attempt.notification.delivered, false);
    assert.equal(attempt.notification.attempts, 0);
    assert.equal(attempt.notification.error, `delivery ${expiringId} expired`);
    assert.equal(hook.received.length, 3);

    const replayed = await replaySnapshotApprovalOutboxDelivery(
      outbox,
      notify,
      policy,
      'acme',
      expiringId,
    );
    assert.equal(replayed.delivery.state, 'delivered');
    assert.equal(replayed.delivery.expiredAt, null);
    assert.equal(replayed.delivery.expiresAt, iso(ttl * 2));
    assert.equal(hook.received.length, 4);

    const delivered = await deliverSnapshotApprovalEvent(
      outbox,
      notify,
      policy,
      'completed',
      record,
    );
    assert.equal(delivered.entry.priority, 'high');
    assert.equal(delivered.entry.expiresAt, iso(ttl * 2));
    assert.equal(delivered.entry.state, 'delivered');
  } finally {
    await hook.close();
  }
});
