import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTOR_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTIONS,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_SOURCES,
  filterWorkbenchDownloadApprovalNotifyAuditEvents,
  isWorkbenchDownloadApprovalNotifyAuditAction,
  isWorkbenchDownloadApprovalNotifySecretSource,
  parseWorkbenchDownloadApprovalNotifyAuditEvent,
  parseWorkbenchDownloadApprovalNotifyAuditEvents,
  parseWorkbenchDownloadApprovalNotifyAuditQuery,
  type WorkbenchDownloadApprovalNotifyAuditEvent,
} from '../src/download-approval-notify-audit.ts';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_OPERATOR_SECRET_LENGTH,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  generateWorkbenchDownloadApprovalNotificationSecret,
  isWorkbenchDownloadApprovalNotificationSecretFingerprint,
  parseWorkbenchDownloadApprovalNotificationOperatorSecret,
  workbenchDownloadApprovalNotificationSecretFingerprint,
} from '../src/download-approval-notifications.ts';

function isBadInput(error: unknown): boolean {
  return (
    error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422
  );
}

function event(
  overrides: Partial<WorkbenchDownloadApprovalNotifyAuditEvent> = {},
): WorkbenchDownloadApprovalNotifyAuditEvent {
  return {
    sequence: 1,
    at: '2027-01-01T00:00:00.000Z',
    action: 'secret.rotated',
    target: 'ops',
    actor: 'root@platform',
    source: 'generated',
    windowMs: 60_000,
    fingerprint: 'sha256:0123456789abcdef',
    previousFingerprint: 'sha256:fedcba9876543210',
    expiresAt: '2027-01-01T00:01:00.000Z',
    ...overrides,
  };
}

test('operator secret parser accepts absent and visible secrets and rejects malformed ones', () => {
  assert.equal(parseWorkbenchDownloadApprovalNotificationOperatorSecret(undefined), null);
  const shortest = 'a'.repeat(MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_OPERATOR_SECRET_LENGTH);
  assert.equal(parseWorkbenchDownloadApprovalNotificationOperatorSecret(shortest), shortest);
  const longest = 'z'.repeat(512);
  assert.equal(parseWorkbenchDownloadApprovalNotificationOperatorSecret(longest), longest);
  const visible = `${'k'.repeat(31)}!`;
  assert.equal(parseWorkbenchDownloadApprovalNotificationOperatorSecret(visible), visible);
  for (const bad of [
    5,
    null,
    {},
    '',
    'short-secret',
    'a'.repeat(31),
    'a'.repeat(513),
    `${'a'.repeat(31)} `,
    `${'a'.repeat(31)}\u007f`,
  ]) {
    assert.throws(
      () => parseWorkbenchDownloadApprovalNotificationOperatorSecret(bad),
      (error: unknown) =>
        isBadInput(error) &&
        /secret must be a visible ASCII string of 32 to 512 characters/.test(
          (error as NovaError).message,
        ),
      `candidate ${JSON.stringify(bad)}`,
    );
  }
});

test('generated signing secrets carry the generated prefix and 192 random bits', () => {
  const first = generateWorkbenchDownloadApprovalNotificationSecret();
  const second = generateWorkbenchDownloadApprovalNotificationSecret();
  assert.match(first, /^dlsec_[0-9a-f]{48}$/);
  assert.match(second, /^dlsec_[0-9a-f]{48}$/);
  assert.notEqual(first, second);
});

test('secret fingerprints are stable, distinct and non-reversible', () => {
  const fingerprint = workbenchDownloadApprovalNotificationSecretFingerprint('dlsec_first');
  assert.match(fingerprint, /^sha256:[0-9a-f]{16}$/);
  assert.equal(
    workbenchDownloadApprovalNotificationSecretFingerprint('dlsec_first'),
    fingerprint,
  );
  assert.notEqual(
    workbenchDownloadApprovalNotificationSecretFingerprint('dlsec_second'),
    fingerprint,
  );
  assert.equal(fingerprint.includes('dlsec_first'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationSecretFingerprint(fingerprint), true);
  for (const bad of [null, 5, '', 'sha256:', 'sha256:xyz', `sha256:${'A'.repeat(16)}`, `${fingerprint}0`]) {
    assert.equal(isWorkbenchDownloadApprovalNotificationSecretFingerprint(bad), false);
  }
});

test('rotation audit event parser accepts a well-formed event and freezes it', () => {
  const parsed = parseWorkbenchDownloadApprovalNotifyAuditEvent(event());
  assert.deepEqual(parsed, event());
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(parsed.action, 'secret.rotated');
  assert.equal(parsed.source, 'generated');
});

test('rotation audit event parser rejects malformed fields with 422', () => {
  const invalid: Array<[unknown, RegExp]> = [
    ['nope', /event must be a JSON object/],
    [[], /event must be a JSON object/],
    [{ ...event(), extra: true }, /event\.extra is not a supported field/],
    [{ ...event(), sequence: 0 }, /event\.sequence must be a positive integer/],
    [{ ...event(), sequence: 1.5 }, /event\.sequence must be a positive integer/],
    [{ ...event(), sequence: '1' }, /event\.sequence must be a positive integer/],
    [{ ...event(), at: 'yesterday' }, /event\.at must be an ISO 8601 UTC timestamp/],
    [{ ...event(), at: '2027-01-01T00:00:00Z0' }, /event\.at must be an ISO 8601 UTC timestamp/],
    [{ ...event(), action: 'secret.deleted' }, /event\.action must be one of secret\.rotated/],
    [{ ...event(), target: 'Ops' }, /event\.target must be a lower-case notification target identifier/],
    [{ ...event(), actor: 5 }, /event\.actor must be a string of at most 128 printable characters/],
    [
      { ...event(), actor: 'a'.repeat(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTOR_LENGTH + 1) },
      /event\.actor must be a string of at most 128 printable characters/,
    ],
    [{ ...event(), actor: 'bad\u0000actor' }, /event\.actor must be a string of at most 128 printable characters/],
    [{ ...event(), source: 'imported' }, /event\.source must be one of generated, operator/],
    [
      { ...event(), windowMs: MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS - 1 },
      /event\.windowMs must be an integer between 60000 and 604800000/,
    ],
    [
      {
        ...event(),
        windowMs: MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS + 1,
      },
      /event\.windowMs must be an integer between 60000 and 604800000/,
    ],
    [{ ...event(), windowMs: 60_000.5 }, /event\.windowMs must be an integer between 60000 and 604800000/],
    [{ ...event(), windowMs: '60000' }, /event\.windowMs must be an integer between 60000 and 604800000/],
    [{ ...event(), fingerprint: 'sha256:short' }, /event\.fingerprint must be a sha256 secret fingerprint/],
    [
      { ...event(), previousFingerprint: null },
      /event\.previousFingerprint must be a sha256 secret fingerprint/,
    ],
    [{ ...event(), expiresAt: '2027-01-01' }, /event\.expiresAt must be an ISO 8601 UTC timestamp/],
  ];
  for (const [candidate, pattern] of invalid) {
    assert.throws(
      () => parseWorkbenchDownloadApprovalNotifyAuditEvent(candidate),
      (error: unknown) => isBadInput(error) && pattern.test((error as NovaError).message),
      JSON.stringify(candidate),
    );
  }
});

test('rotation audit event list parser bounds the array and reports element paths', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalNotifyAuditEvents([]), []);
  const many = Array.from(
    { length: MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS },
    (_value, index) => event({ sequence: index + 1 }),
  );
  assert.equal(parseWorkbenchDownloadApprovalNotifyAuditEvents(many).length, many.length);
  assert.throws(
    () => parseWorkbenchDownloadApprovalNotifyAuditEvents('nope'),
    (error: unknown) => isBadInput(error) && /rotation audit events must be an array/.test(
      (error as NovaError).message,
    ),
  );
  assert.throws(
    () => parseWorkbenchDownloadApprovalNotifyAuditEvents([...many, event({ sequence: 201 })]),
    (error: unknown) =>
      isBadInput(error) && /at most 200 rotation audit events are supported/.test(
        (error as NovaError).message,
      ),
  );
  assert.throws(
    () => parseWorkbenchDownloadApprovalNotifyAuditEvents([event(), event({ target: 'bad target' })]),
    (error: unknown) =>
      isBadInput(error) && /events\[1\]\.target must be a lower-case notification target identifier/.test(
        (error as NovaError).message,
      ),
  );
});

test('rotation audit query parser resolves defaults and validates every field', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalNotifyAuditQuery({}), {
    limit: 50,
    before: null,
    target: null,
    actor: null,
    source: null,
  });
  assert.deepEqual(
    parseWorkbenchDownloadApprovalNotifyAuditQuery({
      limit: '10',
      before: 7,
      target: 'ops',
      actor: 'root@platform',
      source: 'operator',
    }),
    { limit: 10, before: 7, target: 'ops', actor: 'root@platform', source: 'operator' },
  );
  assert.equal(parseWorkbenchDownloadApprovalNotifyAuditQuery({ limit: 200 }).limit, 200);
  assert.equal(parseWorkbenchDownloadApprovalNotifyAuditQuery({ limit: null }).limit, 50);
  assert.equal(parseWorkbenchDownloadApprovalNotifyAuditQuery({ before: null }).before, null);
  assert.equal(parseWorkbenchDownloadApprovalNotifyAuditQuery({ before: '1' }).before, 1);

  const invalid: Array<[Record<string, unknown>, RegExp]> = [
    [{ limit: '0' }, /limit must be an integer between 1 and 200/],
    [{ limit: 201 }, /limit must be an integer between 1 and 200/],
    [{ limit: 0 }, /limit must be an integer between 1 and 200/],
    [{ limit: '1.5' }, /limit must be an integer between 1 and 200/],
    [{ limit: 'many' }, /limit must be an integer between 1 and 200/],
    [{ before: '0' }, /before must be an integer between 1 and 9007199254740991/],
    [{ before: -1 }, /before must be an integer between 1 and 9007199254740991/],
    [{ before: 'x' }, /before must be an integer between 1 and 9007199254740991/],
    [{ before: 1.5 }, /before must be an integer between 1 and 9007199254740991/],
    [{ before: Number.MAX_SAFE_INTEGER + 1 }, /before must be an integer between 1 and 9007199254740991/],
    [{ target: 'Ops' }, /target must be a lower-case notification target identifier/],
    [{ actor: '' }, /actor must be a non-empty string of at most 128 printable characters/],
    [
      { actor: 'a'.repeat(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTOR_LENGTH + 1) },
      /actor must be a non-empty string of at most 128 printable characters/,
    ],
    [{ actor: 'bad\u0007actor' }, /actor must be a non-empty string of at most 128 printable characters/],
    [{ source: 'imported' }, /source must be one of generated, operator/],
  ];
  for (const [input, pattern] of invalid) {
    assert.throws(
      () => parseWorkbenchDownloadApprovalNotifyAuditQuery(input),
      (error: unknown) => isBadInput(error) && pattern.test((error as NovaError).message),
      JSON.stringify(input),
    );
  }
});

test('rotation audit filters by target, actor and source and walks exclusive sequence cursors', () => {
  const events: WorkbenchDownloadApprovalNotifyAuditEvent[] = [
    event({ sequence: 5, target: 'ops', actor: 'alice', source: 'operator' }),
    event({ sequence: 4, target: 'billing', actor: 'alice', source: 'generated' }),
    event({ sequence: 3, target: 'ops', actor: 'bob', source: 'generated' }),
    event({ sequence: 2, target: 'ops', actor: 'alice', source: 'generated' }),
    event({ sequence: 1, target: 'ops', actor: 'alice', source: 'generated' }),
  ];
  const all = filterWorkbenchDownloadApprovalNotifyAuditEvents(
    events,
    parseWorkbenchDownloadApprovalNotifyAuditQuery({}),
  );
  assert.deepEqual(all.events.map((entry) => entry.sequence), [5, 4, 3, 2, 1]);
  assert.equal(all.total, 5);
  assert.equal(all.matched, 5);
  assert.equal(all.nextBefore, null);

  const firstPage = filterWorkbenchDownloadApprovalNotifyAuditEvents(
    events,
    parseWorkbenchDownloadApprovalNotifyAuditQuery({ limit: 2 }),
  );
  assert.deepEqual(firstPage.events.map((entry) => entry.sequence), [5, 4]);
  assert.equal(firstPage.nextBefore, 4);
  const secondPage = filterWorkbenchDownloadApprovalNotifyAuditEvents(
    events,
    parseWorkbenchDownloadApprovalNotifyAuditQuery({ limit: 2, before: 4 }),
  );
  assert.deepEqual(secondPage.events.map((entry) => entry.sequence), [3, 2]);
  assert.equal(secondPage.nextBefore, 2);
  assert.equal(secondPage.matched, 5);
  assert.equal(secondPage.total, 5);
  const lastPage = filterWorkbenchDownloadApprovalNotifyAuditEvents(
    events,
    parseWorkbenchDownloadApprovalNotifyAuditQuery({ limit: 2, before: 2 }),
  );
  assert.deepEqual(lastPage.events.map((entry) => entry.sequence), [1]);
  assert.equal(lastPage.nextBefore, null);

  const filtered = filterWorkbenchDownloadApprovalNotifyAuditEvents(
    events,
    parseWorkbenchDownloadApprovalNotifyAuditQuery({
      target: 'ops',
      actor: 'alice',
      source: 'generated',
    }),
  );
  assert.deepEqual(filtered.events.map((entry) => entry.sequence), [2, 1]);
  assert.equal(filtered.matched, 2);
  assert.equal(filtered.total, 5);

  const noMatch = filterWorkbenchDownloadApprovalNotifyAuditEvents(
    events,
    parseWorkbenchDownloadApprovalNotifyAuditQuery({ source: 'operator', target: 'billing' }),
  );
  assert.deepEqual(noMatch.events, []);
  assert.equal(noMatch.nextBefore, null);
  assert.equal(noMatch.matched, 0);
  assert.equal(noMatch.total, 5);
});

test('rotation audit action and source guards recognise every declared member', () => {
  for (const action of WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_ACTIONS) {
    assert.equal(isWorkbenchDownloadApprovalNotifyAuditAction(action), true);
  }
  for (const source of WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_SOURCES) {
    assert.equal(isWorkbenchDownloadApprovalNotifySecretSource(source), true);
  }
  for (const bad of [null, 5, '', 'secret.updated', 'GENERATED']) {
    assert.equal(isWorkbenchDownloadApprovalNotifyAuditAction(bad), false);
    assert.equal(isWorkbenchDownloadApprovalNotifySecretSource(bad), false);
  }
});
