import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT,
  DEFAULT_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTOR_LENGTH,
  MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS,
  MAX_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS,
  MIN_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS,
  WORKBENCH_OVERVIEW_ALERT_AUDIT_RECEIVER_FIELDS,
  isWorkbenchOverviewAlertAuditAction,
  parseWorkbenchOverviewAlertAuditEvent,
  parseWorkbenchOverviewAlertAuditEvents,
  parseWorkbenchOverviewAlertSecretRotationWindowMs,
  workbenchOverviewAlertReceiverChangedFields,
  type WorkbenchOverviewAlertReceiverAuditShape,
} from '../src/overview-alert-audit.ts';

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT';
}

function badInputWith(error: unknown, prefix: string): boolean {
  return (
    error instanceof NovaError &&
    error.code === 'E_VIEW_BAD_INPUT' &&
    error.message.startsWith(prefix)
  );
}

function badInputMatching(error: unknown, pattern: RegExp): boolean {
  return (
    error instanceof NovaError &&
    error.code === 'E_VIEW_BAD_INPUT' &&
    pattern.test(error.message)
  );
}

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sequence: 1,
    at: '2026-12-31T00:00:00.000Z',
    action: 'receiver.created',
    receiver: 'oncall',
    format: 'json',
    actor: 'root@platform',
    changedFields: [],
    expiresAt: null,
    ...overrides,
  };
}

function receiver(
  overrides: Partial<WorkbenchOverviewAlertReceiverAuditShape> = {},
): WorkbenchOverviewAlertReceiverAuditShape {
  return {
    format: 'json',
    url: 'https://hooks.example.test/alerts',
    token: null,
    secret: 'secret-one',
    email: null,
    timeoutMs: 5_000,
    maxAttempts: 5,
    baseDelayMs: 1_000,
    retryJitterMs: 0,
    repeatIntervalMs: 3_600_000,
    ...overrides,
  };
}

test('audit constants are bounded and consistent', () => {
  assert.deepEqual(WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS, [
    'receiver.created',
    'receiver.replaced',
    'receiver.deleted',
    'receiver.secret-rotated',
    'delivery.replayed',
    'receipt.recorded',
  ]);
  assert.deepEqual(WORKBENCH_OVERVIEW_ALERT_AUDIT_RECEIVER_FIELDS, [
    'format',
    'url',
    'token',
    'secret',
    'email',
    'timeoutMs',
    'maxAttempts',
    'baseDelayMs',
    'retryJitterMs',
    'repeatIntervalMs',
  ]);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS, 200);
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT, 50);
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_ALERT_AUDIT_LIMIT <= MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS, true);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTOR_LENGTH, 128);
  assert.equal(MIN_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS, 60_000);
  assert.equal(DEFAULT_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS, 86_400_000);
  assert.equal(MAX_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS, 604_800_000);
  assert.equal(
    MIN_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS <
      DEFAULT_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS,
    true,
  );
  assert.equal(
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS <
      MAX_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS,
    true,
  );
  for (const action of WORKBENCH_OVERVIEW_ALERT_AUDIT_ACTIONS) {
    assert.equal(isWorkbenchOverviewAlertAuditAction(action), true);
  }
  assert.equal(isWorkbenchOverviewAlertAuditAction('receiver.rotated'), false);
  assert.equal(isWorkbenchOverviewAlertAuditAction(1), false);
});

test('audit events parse, freeze and default the path label', () => {
  const created = parseWorkbenchOverviewAlertAuditEvent(event());
  assert.deepEqual(created, {
    sequence: 1,
    at: '2026-12-31T00:00:00.000Z',
    action: 'receiver.created',
    receiver: 'oncall',
    format: 'json',
    actor: 'root@platform',
    changedFields: [],
    expiresAt: null,
    receiptStatus: null,
  });
  assert.equal(Object.isFrozen(created), true);
  assert.equal(Object.isFrozen(created.changedFields), true);

  const rotated = parseWorkbenchOverviewAlertAuditEvent(
    event({
      action: 'receiver.secret-rotated',
      changedFields: ['secret'],
      expiresAt: '2027-01-01T00:00:00.000Z',
      at: '2026-12-31T00:00:00Z',
    }),
    'entries[2]',
  );
  assert.equal(rotated.action, 'receiver.secret-rotated');
  assert.deepEqual(rotated.changedFields, ['secret']);
  assert.equal(rotated.expiresAt, '2027-01-01T00:00:00.000Z');

  const replaced = parseWorkbenchOverviewAlertAuditEvent(
    event({
      action: 'receiver.replaced',
      changedFields: ['url', 'token', 'email', 'timeoutMs'],
      format: 'email',
    }),
  );
  assert.deepEqual(replaced.changedFields, ['url', 'token', 'email', 'timeoutMs']);

  const deleted = parseWorkbenchOverviewAlertAuditEvent(
    event({ action: 'receiver.deleted', format: 'slack', actor: '' }),
  );
  assert.equal(deleted.action, 'receiver.deleted');
  assert.equal(deleted.actor, '');
});

test('audit event parsing rejects malformed shapes with 422 E_VIEW_BAD_INPUT', () => {
  const cases: readonly unknown[] = [
    null,
    [],
    'event',
    event({ extra: true }),
    event({ sequence: 0 }),
    event({ sequence: -3 }),
    event({ sequence: 1.5 }),
    event({ sequence: '1' }),
    event({ at: 1 }),
    event({ at: '2026-12-31' }),
    event({ at: '2026-12-31T00:00:00' }),
    event({ at: '2026-12-31T00:00:00.1234Z' }),
    event({ at: '2026-13-01T00:00:00.000Z' }),
    event({ at: '2026-12-31T00:00:00.000Z'.padEnd(40, '0') }),
    event({ action: 'receiver.renamed' }),
    event({ action: 7 }),
    event({ receiver: 'OnCall' }),
    event({ receiver: 'x'.repeat(33) }),
    event({ receiver: null }),
    event({ format: 'teams' }),
    event({ format: 5 }),
    event({ actor: 5 }),
    event({ actor: 'root\nplatform' }),
    event({ actor: 'a'.repeat(129) }),
    event({ changedFields: 'secret' }),
    event({ changedFields: ['secret', 'secret'] }),
    event({ changedFields: ['password'] }),
    event({ changedFields: ['secret', 5] }),
    event({ expiresAt: 'tomorrow' }),
    event({ expiresAt: 5 }),
    event({ expiresAt: '2027-01-01T00:00:00.000Z' }),
    event({ action: 'receiver.secret-rotated', changedFields: ['secret'] }),
    event({ receiptStatus: 'acknowledged' }),
    event({ action: 'delivery.replayed', receiptStatus: 'resolved' }),
    event({ action: 'receipt.recorded' }),
    event({ action: 'receipt.recorded', receiptStatus: 'unknown' }),
    event({ action: 'receipt.recorded', receiptStatus: 5 }),
    event({ action: 'receipt.recorded', receiptStatus: 'resolved', changedFields: ['url'] }),
    event({
      action: 'receipt.recorded',
      receiptStatus: 'resolved',
      expiresAt: '2027-01-01T00:00:00.000Z',
    }),
  ];
  for (const candidate of cases) {
    assert.throws(
      () => parseWorkbenchOverviewAlertAuditEvent(candidate, 'entries[0]'),
      (error: unknown) => badInputWith(error, 'entries[0]'),
      JSON.stringify(candidate),
    );
  }
});

test('receipt audit events carry the receipt state while legacy events default to null', () => {
  const receiptEvent = parseWorkbenchOverviewAlertAuditEvent(
    event({
      action: 'receipt.recorded',
      receiptStatus: 'acknowledged',
      actor: 'receipt:oncall',
    }),
  );
  assert.equal(receiptEvent.action, 'receipt.recorded');
  assert.equal(receiptEvent.receiptStatus, 'acknowledged');
  assert.equal(receiptEvent.actor, 'receipt:oncall');
  assert.deepEqual(receiptEvent.changedFields, []);

  const legacy = event();
  delete legacy['receiptStatus'];
  const parsedLegacy = parseWorkbenchOverviewAlertAuditEvent(legacy);
  assert.equal(parsedLegacy.receiptStatus, null);
  for (const status of ['acknowledged', 'resolved', 'rejected']) {
    const parsed = parseWorkbenchOverviewAlertAuditEvent(
      event({ action: 'receipt.recorded', receiptStatus: status }),
    );
    assert.equal(parsed.receiptStatus, status);
  }
});

test('audit event lists parse with bounds and indexed error paths', () => {
  const parsed = parseWorkbenchOverviewAlertAuditEvents([
    event(),
    event({ sequence: 2, action: 'receiver.deleted' }),
  ]);
  assert.equal(parsed.length, 2);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(parsed[1]!.action, 'receiver.deleted');

  assert.throws(() => parseWorkbenchOverviewAlertAuditEvents('events'), (error: unknown) => isBadInput(error));
  assert.throws(
    () => parseWorkbenchOverviewAlertAuditEvents({ events: [] }),
    (error: unknown) => isBadInput(error),
  );
  const oversized = Array.from({ length: MAX_WORKBENCH_OVERVIEW_ALERT_AUDIT_EVENTS + 1 }, () => event());
  assert.throws(
    () => parseWorkbenchOverviewAlertAuditEvents(oversized),
    (error: unknown) => badInputMatching(error, /at most 200 audit events/),
  );
  assert.throws(
    () => parseWorkbenchOverviewAlertAuditEvents([event(), event({ sequence: 0 })]),
    (error: unknown) => badInputWith(error, 'events[1]'),
  );
});

test('rotation windows default and reject out-of-range requests', () => {
  assert.equal(
    parseWorkbenchOverviewAlertSecretRotationWindowMs(undefined),
    DEFAULT_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS,
  );
  assert.equal(
    parseWorkbenchOverviewAlertSecretRotationWindowMs(MIN_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS),
    MIN_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS,
  );
  assert.equal(
    parseWorkbenchOverviewAlertSecretRotationWindowMs(MAX_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS),
    MAX_WORKBENCH_OVERVIEW_ALERT_SECRET_ROTATION_WINDOW_MS,
  );
  const rejected: readonly unknown[] = [
    null,
    '60000',
    0,
    59_999,
    604_800_001,
    90_000.5,
    Number.NaN,
    Number.MAX_SAFE_INTEGER + 1,
  ];
  for (const candidate of rejected) {
    assert.throws(
      () => parseWorkbenchOverviewAlertSecretRotationWindowMs(candidate),
      (error: unknown) => badInputMatching(error, /windowMs must be an integer between/),
      String(candidate),
    );
  }
});

test('receiver field diffs are sanitized, ordered and value-free', () => {
  const base = receiver();
  assert.deepEqual(workbenchOverviewAlertReceiverChangedFields(base, receiver()), []);
  assert.equal(
    Object.isFrozen(workbenchOverviewAlertReceiverChangedFields(base, receiver())),
    true,
  );

  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ url: 'https://other.example.test/hook' })),
    ['url'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ token: 'bearer-token' })),
    ['token'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ secret: 'secret-two' })),
    ['secret'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ secret: null })),
    ['secret'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(
      base,
      receiver({ email: { host: 'mail.example.test' } }),
    ),
    ['email'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(
      receiver({ email: { host: 'mail.example.test' } }),
      receiver({ email: { host: 'mail2.example.test' } }),
    ),
    ['email'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(
      receiver({ email: { host: 'mail.example.test' } }),
      receiver({ email: { host: 'mail.example.test' } }),
    ),
    [],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ timeoutMs: 1 })),
    ['timeoutMs'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ maxAttempts: 1 })),
    ['maxAttempts'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ baseDelayMs: 1 })),
    ['baseDelayMs'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ retryJitterMs: 1 })),
    ['retryJitterMs'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(base, receiver({ repeatIntervalMs: 1 })),
    ['repeatIntervalMs'],
  );
  assert.deepEqual(
    workbenchOverviewAlertReceiverChangedFields(
      receiver(),
      {
        format: 'email',
        url: null,
        token: 'tok',
        secret: null,
        email: { host: 'mail.example.test' },
        timeoutMs: 1,
        maxAttempts: 1,
        baseDelayMs: 1,
        retryJitterMs: 1,
        repeatIntervalMs: 1,
      },
    ),
    [
      'format',
      'url',
      'token',
      'secret',
      'email',
      'timeoutMs',
      'maxAttempts',
      'baseDelayMs',
      'retryJitterMs',
      'repeatIntervalMs',
    ],
  );
});
