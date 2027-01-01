import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovaError } from '../src/errors.ts';
import type { WorkbenchDownloadApproval } from '../src/download-approvals.ts';
import { createHmac } from 'node:crypto';
import {
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_LIST_LIMIT,
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_LIST_LIMIT,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_ACTOR_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_NOTE_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SEARCH_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGETS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID_LENGTH,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_STATES,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENTS,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_STATUSES,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS,
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_PREFIX,
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMAT,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMATS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_PAGERDUTY_ROUTING_KEY_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_CHANNEL_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_ICON_EMOJI_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_USERNAME_LENGTH,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_PAGERDUTY_ROUTING_KEY_LENGTH,
  attachWorkbenchDownloadApprovalNotificationPagerDutyRoutingKey,
  buildWorkbenchDownloadApprovalNotification,
  buildWorkbenchDownloadApprovalNotificationPagerDutyPayload,
  buildWorkbenchDownloadApprovalNotificationSlackPayload,
  filterWorkbenchDownloadApprovalNotifications,
  isWorkbenchDownloadApprovalNotificationFormat,
  renderWorkbenchDownloadApprovalNotificationBody,
  isWorkbenchDownloadApprovalNotificationDeliveryId,
  isWorkbenchDownloadApprovalNotificationDeliveryState,
  isWorkbenchDownloadApprovalNotificationEvent,
  isWorkbenchDownloadApprovalNotificationReceiptStatus,
  isWorkbenchDownloadApprovalNotificationTargetId,
  parseWorkbenchDownloadApprovalNotificationListQuery,
  parseWorkbenchDownloadApprovalNotificationReceipt,
  parseWorkbenchDownloadApprovalNotificationReceiptInput,
  parseWorkbenchDownloadApprovalNotificationReceiptTimestamp,
  parseWorkbenchDownloadApprovalNotificationSecretRotationWindowMs,
  parseWorkbenchDownloadApprovalNotificationSignatureTimestamp,
  resolveWorkbenchDownloadApprovalNotificationReceipt,
  summarizeWorkbenchDownloadApprovalNotifications,
  verifyWorkbenchDownloadApprovalNotificationReceiptSignature,
  verifyWorkbenchDownloadApprovalNotificationSignature,
  workbenchDownloadApprovalNotificationReceiptSignature,
  workbenchDownloadApprovalNotificationReceiptSignatureInput,
  workbenchDownloadApprovalNotificationSignature,
  workbenchDownloadApprovalNotificationSignatureInput,
  type WorkbenchDownloadApprovalNotificationEntry,
  type WorkbenchDownloadApprovalNotificationReceipt,
} from '../src/download-approval-notifications.ts';

function badInput(fn: () => unknown, pattern: RegExp): void {
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_BAD_INPUT' &&
      error.status === 422 &&
      pattern.test(error.detail ?? ''),
  );
}

function approval(overrides: Partial<WorkbenchDownloadApproval> = {}): WorkbenchDownloadApproval {
  return {
    approvalId: 'dlv-0123456789abcdef',
    kind: 'overview-history-export',
    fingerprint: 'a'.repeat(24),
    subject: 'overview-history-export since=1',
    requestedBy: 'alice@ops',
    requestedAt: 1_000,
    expiresAt: 61_000,
    requiredApprovals: 2,
    state: 'pending',
    decidedBy: null,
    decidedAt: null,
    reason: null,
    decisions: [{ actor: 'bob@ops', decision: 'approve', reason: 'audited', at: 1_500 }],
    consumedAt: null,
    ...overrides,
  };
}

function entry(
  overrides: Partial<WorkbenchDownloadApprovalNotificationEntry> = {},
): WorkbenchDownloadApprovalNotificationEntry {
  return {
    deliveryId: 'dln-0123456789abcdef',
    targetId: 'default',
    approvalId: 'dlv-0123456789abcdef',
    kind: 'overview-history-export',
    event: 'requested',
    state: 'pending',
    attempts: 0,
    maxAttempts: 5,
    createdAt: 1_000,
    nextAttemptAt: 1_000,
    lastAttemptAt: null,
    deliveredAt: null,
    lastStatusCode: null,
    lastError: null,
    body: '{}',
    receipt: null,
    ...overrides,
  };
}

test('notification constants and validators accept only closed values', () => {
  assert.deepEqual([...WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENTS], [
    'requested',
    'approved',
    'rejected',
    'withdrawn',
  ]);
  assert.deepEqual([...WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_STATES], [
    'pending',
    'delivered',
    'dead',
    'cancelled',
  ]);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATIONS, 128);
  assert.equal(DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_LIST_LIMIT, 50);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_LIST_LIMIT, 200);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SEARCH_LENGTH, 128);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGETS, 8);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_LENGTH, 512);
  assert.equal(
    WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER,
    'x-nova-download-approval-signature',
  );
  assert.equal(
    WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER,
    'x-nova-download-approval-signature-previous',
  );
  assert.equal(DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID, 'default');
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID_LENGTH, 32);

  for (const event of WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENTS) {
    assert.equal(isWorkbenchDownloadApprovalNotificationEvent(event), true);
  }
  assert.equal(isWorkbenchDownloadApprovalNotificationEvent('expired'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationEvent(7), false);

  for (const state of WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_STATES) {
    assert.equal(isWorkbenchDownloadApprovalNotificationDeliveryState(state), true);
  }
  assert.equal(isWorkbenchDownloadApprovalNotificationDeliveryState('suppressed'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationDeliveryState(null), false);

  assert.equal(isWorkbenchDownloadApprovalNotificationDeliveryId('dln-0123456789abcdef'), true);
  assert.equal(isWorkbenchDownloadApprovalNotificationDeliveryId('dln-0123456789ABCDEF'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationDeliveryId('dlv-0123456789abcdef'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationDeliveryId('dln-0123'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationDeliveryId(12), false);

  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId('default'), true);
  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId('security-team-1'), true);
  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId('0'), true);
  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId(''), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId('Ops'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId('-ops'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId('ops_team'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId('a'.repeat(33)), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationTargetId(7), false);
});

test('notification payload snapshots the approval and copies its decisions', () => {
  const source = approval();
  const payload = buildWorkbenchDownloadApprovalNotification(
    source,
    'approved',
    'bob@ops',
    'audited export',
    1_500,
  );
  assert.deepEqual(payload, {
    event: 'approved',
    approvalId: 'dlv-0123456789abcdef',
    kind: 'overview-history-export',
    state: 'pending',
    subject: 'overview-history-export since=1',
    fingerprint: 'a'.repeat(24),
    requestedBy: 'alice@ops',
    requestedAt: 1_000,
    expiresAt: 61_000,
    requiredApprovals: 2,
    decisions: [{ actor: 'bob@ops', decision: 'approve', reason: 'audited', at: 1_500 }],
    actor: 'bob@ops',
    reason: 'audited export',
    occurredAt: 1_500,
  });
  assert.equal(Object.isFrozen(payload), true);
  assert.equal(Object.isFrozen(payload.decisions), true);
  assert.equal(Object.isFrozen(payload.decisions[0]), true);
  assert.notEqual(payload.decisions[0], source.decisions[0]);
  const withoutDecisions = buildWorkbenchDownloadApprovalNotification(
    approval({ decisions: [], state: 'withdrawn' }),
    'withdrawn',
    'alice@ops',
    null,
    1_600,
  );
  assert.deepEqual(withoutDecisions.decisions, []);
  assert.equal(withoutDecisions.state, 'withdrawn');
  assert.equal(withoutDecisions.reason, null);
});

test('notification listing query parses defaults, filters and window values', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalNotificationListQuery({}), {
    state: null,
    approvalId: null,
    event: null,
    kind: null,
    target: null,
    q: null,
    limit: 50,
    offset: 0,
  });
  assert.deepEqual(
    parseWorkbenchDownloadApprovalNotificationListQuery({
      state: 'dead',
      approvalId: 'dlv-0123456789abcdef',
      event: 'approved',
      kind: 'transcript-export',
      target: 'security-team',
      q: 'Security',
      limit: '25',
      offset: 4,
    }),
    {
      state: 'dead',
      approvalId: 'dlv-0123456789abcdef',
      event: 'approved',
      kind: 'transcript-export',
      target: 'security-team',
      q: 'Security',
      limit: 25,
      offset: 4,
    },
  );
  assert.deepEqual(
    parseWorkbenchDownloadApprovalNotificationListQuery({
      state: null,
      approvalId: null,
      event: null,
      kind: null,
      target: null,
      q: null,
      limit: 200,
    }),
    {
      state: null,
      approvalId: null,
      event: null,
      kind: null,
      target: null,
      q: null,
      limit: 200,
      offset: 0,
    },
  );

  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationListQuery(
        null as unknown as Parameters<typeof parseWorkbenchDownloadApprovalNotificationListQuery>[0],
      ),
    /query must be a JSON object/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationListQuery(
        [] as unknown as Parameters<typeof parseWorkbenchDownloadApprovalNotificationListQuery>[0],
      ),
    /query must be a JSON object/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationListQuery({
        scope: 'all',
      } as unknown as Parameters<typeof parseWorkbenchDownloadApprovalNotificationListQuery>[0]),
    /query\.scope is not a supported filter/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ state: 'suppressed' }),
    /query\.state must be one of pending, delivered, dead, cancelled/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ approvalId: 'dlv-1' }),
    /query\.approvalId must be a well-formed download approval identifier/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ event: 'expired' }),
    /query\.event must be one of requested, approved, rejected, withdrawn/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ kind: 'overview-export' }),
    /query\.kind must be one of overview-history-export, alarm-activity-export, transcript-export, download-approval-export/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ target: 'Security' }),
    /query\.target must be a lower-case notification target identifier of 1\.\.32 characters/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ target: 'a'.repeat(33) }),
    /query\.target must be a lower-case notification target identifier of 1\.\.32 characters/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ target: 5 as unknown as string }),
    /query\.target must be a lower-case notification target identifier of 1\.\.32 characters/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ limit: 0 }),
    /query\.limit must be an integer between 1 and 200/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ limit: '201' }),
    /query\.limit must be an integer between 1 and 200/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ limit: 'many' }),
    /query\.limit must be an integer between 1 and 200/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ limit: 1.5 }),
    /query\.limit must be an integer between 1 and 200/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ q: '' }),
    /query\.q must be a non-empty string of at most 128 characters/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ q: 'a'.repeat(129) }),
    /query\.q must be a non-empty string of at most 128 characters/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ q: 7 as unknown as string }),
    /query\.q must be a non-empty string of at most 128 characters/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ offset: -1 }),
    /query\.offset must be an integer between 0 and/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ offset: 'later' }),
    /query\.offset must be an integer between 0 and/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationListQuery({ offset: 1.5 }),
    /query\.offset must be an integer between 0 and/,
  );
});

test('notification listing filters by delivery state, approval and event and pages the result', () => {
  const listing = [
    entry({ deliveryId: 'dln-0000000000000004', event: 'withdrawn', state: 'pending' }),
    entry({
      deliveryId: 'dln-0000000000000003',
      event: 'rejected',
      state: 'dead',
      approvalId: 'dlv-1111111111111111',
    }),
    entry({ deliveryId: 'dln-0000000000000002', event: 'approved', state: 'delivered' }),
    entry({
      deliveryId: 'dln-0000000000000001',
      event: 'requested',
      state: 'pending',
      approvalId: 'dlv-1111111111111111',
    }),
  ];
  const all = filterWorkbenchDownloadApprovalNotifications(listing, {
    state: null,
    approvalId: null,
    event: null,
    kind: null,
    target: null,
    q: null,
    limit: 2,
    offset: 1,
  });
  assert.deepEqual(
    all.notifications.map((item) => item.deliveryId),
    ['dln-0000000000000003', 'dln-0000000000000002'],
  );
  assert.equal(all.total, 4);
  assert.equal(all.limit, 2);
  assert.equal(all.offset, 1);
  assert.equal(Object.isFrozen(all), true);
  assert.equal(Object.isFrozen(all.notifications), true);

  const pending = filterWorkbenchDownloadApprovalNotifications(listing, {
    state: 'pending',
    approvalId: null,
    event: null,
    kind: null,
    target: null,
    q: null,
    limit: 50,
    offset: 0,
  });
  assert.equal(pending.total, 2);
  assert.deepEqual(
    pending.notifications.map((item) => item.deliveryId),
    ['dln-0000000000000004', 'dln-0000000000000001'],
  );

  const byApproval = filterWorkbenchDownloadApprovalNotifications(listing, {
    state: null,
    approvalId: 'dlv-1111111111111111',
    event: null,
    kind: null,
    target: null,
    q: null,
    limit: 50,
    offset: 0,
  });
  assert.equal(byApproval.total, 2);

  const byEvent = filterWorkbenchDownloadApprovalNotifications(listing, {
    state: null,
    approvalId: null,
    event: 'approved',
    kind: null,
    target: null,
    q: null,
    limit: 50,
    offset: 0,
  });
  assert.deepEqual(
    byEvent.notifications.map((item) => item.deliveryId),
    ['dln-0000000000000002'],
  );

  const byKind = filterWorkbenchDownloadApprovalNotifications(
    [
      ...listing,
      entry({
        deliveryId: 'dln-0000000000000005',
        approvalId: 'dlv-2222222222222222',
        kind: 'transcript-export',
        event: 'requested',
        state: 'delivered',
      }),
    ],
    {
      state: null,
      approvalId: null,
      event: null,
      kind: 'transcript-export',
      target: null,
      q: null,
      limit: 50,
      offset: 0,
    },
  );
  assert.equal(byKind.total, 1);
  assert.deepEqual(
    byKind.notifications.map((item) => item.deliveryId),
    ['dln-0000000000000005'],
  );

  const missingKind = filterWorkbenchDownloadApprovalNotifications(listing, {
    state: null,
    approvalId: null,
    event: null,
    kind: 'alarm-activity-export',
    target: null,
    q: null,
    limit: 50,
    offset: 0,
  });
  assert.equal(missingKind.total, 0);
  assert.deepEqual(missingKind.notifications, []);

  const empty = filterWorkbenchDownloadApprovalNotifications([], {
    state: 'dead',
    approvalId: 'dlv-0123456789abcdef',
    event: 'requested',
    kind: null,
    target: null,
    q: null,
    limit: 1,
    offset: 0,
  });
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.notifications, []);

  const byTarget = filterWorkbenchDownloadApprovalNotifications(
    [
      ...listing,
      entry({
        deliveryId: 'dln-0000000000000006',
        targetId: 'security-team',
        approvalId: 'dlv-2222222222222222',
        event: 'requested',
        state: 'delivered',
      }),
    ],
    {
      state: null,
      approvalId: null,
      event: null,
      kind: null,
      target: 'security-team',
      q: null,
      limit: 50,
      offset: 0,
    },
  );
  assert.equal(byTarget.total, 1);
  assert.deepEqual(
    byTarget.notifications.map((item) => item.deliveryId),
    ['dln-0000000000000006'],
  );

  const combined = filterWorkbenchDownloadApprovalNotifications(
    [
      ...listing,
      entry({
        deliveryId: 'dln-0000000000000007',
        targetId: 'security-team',
        approvalId: 'dlv-2222222222222222',
        event: 'approved',
        state: 'delivered',
      }),
    ],
    {
      state: 'delivered',
      approvalId: 'dlv-2222222222222222',
      event: 'approved',
      kind: 'overview-history-export',
      target: 'security-team',
      q: null,
      limit: 50,
      offset: 0,
    },
  );
  assert.deepEqual(
    combined.notifications.map((item) => item.deliveryId),
    ['dln-0000000000000007'],
  );
});

test('notification listing searches metadata, errors and payload case-insensitively', () => {
  const listing = [
    entry({
      deliveryId: 'dln-1111111111111111',
      targetId: 'security-team',
      approvalId: 'dlv-aaaaaaaaaaaaaaaa',
      event: 'requested',
      state: 'dead',
      lastError: 'webhook responded 500: hook down',
      body: JSON.stringify({
        event: 'requested',
        approvalId: 'dlv-aaaaaaaaaaaaaaaa',
        subject: 'overview-history-export since=1',
        requestedBy: 'alice@ops',
        reason: null,
      }),
    }),
    entry({
      deliveryId: 'dln-2222222222222222',
      targetId: 'approvers',
      approvalId: 'dlv-bbbbbbbbbbbbbbbb',
      kind: 'transcript-export',
      event: 'approved',
      state: 'delivered',
      body: JSON.stringify({
        event: 'approved',
        approvalId: 'dlv-bbbbbbbbbbbbbbbb',
        subject: 'transcript-export since=2',
        requestedBy: 'carol@ops',
        reason: 'Audited Export',
      }),
    }),
  ];
  const query = {
    state: null,
    approvalId: null,
    event: null,
    kind: null,
    target: null,
    q: null,
    limit: 50,
    offset: 0,
  };
  const search = (q: string) =>
    filterWorkbenchDownloadApprovalNotifications(listing, { ...query, q });

  assert.deepEqual(
    search('SECURITY').notifications.map((item) => item.deliveryId),
    ['dln-1111111111111111'],
  );
  assert.deepEqual(
    search('DLN-2222').notifications.map((item) => item.deliveryId),
    ['dln-2222222222222222'],
  );
  assert.deepEqual(
    search('dlv-aaaa').notifications.map((item) => item.deliveryId),
    ['dln-1111111111111111'],
  );
  assert.deepEqual(
    search('transcript').notifications.map((item) => item.deliveryId),
    ['dln-2222222222222222'],
  );
  assert.deepEqual(
    search('APPROVED').notifications.map((item) => item.deliveryId),
    ['dln-2222222222222222'],
  );
  assert.deepEqual(
    search('DELIVERED').notifications.map((item) => item.deliveryId),
    ['dln-2222222222222222'],
  );
  assert.deepEqual(
    search('hook down').notifications.map((item) => item.deliveryId),
    ['dln-1111111111111111'],
  );
  assert.deepEqual(
    search('audited export').notifications.map((item) => item.deliveryId),
    ['dln-2222222222222222'],
  );
  assert.equal(search('missing-needle').total, 0);
  assert.deepEqual(search('missing-needle').notifications, []);
  const narrowed = filterWorkbenchDownloadApprovalNotifications(listing, {
    ...query,
    target: 'approvers',
    q: 'security',
  });
  assert.equal(narrowed.total, 0);
  const unmatchableError = filterWorkbenchDownloadApprovalNotifications(
    [entry({ lastError: null, body: '{}' })],
    { ...query, q: 'hook' },
  );
  assert.equal(unmatchableError.total, 0);
  const paged = filterWorkbenchDownloadApprovalNotifications(listing, {
    ...query,
    q: 'ops',
    limit: 1,
    offset: 1,
  });
  assert.equal(paged.total, 2);
  assert.deepEqual(
    paged.notifications.map((item) => item.deliveryId),
    ['dln-2222222222222222'],
  );
});

test('target summaries count every delivery state across retained entries and configured targets', () => {
  const listing = [
    entry({ deliveryId: 'dln-0000000000000001', targetId: 'zeta', state: 'pending' }),
    entry({ deliveryId: 'dln-0000000000000002', targetId: 'alpha', state: 'delivered' }),
    entry({ deliveryId: 'dln-0000000000000003', targetId: 'alpha', state: 'dead' }),
    entry({ deliveryId: 'dln-0000000000000004', targetId: 'alpha', state: 'cancelled' }),
    entry({ deliveryId: 'dln-0000000000000005', targetId: 'removed', state: 'dead' }),
  ];
  const summaries = summarizeWorkbenchDownloadApprovalNotifications(listing, [
    'zeta',
    'alpha',
    'empty',
  ]);
  assert.deepEqual(summaries, [
    { targetId: 'alpha', total: 3, pending: 0, delivered: 1, dead: 1, cancelled: 1 },
    { targetId: 'empty', total: 0, pending: 0, delivered: 0, dead: 0, cancelled: 0 },
    { targetId: 'removed', total: 1, pending: 0, delivered: 0, dead: 1, cancelled: 0 },
    { targetId: 'zeta', total: 1, pending: 1, delivered: 0, dead: 0, cancelled: 0 },
  ]);
  assert.equal(Object.isFrozen(summaries), true);
  assert.equal(summaries.every((summary) => Object.isFrozen(summary)), true);
  assert.deepEqual(summarizeWorkbenchDownloadApprovalNotifications([], []), []);
  const cancelled = filterWorkbenchDownloadApprovalNotifications(listing, {
    state: 'cancelled',
    approvalId: null,
    event: null,
    kind: null,
    target: null,
    q: 'cancelled',
    limit: 50,
    offset: 0,
  });
  assert.equal(cancelled.total, 1);
  assert.equal(cancelled.notifications[0]?.deliveryId, 'dln-0000000000000004');
});


test('notification receipt constants and status validator accept only closed values', () => {
  assert.deepEqual([...WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_STATUSES], [
    'acknowledged',
    'rejected',
  ]);
  assert.equal(
    WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER,
    'x-nova-download-approval-receipt-timestamp',
  );
  assert.equal(
    WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER,
    'x-nova-download-approval-receipt-signature',
  );
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_ACTOR_LENGTH, 128);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_NOTE_LENGTH, 200);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS, 300_000);
  assert.equal(isWorkbenchDownloadApprovalNotificationReceiptStatus('acknowledged'), true);
  assert.equal(isWorkbenchDownloadApprovalNotificationReceiptStatus('rejected'), true);
  assert.equal(isWorkbenchDownloadApprovalNotificationReceiptStatus('pending'), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationReceiptStatus(''), false);
  assert.equal(isWorkbenchDownloadApprovalNotificationReceiptStatus(1), false);
});

test('receipt input parsing validates every field and defaults actor and note', () => {
  assert.deepEqual(
    parseWorkbenchDownloadApprovalNotificationReceiptInput({
      deliveryId: 'dln-0123456789abcdef',
      status: 'acknowledged',
    }),
    {
      deliveryId: 'dln-0123456789abcdef',
      status: 'acknowledged',
      actor: '',
      note: '',
    },
  );
  const parsed = parseWorkbenchDownloadApprovalNotificationReceiptInput({
    deliveryId: 'dln-0123456789abcdef',
    status: 'rejected',
    actor: 'ops-bot',
    note: 'no such ticket',
  });
  assert.deepEqual(parsed, {
    deliveryId: 'dln-0123456789abcdef',
    status: 'rejected',
    actor: 'ops-bot',
    note: 'no such ticket',
  });
  assert.equal(Object.isFrozen(parsed), true);
  badInput(() => parseWorkbenchDownloadApprovalNotificationReceiptInput(null), /must be a JSON object/);
  badInput(() => parseWorkbenchDownloadApprovalNotificationReceiptInput([]), /must be a JSON object/);
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceiptInput({
        deliveryId: 'dln-0123456789abcdef',
        status: 'acknowledged',
        extra: true,
      }),
    /receipt\.extra is not a supported field/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceiptInput({
        deliveryId: 'dlv-0123456789abcdef',
        status: 'acknowledged',
      }),
    /receipt\.deliveryId must be a valid/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceiptInput({
        deliveryId: 'dln-0123456789abcdef',
        status: 'delivered',
      }),
    /receipt\.status must be one of acknowledged, rejected/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceiptInput({
        deliveryId: 'dln-0123456789abcdef',
        status: 'acknowledged',
        actor: 7,
      }),
    /receipt\.actor must be a string/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceiptInput({
        deliveryId: 'dln-0123456789abcdef',
        status: 'acknowledged',
        actor: 'a'.repeat(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_ACTOR_LENGTH + 1),
      }),
    /receipt\.actor must be a string/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceiptInput({
        deliveryId: 'dln-0123456789abcdef',
        status: 'acknowledged',
        actor: 'bad\nactor',
      }),
    /receipt\.actor must be a string/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceiptInput({
        deliveryId: 'dln-0123456789abcdef',
        status: 'acknowledged',
        note: 'n'.repeat(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_NOTE_LENGTH + 1),
      }),
    /receipt\.note must be a string/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceiptInput({
        deliveryId: 'dln-0123456789abcdef',
        status: 'acknowledged',
        note: 'line\u0000break',
      }),
    /receipt\.note must be a string/,
  );
});

test('persisted notification receipts reject unknown fields and non-ISO instants', () => {
  const valid: WorkbenchDownloadApprovalNotificationReceipt = {
    deliveryId: 'dln-0123456789abcdef',
    status: 'acknowledged',
    actor: 'ops-bot',
    note: 'seen',
    receivedAt: '2026-01-02T03:04:05.678Z',
  };
  assert.deepEqual(parseWorkbenchDownloadApprovalNotificationReceipt(valid), valid);
  assert.equal(Object.isFrozen(parseWorkbenchDownloadApprovalNotificationReceipt(valid)), true);
  badInput(() => parseWorkbenchDownloadApprovalNotificationReceipt('nope'), /receipt must be a JSON object/);
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationReceipt({ ...valid, extra: 1 }),
    /receipt\.extra is not a supported field/,
  );
  badInput(
    () => parseWorkbenchDownloadApprovalNotificationReceipt({ ...valid, receivedAt: 7 }),
    /receipt\.receivedAt must be an ISO 8601 UTC timestamp/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceipt({
        ...valid,
        receivedAt: '2026-13-02T03:04:05Z',
      }),
    /receipt\.receivedAt must be an ISO 8601 UTC timestamp/,
  );
  badInput(
    () =>
      parseWorkbenchDownloadApprovalNotificationReceipt({
        ...valid,
        receivedAt: '2026-01-02T03:04:05.123456Z',
      }),
    /receipt\.receivedAt must be an ISO 8601 UTC timestamp/,
  );
});

test('receipt signatures cover the canonical fields and verify in constant time', () => {
  const input = {
    deliveryId: 'dln-0123456789abcdef',
    status: 'acknowledged' as const,
    actor: 'ops-bot',
    note: 'seen',
  };
  const canonical = workbenchDownloadApprovalNotificationReceiptSignatureInput(input, 1_700_000_000_000);
  assert.equal(
    canonical,
    'receipt.v1\n1700000000000\ndln-0123456789abcdef\nacknowledged\nops-bot\nseen',
  );
  const signature = workbenchDownloadApprovalNotificationReceiptSignature(
    'top-secret',
    input,
    1_700_000_000_000,
  );
  const expected = `sha256=${createHmac('sha256', 'top-secret').update(canonical).digest('hex')}`;
  assert.equal(signature, expected);
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationReceiptSignature(
      'top-secret',
      input,
      1_700_000_000_000,
      signature,
    ),
    true,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationReceiptSignature(
      'other-secret',
      input,
      1_700_000_000_000,
      signature,
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationReceiptSignature(
      'top-secret',
      input,
      1_700_000_000_001,
      signature,
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationReceiptSignature(
      'top-secret',
      input,
      1_700_000_000_000,
      'sha256=abc',
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationReceiptSignature(
      'top-secret',
      input,
      1_700_000_000_000,
      `md5=${'0'.repeat(64)}`,
    ),
    false,
  );
});

test('outbound delivery signatures bind the signed timestamp, delivery, event and body', () => {
  assert.equal(
    WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER,
    'x-nova-download-approval-signature-timestamp',
  );
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS, 300_000);
  const input = {
    deliveryId: 'dln-0123456789abcdef',
    event: 'requested' as const,
    body: '{"event":"requested"}',
  };
  const canonical = workbenchDownloadApprovalNotificationSignatureInput(input, 1_700_000_000_000);
  assert.equal(
    canonical,
    'notification.v1\n1700000000000\ndln-0123456789abcdef\nrequested\n{"event":"requested"}',
  );
  const signature = workbenchDownloadApprovalNotificationSignature(
    'top-secret',
    input,
    1_700_000_000_000,
  );
  const expected = `sha256=${createHmac('sha256', 'top-secret').update(canonical).digest('hex')}`;
  assert.equal(signature, expected);
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationSignature(
      'top-secret',
      input,
      1_700_000_000_000,
      signature,
    ),
    true,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationSignature(
      'other-secret',
      input,
      1_700_000_000_000,
      signature,
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationSignature(
      'top-secret',
      input,
      1_700_000_000_001,
      signature,
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationSignature(
      'top-secret',
      { ...input, deliveryId: 'dln-fedcba9876543210' },
      1_700_000_000_000,
      signature,
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationSignature(
      'top-secret',
      { ...input, event: 'approved' },
      1_700_000_000_000,
      signature,
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationSignature(
      'top-secret',
      { ...input, body: '{"event":"approved"}' },
      1_700_000_000_000,
      signature,
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationSignature(
      'top-secret',
      input,
      1_700_000_000_000,
      'sha256=abc',
    ),
    false,
  );
  assert.equal(
    verifyWorkbenchDownloadApprovalNotificationSignature(
      'top-secret',
      input,
      1_700_000_000_000,
      `md5=${'0'.repeat(64)}`,
    ),
    false,
  );
});

test('outbound signature timestamps enforce the accepted clock skew window', () => {
  const now = 1_700_000_000_000;
  assert.equal(parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(String(now), now), now);
  assert.equal(
    parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
      String(now - MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS),
      now,
    ),
    now - MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS,
  );
  assert.equal(
    parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
      String(now + MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS),
      now,
    ),
    now + MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS,
  );
  const unauthorized = (value: unknown, pattern: RegExp): void => {
    assert.throws(
      () => parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(value, now),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_UNAUTHORIZED' &&
        error.status === 401 &&
        pattern.test(error.detail ?? ''),
    );
  };
  unauthorized(undefined, /must carry a positive integer millisecond instant/);
  unauthorized(now, /must carry a positive integer millisecond instant/);
  unauthorized('0', /must carry a positive integer millisecond instant/);
  unauthorized('-5', /must carry a positive integer millisecond instant/);
  unauthorized('9999999999999999', /is outside the supported range/);
  unauthorized(
    String(now - MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS - 1),
    /is outside the accepted clock skew window/,
  );
  unauthorized(
    String(now + MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS + 1),
    /is outside the accepted clock skew window/,
  );
});

test('receipt timestamps enforce the accepted clock skew window', () => {
  const now = 1_700_000_000_000;
  assert.equal(parseWorkbenchDownloadApprovalNotificationReceiptTimestamp(String(now), now), now);
  assert.equal(
    parseWorkbenchDownloadApprovalNotificationReceiptTimestamp(
      String(now - MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS),
      now,
    ),
    now - MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS,
  );
  assert.equal(
    parseWorkbenchDownloadApprovalNotificationReceiptTimestamp(
      String(now + MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS),
      now,
    ),
    now + MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS,
  );
  const unauthorized = (value: unknown, pattern: RegExp): void => {
    assert.throws(
      () => parseWorkbenchDownloadApprovalNotificationReceiptTimestamp(value, now),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_UNAUTHORIZED' &&
        error.status === 401 &&
        pattern.test(error.detail ?? ''),
    );
  };
  unauthorized(undefined, /must carry a positive integer millisecond instant/);
  unauthorized(now, /must carry a positive integer millisecond instant/);
  unauthorized('0', /must carry a positive integer millisecond instant/);
  unauthorized('-5', /must carry a positive integer millisecond instant/);
  unauthorized('9999999999999999', /is outside the supported range/);
  unauthorized(
    String(now - MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS - 1),
    /is outside the accepted clock skew window/,
  );
  unauthorized(
    String(now + MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SKEW_MS + 1),
    /is outside the accepted clock skew window/,
  );
});

test('receipt resolution accepts the first receipt, duplicates repeats and conflicts on changes', () => {
  const input = {
    deliveryId: 'dln-0123456789abcdef',
    status: 'acknowledged' as const,
    actor: 'ops-bot',
    note: '',
  };
  const accepted = resolveWorkbenchDownloadApprovalNotificationReceipt(null, input, 5_000);
  assert.equal(accepted.kind, 'accepted');
  assert.deepEqual(accepted.kind === 'accepted' ? accepted.receipt : null, {
    ...input,
    receivedAt: '1970-01-01T00:00:05.000Z',
  });
  if (accepted.kind !== 'accepted') throw new Error('expected acceptance');
  assert.equal(Object.isFrozen(accepted.receipt), true);
  const duplicate = resolveWorkbenchDownloadApprovalNotificationReceipt(
    accepted.receipt,
    { ...input, actor: 'another-bot', note: 'retry' },
    9_000,
  );
  assert.deepEqual(duplicate, { kind: 'duplicate', receipt: accepted.receipt });
  const conflict = resolveWorkbenchDownloadApprovalNotificationReceipt(
    accepted.receipt,
    { ...input, status: 'rejected' },
    9_000,
  );
  assert.deepEqual(conflict, { kind: 'conflict', existing: accepted.receipt });
});

test('notification listing search matches receipt status, actor, note and receive time', () => {
  const receipt: WorkbenchDownloadApprovalNotificationReceipt = {
    deliveryId: 'dln-0123456789abcdef',
    status: 'acknowledged',
    actor: 'pager-bot',
    note: 'ticket-42 handled',
    receivedAt: '2026-01-02T03:04:05.000Z',
  };
  const listing = [entry({ state: 'delivered', deliveredAt: 1_100, receipt })];
  const search = (q: string) =>
    filterWorkbenchDownloadApprovalNotifications(listing, {
      state: null,
      approvalId: null,
      event: null,
      kind: null,
      target: null,
      q,
      limit: 50,
      offset: 0,
    });
  assert.equal(search('pager-bot').total, 1);
  assert.equal(search('TICKET-42').total, 1);
  assert.equal(search('acknowledged').total, 1);
  assert.equal(search('2026-01-02').total, 1);
  assert.equal(search('missing').total, 0);
});

test('secret rotation window validates bounds and defaults', () => {
  assert.equal(MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS, 60_000);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS, 604_800_000);
  assert.equal(DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS, 86_400_000);
  assert.equal(WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_PREFIX, 'dlsec_');
  assert.equal(
    parseWorkbenchDownloadApprovalNotificationSecretRotationWindowMs(undefined),
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  );
  assert.equal(
    parseWorkbenchDownloadApprovalNotificationSecretRotationWindowMs(
      MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
    ),
    MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  );
  assert.equal(
    parseWorkbenchDownloadApprovalNotificationSecretRotationWindowMs(
      MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
    ),
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS,
  );
  const invalid = [
    null,
    '60000',
    60_000.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS - 1,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_ROTATION_WINDOW_MS + 1,
  ];
  for (const value of invalid) {
    badInput(
      () => parseWorkbenchDownloadApprovalNotificationSecretRotationWindowMs(value),
      /^windowMs must be an integer between 60000 and 604800000$/,
    );
  }
});

test('notification payload formats declare generic by default and recognise every format', () => {
  assert.deepEqual(WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMATS, [
    'generic',
    'slack',
    'pagerduty',
  ]);
  assert.equal(Object.isFrozen(WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMATS), true);
  assert.equal(DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMAT, 'generic');
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_CHANNEL_LENGTH, 80);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_USERNAME_LENGTH, 80);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_ICON_EMOJI_LENGTH, 64);
  assert.equal(MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_PAGERDUTY_ROUTING_KEY_LENGTH, 16);
  assert.equal(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_PAGERDUTY_ROUTING_KEY_LENGTH, 64);
  const notification = buildWorkbenchDownloadApprovalNotification(
    approval(),
    'requested',
    'alice@ops',
    null,
    2_000,
  );
  for (const format of WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMATS) {
    assert.equal(isWorkbenchDownloadApprovalNotificationFormat(format), true);
    assert.equal(typeof renderWorkbenchDownloadApprovalNotificationBody(notification, format, null), 'string');
  }
  for (const value of [undefined, null, 'http', 'Slack', 1, {}, []]) {
    assert.equal(isWorkbenchDownloadApprovalNotificationFormat(value), false);
  }
});

test('slack payload renders an escaped block kit with optional reason and overrides', () => {
  const notification = buildWorkbenchDownloadApprovalNotification(
    approval({ subject: 'export <all> & more' }),
    'requested',
    'alice@ops',
    'too <risky> & loud',
    2_000,
  );
  const payload = buildWorkbenchDownloadApprovalNotificationSlackPayload(notification, {
    channel: '#sec-ops',
    username: 'NovaDB Alerts',
    iconEmoji: ':shield:',
  });
  assert.equal(payload['text'], 'Download approval requested: dlv-0123456789abcdef (overview-history-export)');
  assert.equal(payload['channel'], '#sec-ops');
  assert.equal(payload['username'], 'NovaDB Alerts');
  assert.equal(payload['icon_emoji'], ':shield:');
  const blocks = payload['blocks'] as Array<Record<string, unknown>>;
  assert.equal(blocks.length, 4);
  assert.deepEqual(blocks[0], {
    type: 'header',
    text: { type: 'plain_text', text: 'Download approval requested', emoji: true },
  });
  assert.equal(blocks[1]!['type'], 'section');
  const fields = blocks[1]!['fields'] as Array<Record<string, unknown>>;
  assert.deepEqual(fields, [
    { type: 'mrkdwn', text: '*Approval*\n`dlv-0123456789abcdef`' },
    { type: 'mrkdwn', text: '*Kind*\noverview-history-export' },
    { type: 'mrkdwn', text: '*State*\npending' },
    { type: 'mrkdwn', text: '*Subject*\nexport &lt;all&gt; &amp; more' },
    { type: 'mrkdwn', text: '*Requested by*\nalice@ops' },
    { type: 'mrkdwn', text: '*Actor*\nalice@ops' },
    { type: 'mrkdwn', text: `*Expires*\n${new Date(61_000).toISOString()}` },
    { type: 'mrkdwn', text: '*Decisions*\n1/2' },
  ]);
  assert.deepEqual(blocks[2], {
    type: 'section',
    text: { type: 'mrkdwn', text: '*Reason*\ntoo &lt;risky&gt; &amp; loud' },
  });
  assert.deepEqual(blocks[3], {
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: `NovaDB Workbench | requested | ${new Date(2_000).toISOString()}`,
      },
    ],
  });

  const plain = buildWorkbenchDownloadApprovalNotificationSlackPayload(
    buildWorkbenchDownloadApprovalNotification(approval(), 'approved', 'bob@ops', null, 3_000),
    null,
  );
  assert.equal(plain['text'], 'Download approval approved: dlv-0123456789abcdef (overview-history-export)');
  assert.equal('channel' in plain, false);
  assert.equal('username' in plain, false);
  assert.equal('icon_emoji' in plain, false);
  const plainBlocks = plain['blocks'] as Array<Record<string, unknown>>;
  assert.equal(plainBlocks.length, 3);
  assert.equal(plainBlocks[1]!['type'], 'section');
  assert.equal(
    (plainBlocks[2]!['elements'] as Array<Record<string, unknown>>)[0]!['text'],
    `NovaDB Workbench | approved | ${new Date(3_000).toISOString()}`,
  );

  const emptyOverrides = buildWorkbenchDownloadApprovalNotificationSlackPayload(
    buildWorkbenchDownloadApprovalNotification(
      approval({ subject: 'x' }),
      'rejected',
      'bob@ops',
      null,
      4_000,
    ),
    { channel: null, username: null, iconEmoji: null },
  );
  assert.equal('channel' in emptyOverrides, false);
  assert.equal('username' in emptyOverrides, false);
  assert.equal('icon_emoji' in emptyOverrides, false);
  const headerText = (emptyOverrides['blocks'] as Array<Record<string, unknown>>)[0]![
    'text'
  ] as { text: string };
  assert.equal(headerText.text, 'Download approval rejected');
});

test('pagerduty envelope triggers on request and resolves later events without a routing key', () => {
  const requested = buildWorkbenchDownloadApprovalNotification(
    approval(),
    'requested',
    'alice@ops',
    null,
    2_000,
  );
  const triggered = buildWorkbenchDownloadApprovalNotificationPagerDutyPayload(requested);
  assert.deepEqual(Object.keys(triggered), ['event_action', 'dedup_key', 'payload']);
  assert.equal(triggered['event_action'], 'trigger');
  assert.equal(triggered['dedup_key'], 'novadb-download-approval:dlv-0123456789abcdef');
  assert.deepEqual(triggered['payload'], {
    summary: 'Download approval requested: overview-history-export dlv-0123456789abcdef',
    source: 'novadb-workbench',
    severity: 'warning',
    timestamp: new Date(2_000).toISOString(),
    custom_details: {
      event: 'requested',
      approvalId: 'dlv-0123456789abcdef',
      kind: 'overview-history-export',
      state: 'pending',
      subject: 'overview-history-export since=1',
      fingerprint: 'a'.repeat(24),
      requestedBy: 'alice@ops',
      requestedAt: new Date(1_000).toISOString(),
      expiresAt: new Date(61_000).toISOString(),
      requiredApprovals: 2,
      decisions: [{ actor: 'bob@ops', decision: 'approve', reason: 'audited', at: 1_500 }],
      actor: 'alice@ops',
      reason: null,
      occurredAt: new Date(2_000).toISOString(),
    },
  });
  for (const event of ['approved', 'rejected', 'withdrawn'] as const) {
    const resolved = buildWorkbenchDownloadApprovalNotificationPagerDutyPayload(
      buildWorkbenchDownloadApprovalNotification(approval(), event, 'bob@ops', 'done', 3_000),
    );
    assert.deepEqual(resolved, {
      event_action: 'resolve',
      dedup_key: 'novadb-download-approval:dlv-0123456789abcdef',
    });
  }
});

test('rendered bodies dispatch by format and pagerduty routing keys inject at delivery', () => {
  const notification = buildWorkbenchDownloadApprovalNotification(
    approval(),
    'requested',
    'alice@ops',
    null,
    2_000,
  );
  assert.deepEqual(
    JSON.parse(renderWorkbenchDownloadApprovalNotificationBody(notification, 'generic', null)),
    JSON.parse(JSON.stringify(notification)),
  );
  assert.deepEqual(
    JSON.parse(
      renderWorkbenchDownloadApprovalNotificationBody(notification, 'slack', {
        channel: '#ops',
        username: null,
        iconEmoji: null,
      }),
    ),
    buildWorkbenchDownloadApprovalNotificationSlackPayload(notification, {
      channel: '#ops',
      username: null,
      iconEmoji: null,
    }),
  );
  const pagerDutyBody = renderWorkbenchDownloadApprovalNotificationBody(
    notification,
    'pagerduty',
    null,
  );
  const envelope = JSON.parse(pagerDutyBody) as Record<string, unknown>;
  assert.deepEqual(envelope, buildWorkbenchDownloadApprovalNotificationPagerDutyPayload(notification));
  assert.equal('routing_key' in envelope, false);
  const delivered = JSON.parse(
    attachWorkbenchDownloadApprovalNotificationPagerDutyRoutingKey(
      pagerDutyBody,
      'R0123456789ABCDEF',
    ),
  ) as Record<string, unknown>;
  assert.equal(delivered['routing_key'], 'R0123456789ABCDEF');
  assert.equal(delivered['event_action'], 'trigger');
  assert.equal(delivered['dedup_key'], 'novadb-download-approval:dlv-0123456789abcdef');
  const overridden = JSON.parse(
    attachWorkbenchDownloadApprovalNotificationPagerDutyRoutingKey(
      '{"routing_key":"stale","event_action":"resolve"}',
      'R9876543210FEDCBA',
    ),
  ) as Record<string, unknown>;
  assert.deepEqual(overridden, {
    routing_key: 'R9876543210FEDCBA',
    event_action: 'resolve',
  });
});
