import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER,
  parseWorkbenchDownloadApprovalNotificationSignatureTimestamp,
  verifyWorkbenchDownloadApprovalNotificationSignature,
  workbenchDownloadApprovalNotificationReceiptSignature,
  workbenchDownloadApprovalNotificationSecretFingerprint,
  type WorkbenchDownloadApprovalNotificationEvent,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalNotificationEntry,
  type WorkbenchDownloadApprovalNotificationReceiptInput,
} from '@agentix-e/novadb-extension-workbench';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError } from '../src/errors.ts';
import { createNovaServer } from '../src/http/server.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE,
  WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA,
} from '../src/http/workbench-download-approval-outbox.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_FILE,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_SCHEMA,
} from '../src/http/workbench-download-approval-notify-rotations.ts';
import { WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_FILE } from '../src/http/workbench-download-approval-notify-audit.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_FILE,
  WORKBENCH_DOWNLOAD_APPROVAL_STORE_SCHEMA,
  WorkbenchDownloadApprovalStore,
  parseWorkbenchDownloadApprovalOptions,
  resolveWorkbenchDownloadApprovalDeliveryInterval,
  type WorkbenchDownloadApprovalNotifyOptions,
  type WorkbenchDownloadApprovalSettings,
} from '../src/http/workbench-download-approvals.ts';

function settings(
  overrides: Partial<WorkbenchDownloadApprovalSettings> = {},
): WorkbenchDownloadApprovalSettings {
  return Object.freeze({
    ttlMs: 60_000,
    requiredApprovals: 1,
    allowSelfApproval: false,
    bypassRoles: [],
    approverRoles: [],
    readRoles: [],
    policies: [],
    notify: null,
    ...overrides,
  });
}

function idGenerator(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `dlv-${counter.toString(16).padStart(16, '0')}`;
  };
}

function expectNovaError(
  fn: () => unknown,
  code: string,
  status: number,
  pattern: RegExp,
): void {
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === code &&
      error.status === status &&
      pattern.test(error.detail ?? ''),
  );
}

test('option parsing validates the closed option shape', () => {
  assert.equal(parseWorkbenchDownloadApprovalOptions(undefined), null);
  assert.equal(parseWorkbenchDownloadApprovalOptions({ enabled: false }), null);
  const defaults = parseWorkbenchDownloadApprovalOptions({});
  assert.deepEqual(defaults, {
    ttlMs: 600_000,
    requiredApprovals: 1,
    allowSelfApproval: false,
    bypassRoles: [],
    approverRoles: [],
    readRoles: [],
    policies: [],
    notify: null,
  });
  assert.equal(Object.isFrozen(defaults), true);
  const full = parseWorkbenchDownloadApprovalOptions({
    enabled: true,
    ttlMs: 1_000,
    requiredApprovals: 3,
    allowSelfApproval: true,
    bypassRoles: ['workbench-operator'],
    approverRoles: ['workbench-approver', 'workbench-admin'],
    readRoles: ['workbench-reader'],
    policies: [{ kind: 'transcript-export', requiredApprovals: 2 }],
  });
  assert.deepEqual(full, {
    ttlMs: 1_000,
    requiredApprovals: 3,
    allowSelfApproval: true,
    bypassRoles: ['workbench-operator'],
    approverRoles: ['workbench-approver', 'workbench-admin'],
    readRoles: ['workbench-reader'],
    policies: [
      {
        kind: 'transcript-export',
        ttlMs: 1_000,
        requiredApprovals: 2,
        allowSelfApproval: true,
        approverRoles: ['workbench-approver', 'workbench-admin'],
      },
    ],
    notify: null,
  });
  assert.equal(parseWorkbenchDownloadApprovalOptions({ ttlMs: 86_400_000 })?.ttlMs, 86_400_000);
  assert.equal(parseWorkbenchDownloadApprovalOptions({ requiredApprovals: 5 })?.requiredApprovals, 5);

  const cases: Array<[unknown, string]> = [
    [null, 'workbenchDownloadApproval'],
    [[], 'workbenchDownloadApproval'],
    [{ extra: 1 }, 'workbenchDownloadApproval.extra'],
    [{ enabled: 'yes' }, 'workbenchDownloadApproval.enabled'],
    [{ ttlMs: 999 }, 'workbenchDownloadApproval.ttlMs'],
    [{ ttlMs: 86_400_001 }, 'workbenchDownloadApproval.ttlMs'],
    [{ ttlMs: 1.5 }, 'workbenchDownloadApproval.ttlMs'],
    [{ ttlMs: '1000' }, 'workbenchDownloadApproval.ttlMs'],
    [{ requiredApprovals: 0 }, 'workbenchDownloadApproval.requiredApprovals'],
    [{ requiredApprovals: 6 }, 'workbenchDownloadApproval.requiredApprovals'],
    [{ requiredApprovals: 1.5 }, 'workbenchDownloadApproval.requiredApprovals'],
    [{ requiredApprovals: '2' }, 'workbenchDownloadApproval.requiredApprovals'],
    [{ allowSelfApproval: 1 }, 'workbenchDownloadApproval.allowSelfApproval'],
    [{ bypassRoles: [] }, 'workbenchDownloadApproval.bypassRoles'],
    [{ bypassRoles: 'operator' }, 'workbenchDownloadApproval.bypassRoles'],
    [{ bypassRoles: ['bad role'] }, 'workbenchDownloadApproval.bypassRoles[0]'],
    [{ bypassRoles: ['a', 'a'] }, 'workbenchDownloadApproval.bypassRoles[1]'],
    [{ approverRoles: [1] }, 'workbenchDownloadApproval.approverRoles[0]'],
    [{ readRoles: {} }, 'workbenchDownloadApproval.readRoles'],
  ];
  for (const [value, path] of cases) {
    assert.throws(
      () => parseWorkbenchDownloadApprovalOptions(value),
      (error: unknown) => error instanceof ConfigError && error.path === path,
      `expected ConfigError at ${path}`,
    );
  }
});

test('option parsing resolves per-kind approval policies over the node defaults', () => {
  assert.deepEqual(parseWorkbenchDownloadApprovalOptions({ policies: [] })?.policies, []);
  const parsed = parseWorkbenchDownloadApprovalOptions({
    ttlMs: 600_000,
    requiredApprovals: 1,
    allowSelfApproval: false,
    approverRoles: ['workbench-approver'],
    policies: [
      { kind: 'overview-history-export', ttlMs: 5_000, requiredApprovals: 3 },
      { kind: 'transcript-export', allowSelfApproval: true, approverRoles: ['privacy-officer'] },
      { kind: 'alarm-activity-export', ttlMs: 1_000 },
      { kind: 'download-approval-export', requiredApprovals: 5 },
    ],
  });
  assert.deepEqual(parsed?.policies, [
    {
      kind: 'overview-history-export',
      ttlMs: 5_000,
      requiredApprovals: 3,
      allowSelfApproval: false,
      approverRoles: ['workbench-approver'],
    },
    {
      kind: 'transcript-export',
      ttlMs: 600_000,
      requiredApprovals: 1,
      allowSelfApproval: true,
      approverRoles: ['privacy-officer'],
    },
    {
      kind: 'alarm-activity-export',
      ttlMs: 1_000,
      requiredApprovals: 1,
      allowSelfApproval: false,
      approverRoles: ['workbench-approver'],
    },
    {
      kind: 'download-approval-export',
      ttlMs: 600_000,
      requiredApprovals: 5,
      allowSelfApproval: false,
      approverRoles: ['workbench-approver'],
    },
  ]);
  assert.equal(Object.isFrozen(parsed?.policies), true);
  assert.equal(Object.isFrozen(parsed?.policies?.[0]), true);
  assert.equal(Object.isFrozen(parsed?.policies?.[0]?.approverRoles), true);

  const repeated = { kind: 'overview-history-export', ttlMs: 1_000 };
  const cases: Array<[unknown, string]> = [
    [{ policies: 'none' }, 'workbenchDownloadApproval.policies'],
    [{ policies: {} }, 'workbenchDownloadApproval.policies'],
    [{ policies: [null] }, 'workbenchDownloadApproval.policies[0]'],
    [{ policies: ['overview-history-export'] }, 'workbenchDownloadApproval.policies[0]'],
    [{ policies: [{ kind: 'overview-history-export' }] }, 'workbenchDownloadApproval.policies[0]'],
    [{ policies: [{ kind: 'overview-history-export', note: 1 }] }, 'workbenchDownloadApproval.policies[0].note'],
    [{ policies: [{ ttlMs: 1_000 }] }, 'workbenchDownloadApproval.policies[0].kind'],
    [{ policies: [{ kind: 'download' }] }, 'workbenchDownloadApproval.policies[0].kind'],
    [{ policies: [{ kind: 'overview-history-export', ttlMs: 999 }] }, 'workbenchDownloadApproval.policies[0].ttlMs'],
    [{ policies: [{ kind: 'overview-history-export', ttlMs: 86_400_001 }] }, 'workbenchDownloadApproval.policies[0].ttlMs'],
    [{ policies: [{ kind: 'overview-history-export', ttlMs: '1000' }] }, 'workbenchDownloadApproval.policies[0].ttlMs'],
    [{ policies: [{ kind: 'overview-history-export', requiredApprovals: 0 }] }, 'workbenchDownloadApproval.policies[0].requiredApprovals'],
    [{ policies: [{ kind: 'overview-history-export', requiredApprovals: 6 }] }, 'workbenchDownloadApproval.policies[0].requiredApprovals'],
    [{ policies: [{ kind: 'overview-history-export', allowSelfApproval: 'yes' }] }, 'workbenchDownloadApproval.policies[0].allowSelfApproval'],
    [{ policies: [{ kind: 'overview-history-export', approverRoles: [] }] }, 'workbenchDownloadApproval.policies[0].approverRoles'],
    [{ policies: [{ kind: 'overview-history-export', approverRoles: ['bad role'] }] }, 'workbenchDownloadApproval.policies[0].approverRoles[0]'],
    [{ policies: [{ kind: 'overview-history-export', approverRoles: ['a', 'a'] }] }, 'workbenchDownloadApproval.policies[0].approverRoles[1]'],
    [{ policies: [repeated, repeated] }, 'workbenchDownloadApproval.policies[1].kind'],
    [{ policies: [repeated, repeated, repeated, repeated, repeated] }, 'workbenchDownloadApproval.policies'],
  ];
  for (const [value, path] of cases) {
    assert.throws(
      () => parseWorkbenchDownloadApprovalOptions(value),
      (error: unknown) => error instanceof ConfigError && error.path === path,
      `expected ConfigError at ${path}`,
    );
  }
});

test('store opens one pending approval per download and reuses it for the same actor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-store-'));
  const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_FILE);
  try {
    let now = 10_000;
    const store = new WorkbenchDownloadApprovalStore({
      filePath,
      settings: settings(),
      now: () => now,
      newId: idGenerator(),
    });
    const first = store.request({
      kind: 'overview-history-export',
      fingerprint: 'a'.repeat(24),
      subject: 'overview-history-export',
      actor: 'alice@ops',
    });
    assert.equal(first.approvalId, 'dlv-0000000000000001');
    assert.equal(first.state, 'pending');
    assert.equal(first.requestedAt, 10_000);
    assert.equal(first.expiresAt, 70_000);
    assert.equal(first.requestedBy, 'alice@ops');
    assert.equal(store.size, 1);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      approvals: Array<{ approvalId: string; state: string }>;
    };
    assert.equal(document.schema, WORKBENCH_DOWNLOAD_APPROVAL_STORE_SCHEMA);
    assert.equal(document.approvals.length, 1);
    assert.equal(document.approvals[0]?.approvalId, 'dlv-0000000000000001');

    now = 11_000;
    const reused = store.request({
      kind: 'overview-history-export',
      fingerprint: 'a'.repeat(24),
      subject: 'overview-history-export',
      actor: 'alice@ops',
    });
    assert.equal(reused.approvalId, 'dlv-0000000000000001');
    assert.equal(store.size, 1);

    const otherActor = store.request({
      kind: 'overview-history-export',
      fingerprint: 'a'.repeat(24),
      subject: 'overview-history-export',
      actor: 'bob@ops',
    });
    assert.equal(otherActor.approvalId, 'dlv-0000000000000002');
    const otherDownload = store.request({
      kind: 'overview-history-export',
      fingerprint: 'b'.repeat(24),
      subject: 'overview-history-export since=1',
      actor: 'alice@ops',
    });
    assert.equal(otherDownload.approvalId, 'dlv-0000000000000003');
    assert.equal(store.size, 3);

    now = 70_000;
    const expired = store.request({
      kind: 'overview-history-export',
      fingerprint: 'a'.repeat(24),
      subject: 'overview-history-export',
      actor: 'alice@ops',
    });
    assert.equal(expired.approvalId, 'dlv-0000000000000004');
    assert.equal(expired.state, 'pending');
    const list = store.list();
    assert.equal(list[0]?.approvalId, 'dlv-0000000000000004');
    assert.equal(list[list.length - 1]?.state, 'expired');
    assert.equal(store.get('dlv-0000000000000001')?.state, 'pending');
    assert.equal(store.get('dlv-ffffffffffffffff'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store reuses an approved approval so a retried download finds its identifier', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-approved-'));
  try {
    let now = 10_000;
    const store = new WorkbenchDownloadApprovalStore({
      settings: settings(),
      now: () => now,
      newId: idGenerator(),
    });
    const pending = store.request({
      kind: 'transcript-export',
      fingerprint: 'c'.repeat(24),
      subject: 'transcript-export viewId=v1',
      actor: 'alice@ops',
    });
    const approved = store.decide(pending.approvalId, 'approve', 'audited', 'bob@ops');
    assert.equal(approved.state, 'approved');
    assert.equal(approved.decidedBy, 'bob@ops');
    assert.equal(approved.decidedAt, 10_000);
    assert.equal(approved.reason, 'audited');
    const reused = store.request({
      kind: 'transcript-export',
      fingerprint: 'c'.repeat(24),
      subject: 'transcript-export viewId=v1',
      actor: 'alice@ops',
    });
    assert.equal(reused.approvalId, pending.approvalId);
    assert.equal(reused.state, 'approved');
    assert.equal(store.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store generate identifiers safely and validate injected generators', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-ids-'));
  try {
    const generated = new WorkbenchDownloadApprovalStore({ settings: settings() });
    const created = generated.request({
      kind: 'alarm-activity-export',
      fingerprint: 'd'.repeat(24),
      subject: 'alarm-activity-export',
      actor: 'alice@ops',
    });
    assert.match(created.approvalId, /^dlv-[0-9a-f]{16}$/);
    assert.ok(created.requestedAt >= 0);
    assert.equal(created.expiresAt - created.requestedAt, 60_000);

    const malformed = new WorkbenchDownloadApprovalStore({
      settings: settings(),
      newId: () => 'not-an-id',
    });
    assert.throws(
      () =>
        malformed.request({
          kind: 'alarm-activity-export',
          fingerprint: 'd'.repeat(24),
          subject: 'alarm-activity-export',
          actor: 'alice@ops',
        }),
      RangeError,
    );

    const candidates = ['dlv-0000000000000001', 'dlv-0000000000000001', 'dlv-0000000000000002'];
    let index = 0;
    const retrying = new WorkbenchDownloadApprovalStore({
      settings: settings(),
      newId: () => candidates[Math.min(index++, candidates.length - 1)]!,
    });
    const first = retrying.request({
      kind: 'alarm-activity-export',
      fingerprint: 'd'.repeat(24),
      subject: 'alarm-activity-export',
      actor: 'alice@ops',
    });
    assert.equal(first.approvalId, 'dlv-0000000000000001');
    const second = retrying.request({
      kind: 'alarm-activity-export',
      fingerprint: 'e'.repeat(24),
      subject: 'alarm-activity-export format=ndjson',
      actor: 'alice@ops',
    });
    assert.equal(second.approvalId, 'dlv-0000000000000002');

    const exhausted = new WorkbenchDownloadApprovalStore({
      settings: settings(),
      filePath: join(dir, 'approvals.json'),
      newId: () => 'dlv-0000000000000001',
    });
    const fixed = exhausted.request({
      kind: 'alarm-activity-export',
      fingerprint: 'd'.repeat(24),
      subject: 'alarm-activity-export',
      actor: 'alice@ops',
    });
    assert.equal(fixed.approvalId, 'dlv-0000000000000001');
    assert.throws(
      () =>
        exhausted.request({
          kind: 'alarm-activity-export',
          fingerprint: 'f'.repeat(24),
          subject: 'alarm-activity-export format=csv',
          actor: 'alice@ops',
        }),
      /exhausted unique identifiers/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decisions reject self approval, conflicts and expired approvals', () => {
  let now = 10_000;
  const store = new WorkbenchDownloadApprovalStore({
    settings: settings(),
    now: () => now,
    newId: idGenerator(),
  });
  const pending = store.request({
    kind: 'overview-history-export',
    fingerprint: 'a'.repeat(24),
    subject: 'overview-history-export',
    actor: 'alice@ops',
  });
  expectNovaError(
    () => store.decide('dlv-ffffffffffffffff', 'approve', null, 'bob@ops'),
    'E_VIEW_NOT_FOUND',
    404,
    /was not found/,
  );
  expectNovaError(
    () => store.decide(pending.approvalId, 'approve', null, 'alice@ops'),
    'E_VIEW_FORBIDDEN',
    403,
    /cannot be decided by its requester/,
  );
  const approved = store.decide(pending.approvalId, 'approve', null, 'bob@ops');
  assert.equal(approved.state, 'approved');
  assert.equal(approved.reason, null);
  const repeated = store.decide(pending.approvalId, 'approve', 'again', 'carol@ops');
  assert.equal(repeated.decidedBy, 'bob@ops');
  assert.equal(repeated.reason, null);
  expectNovaError(
    () => store.decide(pending.approvalId, 'reject', null, 'carol@ops'),
    'E_VIEW_CONFLICT',
    409,
    /is already approved/,
  );
  const redeemed = store.authorize(pending.approvalId, 'overview-history-export', 'a'.repeat(24));
  assert.equal(redeemed.state, 'consumed');
  assert.equal(redeemed.consumedAt, 10_000);
  expectNovaError(
    () => store.decide(pending.approvalId, 'approve', null, 'carol@ops'),
    'E_VIEW_CONFLICT',
    409,
    /was already used/,
  );

  const rejected = store.request({
    kind: 'overview-history-export',
    fingerprint: 'b'.repeat(24),
    subject: 'overview-history-export since=1',
    actor: 'alice@ops',
  });
  const rejection = store.decide(rejected.approvalId, 'reject', 'too broad', 'bob@ops');
  assert.equal(rejection.state, 'rejected');
  assert.equal(rejection.reason, 'too broad');
  const repeatedRejection = store.decide(rejected.approvalId, 'reject', null, 'bob@ops');
  assert.equal(repeatedRejection.reason, 'too broad');
  expectNovaError(
    () => store.decide(rejected.approvalId, 'approve', null, 'bob@ops'),
    'E_VIEW_CONFLICT',
    409,
    /is already rejected/,
  );

  const expiring = store.request({
    kind: 'overview-history-export',
    fingerprint: 'c'.repeat(24),
    subject: 'overview-history-export since=2',
    actor: 'alice@ops',
  });
  now = 70_000;
  expectNovaError(
    () => store.decide(expiring.approvalId, 'approve', null, 'bob@ops'),
    'E_VIEW_CONFLICT',
    409,
    /has expired/,
  );

  const selfApproving = new WorkbenchDownloadApprovalStore({
    settings: settings({ allowSelfApproval: true }),
    now: () => now,
    newId: idGenerator(),
  });
  const own = selfApproving.request({
    kind: 'transcript-export',
    fingerprint: 'd'.repeat(24),
    subject: 'transcript-export viewId=v1',
    actor: 'alice@ops',
  });
  assert.equal(selfApproving.decide(own.approvalId, 'approve', null, 'alice@ops').state, 'approved');
});

test('authorization redeems one approved approval exactly once for its exact download', () => {
  let now = 10_000;
  const store = new WorkbenchDownloadApprovalStore({
    settings: settings(),
    now: () => now,
    newId: idGenerator(),
  });
  const pending = store.request({
    kind: 'overview-history-export',
    fingerprint: 'a'.repeat(24),
    subject: 'overview-history-export',
    actor: 'alice@ops',
  });
  expectNovaError(
    () => store.authorize('dlv-ffffffffffffffff', 'overview-history-export', 'a'.repeat(24)),
    'E_VIEW_NOT_FOUND',
    404,
    /was not found/,
  );
  expectNovaError(
    () => store.authorize(pending.approvalId, 'overview-history-export', 'a'.repeat(24)),
    'E_VIEW_FORBIDDEN',
    403,
    /is still pending/,
  );

  store.decide(pending.approvalId, 'approve', null, 'bob@ops');
  expectNovaError(
    () => store.authorize(pending.approvalId, 'overview-history-export', 'b'.repeat(24)),
    'E_VIEW_CONFLICT',
    409,
    /does not authorize this download/,
  );
  expectNovaError(
    () => store.authorize(pending.approvalId, 'transcript-export', 'a'.repeat(24)),
    'E_VIEW_CONFLICT',
    409,
    /does not authorize this download/,
  );
  const redeemed = store.authorize(pending.approvalId, 'overview-history-export', 'a'.repeat(24));
  assert.equal(redeemed.state, 'consumed');
  assert.equal(redeemed.consumedAt, 10_000);
  assert.equal(store.get(pending.approvalId)?.state, 'consumed');
  expectNovaError(
    () => store.authorize(pending.approvalId, 'overview-history-export', 'a'.repeat(24)),
    'E_VIEW_CONFLICT',
    409,
    /was already used/,
  );

  const rejected = store.request({
    kind: 'overview-history-export',
    fingerprint: 'b'.repeat(24),
    subject: 'overview-history-export since=1',
    actor: 'alice@ops',
  });
  store.decide(rejected.approvalId, 'reject', null, 'bob@ops');
  expectNovaError(
    () => store.authorize(rejected.approvalId, 'overview-history-export', 'b'.repeat(24)),
    'E_VIEW_FORBIDDEN',
    403,
    /was rejected/,
  );

  const expiring = store.request({
    kind: 'overview-history-export',
    fingerprint: 'c'.repeat(24),
    subject: 'overview-history-export since=2',
    actor: 'alice@ops',
  });
  store.decide(expiring.approvalId, 'approve', null, 'bob@ops');
  now = 70_000;
  expectNovaError(
    () => store.authorize(expiring.approvalId, 'overview-history-export', 'c'.repeat(24)),
    'E_VIEW_CONFLICT',
    409,
    /has expired/,
  );
});

test('store bounds its table by evicting terminal records first', () => {
  let now = 10_000;
  const store = new WorkbenchDownloadApprovalStore({
    settings: settings({ ttlMs: 1_000 }),
    now: () => now,
    newId: idGenerator(),
    maxRecords: 2,
  });
  const first = store.request({
    kind: 'overview-history-export',
    fingerprint: 'a'.repeat(24),
    subject: 'overview-history-export',
    actor: 'alice@ops',
  });
  const second = store.request({
    kind: 'overview-history-export',
    fingerprint: 'b'.repeat(24),
    subject: 'overview-history-export since=1',
    actor: 'alice@ops',
  });
  store.decide(second.approvalId, 'reject', null, 'bob@ops');
  const third = store.request({
    kind: 'overview-history-export',
    fingerprint: 'c'.repeat(24),
    subject: 'overview-history-export since=2',
    actor: 'alice@ops',
  });
  assert.equal(store.size, 2);
  assert.equal(store.get(second.approvalId), null);
  assert.equal(store.get(first.approvalId)?.state, 'pending');
  assert.equal(store.get(third.approvalId)?.state, 'pending');

  now = 11_500;
  const fourth = store.request({
    kind: 'overview-history-export',
    fingerprint: 'd'.repeat(24),
    subject: 'overview-history-export since=3',
    actor: 'alice@ops',
  });
  assert.equal(store.size, 2);
  assert.equal(store.get(first.approvalId), null);
  assert.equal(store.get(third.approvalId)?.state, 'pending');
  assert.equal(store.get(fourth.approvalId)?.state, 'pending');
  assert.equal(store.list()[1]?.state, 'expired');

  const fifth = store.request({
    kind: 'overview-history-export',
    fingerprint: 'e'.repeat(24),
    subject: 'overview-history-export since=4',
    actor: 'alice@ops',
  });
  assert.equal(store.get(third.approvalId), null);
  const sixth = store.request({
    kind: 'overview-history-export',
    fingerprint: 'f'.repeat(24),
    subject: 'overview-history-export since=5',
    actor: 'alice@ops',
  });
  assert.equal(store.size, 2);
  assert.equal(store.get(fourth.approvalId), null);
  assert.equal(store.get(fifth.approvalId)?.state, 'pending');
  assert.equal(store.get(sixth.approvalId)?.state, 'pending');

  for (const maxRecords of [0, 501, 1.5]) {
    assert.throws(
      () => new WorkbenchDownloadApprovalStore({ settings: settings(), maxRecords }),
      RangeError,
    );
  }
});

test('store reloads persisted approvals, survives malformed documents and failed writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-reload-'));
  const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_FILE);
  try {
    let now = 10_000;
    const first = new WorkbenchDownloadApprovalStore({
      filePath,
      settings: settings(),
      now: () => now,
      newId: idGenerator(),
    });
    const pending = first.request({
      kind: 'overview-history-export',
      fingerprint: 'a'.repeat(24),
      subject: 'overview-history-export',
      actor: 'alice@ops',
    });
    const approved = first.request({
      kind: 'overview-history-export',
      fingerprint: 'b'.repeat(24),
      subject: 'overview-history-export since=1',
      actor: 'alice@ops',
    });
    first.decide(approved.approvalId, 'approve', 'audited', 'bob@ops');

    now = 20_000;
    const restored = new WorkbenchDownloadApprovalStore({
      filePath,
      settings: settings(),
      now: () => now,
      newId: idGenerator(),
    });
    assert.equal(restored.size, 2);
    const list = restored.list();
    assert.equal(list[0]?.approvalId, approved.approvalId);
    assert.equal(list[0]?.state, 'approved');
    assert.equal(list[0]?.reason, 'audited');
    assert.equal(list[1]?.approvalId, pending.approvalId);
    assert.equal(list[1]?.state, 'pending');
    now = 70_000;
    assert.equal(restored.list()[1]?.state, 'expired');

    const malformedDocuments = [
      'not json',
      JSON.stringify(null),
      JSON.stringify({ schema: 4, approvals: [] }),
      JSON.stringify({ schema: 2, approvals: [], extra: true }),
      JSON.stringify({ schema: 2, approvals: 'nope' }),
      JSON.stringify({ schema: 2, approvals: [{ approvalId: 'dlv-0123456789abcdef' }] }),
    ];
    for (const text of malformedDocuments) {
      writeFileSync(filePath, text, 'utf8');
      const store = new WorkbenchDownloadApprovalStore({ filePath, settings: settings() });
      assert.equal(store.size, 0);
    }

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const failing = new WorkbenchDownloadApprovalStore({
      filePath: join(blocker, WORKBENCH_DOWNLOAD_APPROVAL_FILE),
      settings: settings(),
      now: () => now,
      newId: idGenerator(),
    });
    const record = failing.request({
      kind: 'overview-history-export',
      fingerprint: 'c'.repeat(24),
      subject: 'overview-history-export since=2',
      actor: 'alice@ops',
    });
    assert.equal(record.state, 'pending');
    assert.equal(failing.size, 1);
    assert.equal(existsSync(join(blocker, WORKBENCH_DOWNLOAD_APPROVAL_FILE)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: Record<string, unknown> | null;
}

async function http(
  base: string,
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { accept: 'application/json', ...(options.headers ?? {}) };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function configFor(dir: string) {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
    workbench: { overview: { sampleIntervalMs: 0 } },
  });
}

function approvalOf(payload: Record<string, unknown> | null): WorkbenchDownloadApproval {
  const results = payload?.['results'] as { approval?: WorkbenchDownloadApproval } | null | undefined;
  assert.ok(results?.approval !== undefined, 'expected results.approval');
  return results.approval;
}

test('real HTTP flow: request, approve and redeem a download once across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-http-'));
  const approvalOptions = {
    ttlMs: 60_000,
    bypassRoles: ['workbench-operator'],
    approverRoles: ['workbench-approver'],
    readRoles: ['workbench-reader'],
  };
  let server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
  let { host, port } = await server.listen();
  let base = `http://${host}:${port}`;
  try {
    const pending = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(pending.status, 202);
    const approval = approvalOf(pending.json);
    const approvalId = approval.approvalId;
    assert.equal(approval.state, 'pending');
    assert.equal(approval.requestedBy, 'alice@ops');
    assert.equal(approval.kind, 'overview-history-export');
    assert.match(approval.fingerprint, /^[0-9a-f]{24}$/);

    const listDenied = await http(base, 'GET', '/workbench/download-approvals');
    assert.equal(listDenied.status, 403);
    assert.equal(listDenied.json?.['code'], 'E_VIEW_FORBIDDEN');
    const listed = await http(base, 'GET', '/workbench/download-approvals', {
      headers: { 'x-novadb-roles': 'workbench-reader' },
    });
    assert.equal(listed.status, 200);
    const approvals = (listed.json?.['results'] as { approvals: WorkbenchDownloadApproval[] }).approvals;
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.approvalId, approvalId);

    const approveDenied = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalId}/approve`,
      { body: { decision: 'approve' }, headers: { 'x-novadb-principal': 'bob@ops' } },
    );
    assert.equal(approveDenied.status, 403);
    const selfApproval = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalId}/approve`,
      {
        body: { decision: 'approve' },
        headers: { 'x-novadb-roles': 'workbench-approver', 'x-novadb-principal': 'alice@ops' },
      },
    );
    assert.equal(selfApproval.status, 403);
    assert.match(String(selfApproval.json?.['detail']), /cannot be decided by its requester/);
    const approved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalId}/approve`,
      {
        body: { decision: 'approve', reason: 'audited export' },
        headers: { 'x-novadb-roles': 'workbench-approver', 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(approved.status, 200);
    assert.equal(approvalOf(approved.json).state, 'approved');

    const beforeApproval = await http(base, 'GET', '/workbench/overview/history/export');
    assert.equal(beforeApproval.status, 202);
    const secondApproval = approvalOf(beforeApproval.json);
    assert.notEqual(secondApproval.approvalId, approvalId);
    const mismatched = await http(base, 'GET', '/workbench/overview/history/export?since=0', {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: approvalId },
    });
    assert.equal(mismatched.status, 409);
    assert.equal(mismatched.json?.['code'], 'E_VIEW_CONFLICT');

    const redeemed = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: approvalId },
    });
    assert.equal(redeemed.status, 200);
    assert.match(
      String(redeemed.headers.get('content-disposition')),
      /^attachment; filename="overview-history-\d{4}-\d{2}-\d{2}T[\d-]+Z\.json"$/,
    );
    assert.equal(redeemed.headers.get('x-workbench-transport'), 'http');
    const exported = JSON.parse(redeemed.text) as { schema: number; count: number };
    assert.equal(exported.schema, 1);
    assert.equal(exported.count, 0);

    const replayed = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: approvalId },
    });
    assert.equal(replayed.status, 409);
    assert.match(String(replayed.json?.['detail']), /was already used/);

    const bypassed = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-roles': 'workbench-operator' },
    });
    assert.equal(bypassed.status, 200);
    assert.equal(JSON.parse(bypassed.text).schema, 1);

    const activity = await http(base, 'GET', '/workbench/extensions/alarm-activity/export?format=csv', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(activity.status, 202);
    const activityApproval = approvalOf(activity.json);
    const activityApproved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${activityApproval.approvalId}/approve`,
      {
        body: { decision: 'approve' },
        headers: { 'x-novadb-roles': 'workbench-approver', 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(activityApproved.status, 200);

    const persisted = JSON.parse(
      readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_FILE), 'utf8'),
    ) as { schema: number; approvals: Array<{ approvalId: string; state: string }> };
    assert.equal(persisted.schema, WORKBENCH_DOWNLOAD_APPROVAL_STORE_SCHEMA);
    assert.equal(
      persisted.approvals.find((entry) => entry.approvalId === activityApproval.approvalId)?.state,
      'approved',
    );

    await server.close();
    server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
    ({ host, port } = await server.listen());
    base = `http://${host}:${port}`;

    const redeemedActivity = await http(
      base,
      'GET',
      '/workbench/extensions/alarm-activity/export?format=csv',
      { headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: activityApproval.approvalId } },
    );
    assert.equal(redeemedActivity.status, 200);
    assert.equal(redeemedActivity.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.match(
      String(redeemedActivity.headers.get('content-disposition')),
      /^attachment; filename="extension-alarm-activity\.csv"$/,
    );

    const reusedActivity = await http(
      base,
      'GET',
      '/workbench/extensions/alarm-activity/export?format=csv',
      { headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: activityApproval.approvalId } },
    );
    assert.equal(reusedActivity.status, 409);

    const afterRestart = await http(base, 'GET', '/workbench/download-approvals', {
      headers: { 'x-novadb-roles': 'workbench-reader' },
    });
    const afterApprovals = (
      afterRestart.json?.['results'] as { approvals: WorkbenchDownloadApproval[] }
    ).approvals;
    assert.equal(afterApprovals.length, 3);
    const byId = new Map(afterApprovals.map((entry) => [entry.approvalId, entry.state]));
    assert.equal(byId.get(approvalId), 'consumed');
    assert.equal(byId.get(activityApproval.approvalId), 'consumed');
    assert.equal(byId.get(secondApproval.approvalId), 'pending');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server leaves downloads open without the option, honours disabled options and rejects bad config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-default-'));
  try {
    assert.throws(
      () =>
        createNovaServer(configFor(dir), {
          workbenchDownloadApproval: { ttlMs: 5 },
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'workbenchDownloadApproval.ttlMs',
    );
    assert.throws(
      () =>
        createNovaServer(configFor(dir), {
          workbenchDownloadApproval: { unknownOption: true } as never,
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'workbenchDownloadApproval.unknownOption',
    );

    for (const workbenchDownloadApproval of [undefined, { enabled: false }]) {
      const server = createNovaServer(
        configFor(dir),
        workbenchDownloadApproval === undefined ? {} : { workbenchDownloadApproval },
      );
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;
      try {
        const exported = await http(base, 'GET', '/workbench/overview/history/export');
        assert.equal(exported.status, 200);
        assert.equal(JSON.parse(exported.text).schema, 1);
        const listed = await http(base, 'GET', '/workbench/download-approvals');
        assert.equal(listed.status, 200);
        assert.equal(listed.json?.['results'], null);
        const decided = await http(
          base,
          'POST',
          '/workbench/download-approvals/dlv-0123456789abcdef/approve',
          { body: { decision: 'approve' } },
        );
        assert.equal(decided.status, 422);
        assert.equal(decided.json?.['code'], 'E_VIEW_BAD_INPUT');
      } finally {
        await server.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server gates the transcript route through the same approval store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-transcript-'));
  const server = createNovaServer(configFor(dir), {
    workbenchDownloadApproval: { ttlMs: 60_000 },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  try {
    const created = await http(base, 'POST', '/workbench/views', {
      body: {
        viewId: 'view-approval',
        kind: 'chart.board',
        payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
      },
    });
    assert.equal(created.status, 201);

    const pending = await http(base, 'GET', '/workbench/transcript?viewId=view-approval', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(pending.status, 202);
    const approval = approvalOf(pending.json);
    assert.equal(approval.kind, 'transcript-export');
    assert.equal(approval.subject, 'transcript-export viewId=view-approval');

    const rejected = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/reject`,
      {
        body: { decision: 'reject', reason: 'share outside the team' },
        headers: { 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(rejected.status, 200);
    assert.equal(approvalOf(rejected.json).state, 'rejected');

    const denied = await http(base, 'GET', '/workbench/transcript?viewId=view-approval', {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: approval.approvalId },
    });
    assert.equal(denied.status, 403);
    assert.match(String(denied.json?.['detail']), /was rejected/);

    const next = await http(base, 'GET', '/workbench/transcript?viewId=view-approval', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(next.status, 202);
    const nextApproval = approvalOf(next.json);
    const approved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${nextApproval.approvalId}/approve`,
      { body: { decision: 'approve' }, headers: { 'x-novadb-principal': 'bob@ops' } },
    );
    assert.equal(approved.status, 200);
    const transcript = await http(base, 'GET', '/workbench/transcript?viewId=view-approval', {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: nextApproval.approvalId },
    });
    assert.equal(transcript.status, 200);
    assert.equal(transcript.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.match(
      String(transcript.headers.get('content-disposition')),
      /^attachment; filename="workbench-transcript-view-approval\.md"$/,
    );

    const malformed = await http(base, 'GET', '/workbench/transcript?viewId=view-approval', {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: 'dlv-short' },
    });
    assert.equal(malformed.status, 422);
    assert.equal(malformed.json?.['code'], 'E_VIEW_BAD_INPUT');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store applies per-kind policies for lifetime, quorum and self-approval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-policy-store-'));
  const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_FILE);
  try {
    let now = 10_000;
    const platform = settings({
      policies: [
        {
          kind: 'overview-history-export',
          ttlMs: 5_000,
          requiredApprovals: 2,
          allowSelfApproval: false,
          approverRoles: [],
        },
        {
          kind: 'transcript-export',
          ttlMs: 60_000,
          requiredApprovals: 1,
          allowSelfApproval: true,
          approverRoles: [],
        },
      ],
    });
    const store = new WorkbenchDownloadApprovalStore({
      filePath,
      settings: platform,
      now: () => now,
      newId: idGenerator(),
    });

    const overview = store.request({
      kind: 'overview-history-export',
      fingerprint: 'a'.repeat(24),
      subject: 'overview-history-export',
      actor: 'alice@ops',
    });
    assert.equal(overview.requiredApprovals, 2);
    assert.equal(overview.expiresAt, now + 5_000);

    const transcript = store.request({
      kind: 'transcript-export',
      fingerprint: 'b'.repeat(24),
      subject: 'transcript-export',
      actor: 'alice@ops',
    });
    assert.equal(transcript.requiredApprovals, 1);
    assert.equal(transcript.expiresAt, now + 60_000);

    expectNovaError(
      () => store.decide(overview.approvalId, 'approve', null, 'alice@ops'),
      'E_VIEW_FORBIDDEN',
      403,
      /cannot be decided by its requester/,
    );
    const selfApproved = store.decide(transcript.approvalId, 'approve', null, 'alice@ops');
    assert.equal(selfApproved.state, 'approved');

    const activity = store.request({
      kind: 'alarm-activity-export',
      fingerprint: 'c'.repeat(24),
      subject: 'alarm-activity-export',
      actor: 'alice@ops',
    });
    assert.equal(activity.requiredApprovals, 1);
    assert.equal(activity.expiresAt, now + 60_000);
    expectNovaError(
      () => store.decide(activity.approvalId, 'approve', null, 'alice@ops'),
      'E_VIEW_FORBIDDEN',
      403,
      /cannot be decided by its requester/,
    );

    const first = store.decide(overview.approvalId, 'approve', 'audited', 'bob@ops');
    assert.equal(first.state, 'pending');
    assert.equal(first.decisions.length, 1);
    assert.equal(first.requiredApprovals, 2);
    const second = store.decide(overview.approvalId, 'approve', 'audited', 'carol@ops');
    assert.equal(second.state, 'approved');
    assert.equal(second.decisions.length, 2);

    now = 12_000;
    const reloaded = new WorkbenchDownloadApprovalStore({
      filePath,
      settings: platform,
      now: () => now,
    });
    const byId = new Map(reloaded.list().map((entry) => [entry.approvalId, entry]));
    assert.equal(byId.get(overview.approvalId)?.requiredApprovals, 2);
    assert.equal(byId.get(overview.approvalId)?.expiresAt, 15_000);
    assert.equal(byId.get(overview.approvalId)?.state, 'approved');
    assert.equal(byId.get(transcript.approvalId)?.state, 'approved');
    assert.equal(byId.get(activity.approvalId)?.state, 'pending');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real HTTP flow: per-kind policies drive quorum, lifetime and approver groups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-policy-http-'));
  const server = createNovaServer(configFor(dir), {
    workbenchDownloadApproval: {
      ttlMs: 60_000,
      requiredApprovals: 1,
      approverRoles: ['workbench-approver'],
      policies: [
        {
          kind: 'overview-history-export',
          ttlMs: 120_000,
          requiredApprovals: 2,
          approverRoles: ['data-approver'],
        },
        {
          kind: 'transcript-export',
          allowSelfApproval: true,
          approverRoles: ['privacy-officer'],
        },
      ],
    },
  });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  try {
    const pending = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(pending.status, 202);
    const approval = approvalOf(pending.json);
    assert.equal(approval.requiredApprovals, 2);
    assert.equal(approval.expiresAt - approval.requestedAt, 120_000);

    const wrongGroup = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/approve`,
      {
        body: { decision: 'approve' },
        headers: { 'x-novadb-roles': 'workbench-approver', 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(wrongGroup.status, 403);
    assert.equal(wrongGroup.json?.['code'], 'E_VIEW_FORBIDDEN');
    assert.match(String(wrongGroup.json?.['detail']), /data-approver/);

    const first = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/approve`,
      {
        body: { decision: 'approve', reason: 'first sign-off' },
        headers: { 'x-novadb-roles': 'data-approver', 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(first.status, 200);
    assert.equal(approvalOf(first.json).state, 'pending');
    assert.equal(approvalOf(first.json).decisions.length, 1);

    const second = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/approve`,
      {
        body: { decision: 'approve', reason: 'second sign-off' },
        headers: { 'x-novadb-roles': 'data-approver', 'x-novadb-principal': 'carol@ops' },
      },
    );
    assert.equal(second.status, 200);
    assert.equal(approvalOf(second.json).state, 'approved');

    const created = await http(base, 'POST', '/workbench/views', {
      body: {
        viewId: 'policy-view',
        kind: 'chart.board',
        payload: { queryRef: 'query:1', alt: 'Revenue', mark: 'bar', decidedBy: 'server' },
      },
    });
    assert.equal(created.status, 201);
    const transcriptPending = await http(
      base,
      'GET',
      '/workbench/transcript?viewId=policy-view',
      { headers: { 'x-novadb-principal': 'alice@ops' } },
    );
    assert.equal(transcriptPending.status, 202);
    const transcriptApproval = approvalOf(transcriptPending.json);
    assert.equal(transcriptApproval.kind, 'transcript-export');
    assert.equal(transcriptApproval.requiredApprovals, 1);
    assert.equal(transcriptApproval.expiresAt - transcriptApproval.requestedAt, 60_000);

    const transcriptWrongGroup = await http(
      base,
      'POST',
      `/workbench/download-approvals/${transcriptApproval.approvalId}/approve`,
      {
        body: { decision: 'approve' },
        headers: { 'x-novadb-roles': 'workbench-approver', 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(transcriptWrongGroup.status, 403);
    assert.match(String(transcriptWrongGroup.json?.['detail']), /privacy-officer/);

    const selfApproved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${transcriptApproval.approvalId}/approve`,
      {
        body: { decision: 'approve' },
        headers: { 'x-novadb-roles': 'privacy-officer', 'x-novadb-principal': 'alice@ops' },
      },
    );
    assert.equal(selfApproved.status, 200);
    assert.equal(approvalOf(selfApproved.json).state, 'approved');
    assert.equal(approvalOf(selfApproved.json).decidedBy, 'alice@ops');

    assert.throws(
      () =>
        createNovaServer(configFor(dir), {
          workbenchDownloadApproval: {
            policies: [{ kind: 'overview-history-export', ttlMs: 5 }],
          },
        }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'workbenchDownloadApproval.policies[0].ttlMs',
    );
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store collects one decision per approver and requires the configured quorum', () => {
  let now = 10_000;
  const store = new WorkbenchDownloadApprovalStore({
    settings: settings({ requiredApprovals: 2 }),
    now: () => now,
    newId: idGenerator(),
  });
  const pending = store.request({
    kind: 'overview-history-export',
    fingerprint: 'a'.repeat(24),
    subject: 'overview-history-export',
    actor: 'alice@ops',
  });
  assert.equal(pending.requiredApprovals, 2);
  assert.deepEqual(pending.decisions, []);

  now = 10_100;
  const first = store.decide(pending.approvalId, 'approve', 'first look', 'bob@ops');
  assert.equal(first.state, 'pending');
  assert.equal(first.decidedBy, null);
  assert.equal(first.decidedAt, null);
  assert.equal(first.reason, null);
  assert.deepEqual(first.decisions, [
    { actor: 'bob@ops', decision: 'approve', reason: 'first look', at: 10_100 },
  ]);

  now = 10_200;
  const repeated = store.decide(pending.approvalId, 'approve', 'again', 'bob@ops');
  assert.equal(repeated.state, 'pending');
  assert.deepEqual(repeated.decisions, [
    { actor: 'bob@ops', decision: 'approve', reason: 'first look', at: 10_100 },
  ]);
  expectNovaError(
    () => store.decide(pending.approvalId, 'reject', null, 'bob@ops'),
    'E_VIEW_CONFLICT',
    409,
    /was already approved by bob@ops/,
  );
  expectNovaError(
    () => store.authorize(pending.approvalId, 'overview-history-export', 'a'.repeat(24)),
    'E_VIEW_FORBIDDEN',
    403,
    /is still pending/,
  );

  now = 10_300;
  const approved = store.decide(pending.approvalId, 'approve', 'second look', 'carol@ops');
  assert.equal(approved.state, 'approved');
  assert.equal(approved.decidedBy, 'carol@ops');
  assert.equal(approved.decidedAt, 10_300);
  assert.equal(approved.reason, 'second look');
  assert.deepEqual(approved.decisions, [
    { actor: 'bob@ops', decision: 'approve', reason: 'first look', at: 10_100 },
    { actor: 'carol@ops', decision: 'approve', reason: 'second look', at: 10_300 },
  ]);
  const repeatedQuorum = store.decide(pending.approvalId, 'approve', 'third', 'carol@ops');
  assert.equal(repeatedQuorum.decidedBy, 'carol@ops');
  assert.equal(repeatedQuorum.decisions.length, 2);
  const redeemed = store.authorize(pending.approvalId, 'overview-history-export', 'a'.repeat(24));
  assert.equal(redeemed.state, 'consumed');
  assert.equal(redeemed.decisions.length, 2);

  const rejected = store.request({
    kind: 'overview-history-export',
    fingerprint: 'b'.repeat(24),
    subject: 'overview-history-export since=1',
    actor: 'alice@ops',
  });
  store.decide(rejected.approvalId, 'approve', null, 'bob@ops');
  const rejectedAfterApproval = store.decide(rejected.approvalId, 'reject', 'too broad', 'carol@ops');
  assert.equal(rejectedAfterApproval.state, 'rejected');
  assert.equal(rejectedAfterApproval.decidedBy, 'carol@ops');
  assert.equal(rejectedAfterApproval.reason, 'too broad');
  assert.equal(rejectedAfterApproval.decisions.length, 2);
  expectNovaError(
    () => store.decide(rejected.approvalId, 'approve', null, 'bob@ops'),
    'E_VIEW_CONFLICT',
    409,
    /is already rejected/,
  );

  const selfStore = new WorkbenchDownloadApprovalStore({
    settings: settings({ requiredApprovals: 2, allowSelfApproval: true }),
    now: () => now,
    newId: idGenerator(),
  });
  const own = selfStore.request({
    kind: 'transcript-export',
    fingerprint: 'c'.repeat(24),
    subject: 'transcript-export viewId=v1',
    actor: 'alice@ops',
  });
  const ownApproval = selfStore.decide(own.approvalId, 'approve', null, 'alice@ops');
  assert.equal(ownApproval.state, 'pending');
  assert.equal(ownApproval.decisions.length, 1);
  const ownRepeated = selfStore.decide(own.approvalId, 'approve', 'again', 'alice@ops');
  assert.equal(ownRepeated.decisions.length, 1);
  expectNovaError(
    () => selfStore.decide(own.approvalId, 'reject', null, 'alice@ops'),
    'E_VIEW_CONFLICT',
    409,
    /was already approved by alice@ops/,
  );
});

test('store reloads schema 1 documents and quorum decisions across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-legacy-'));
  const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_FILE);
  try {
    const legacy = {
      schema: 1,
      approvals: [
        {
          approvalId: 'dlv-0000000000000001',
          kind: 'overview-history-export',
          fingerprint: 'a'.repeat(24),
          subject: 'overview-history-export',
          requestedBy: 'alice@ops',
          requestedAt: 10_000,
          expiresAt: 70_000,
          state: 'pending',
          decidedBy: null,
          decidedAt: null,
          reason: null,
          consumedAt: null,
        },
        {
          approvalId: 'dlv-0000000000000002',
          kind: 'transcript-export',
          fingerprint: 'b'.repeat(24),
          subject: 'transcript-export viewId=v1',
          requestedBy: 'alice@ops',
          requestedAt: 10_000,
          expiresAt: 70_000,
          state: 'approved',
          decidedBy: 'bob@ops',
          decidedAt: 15_000,
          reason: 'audited',
          consumedAt: null,
        },
      ],
    };
    writeFileSync(filePath, JSON.stringify(legacy), 'utf8');
    let now = 20_000;
    const restored = new WorkbenchDownloadApprovalStore({
      filePath,
      settings: settings(),
      now: () => now,
      newId: idGenerator(),
    });
    assert.equal(restored.size, 2);
    const list = restored.list();
    assert.equal(list[1]?.requiredApprovals, 1);
    assert.deepEqual(list[1]?.decisions, []);
    assert.equal(list[0]?.requiredApprovals, 1);
    assert.deepEqual(list[0]?.decisions, [
      { actor: 'bob@ops', decision: 'approve', reason: 'audited', at: 15_000 },
    ]);
    const consumed = restored.authorize('dlv-0000000000000002', 'transcript-export', 'b'.repeat(24));
    assert.equal(consumed.state, 'consumed');
    assert.equal(consumed.decisions.length, 1);

    const inconsistent = {
      schema: 1,
      approvals: [{ ...legacy.approvals[1], decidedBy: null }],
    };
    writeFileSync(filePath, JSON.stringify(inconsistent), 'utf8');
    assert.equal(
      new WorkbenchDownloadApprovalStore({ filePath, settings: settings() }).size,
      0,
    );

    const quorumFile = join(dir, 'quorum.json');
    now = 10_000;
    const quorum = new WorkbenchDownloadApprovalStore({
      filePath: quorumFile,
      settings: settings({ requiredApprovals: 2 }),
      now: () => now,
      newId: idGenerator(),
    });
    const pending = quorum.request({
      kind: 'overview-history-export',
      fingerprint: 'c'.repeat(24),
      subject: 'overview-history-export',
      actor: 'alice@ops',
    });
    quorum.decide(pending.approvalId, 'approve', 'first look', 'bob@ops');
    now = 12_000;
    const reloaded = new WorkbenchDownloadApprovalStore({
      filePath: quorumFile,
      settings: settings({ requiredApprovals: 2 }),
      now: () => now,
      newId: idGenerator(),
    });
    assert.equal(reloaded.size, 1);
    assert.equal(reloaded.list()[0]?.state, 'pending');
    assert.equal(reloaded.list()[0]?.decisions.length, 1);
    const approved = reloaded.decide(pending.approvalId, 'approve', 'second look', 'carol@ops');
    assert.equal(approved.state, 'approved');
    assert.equal(approved.decidedBy, 'carol@ops');
    assert.equal(approved.decidedAt, 12_000);
    const document = JSON.parse(readFileSync(quorumFile, 'utf8')) as {
      schema: number;
      approvals: Array<{ requiredApprovals: number; decisions: unknown[] }>;
    };
    assert.equal(document.schema, WORKBENCH_DOWNLOAD_APPROVAL_STORE_SCHEMA);
    assert.equal(document.approvals[0]?.requiredApprovals, 2);
    assert.equal(document.approvals[0]?.decisions.length, 2);

    const halfQuorum = {
      schema: 2,
      approvals: [
        {
          approvalId: 'dlv-0000000000000003',
          kind: 'overview-history-export',
          fingerprint: 'd'.repeat(24),
          subject: 'overview-history-export',
          requestedBy: 'alice@ops',
          requestedAt: 10_000,
          expiresAt: 70_000,
          requiredApprovals: 2,
          state: 'pending',
          decidedBy: null,
          decidedAt: null,
          reason: null,
          decisions: [{ actor: 'bob@ops', decision: 'approve', reason: null, at: 11_000 }],
          consumedAt: null,
        },
      ],
    };
    writeFileSync(quorumFile, JSON.stringify(halfQuorum), 'utf8');
    const fromHalf = new WorkbenchDownloadApprovalStore({
      filePath: quorumFile,
      settings: settings({ requiredApprovals: 2 }),
      now: () => now,
    });
    assert.equal(fromHalf.size, 1);
    assert.deepEqual(fromHalf.get('dlv-0000000000000003')?.decisions, [
      { actor: 'bob@ops', decision: 'approve', reason: null, at: 11_000 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real HTTP flow: quorum approvals, listing filters and pagination across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-quorum-http-'));
  const approvalOptions = {
    ttlMs: 60_000,
    requiredApprovals: 2,
    approverRoles: ['workbench-approver'],
    readRoles: ['workbench-reader'],
  };
  const approver = (actor: string) => ({
    'x-novadb-roles': 'workbench-approver',
    'x-novadb-principal': actor,
  });
  let server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
  let { host, port } = await server.listen();
  let base = `http://${host}:${port}`;
  try {
    const pending = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(pending.status, 202);
    const approval = approvalOf(pending.json);
    assert.equal(approval.requiredApprovals, 2);
    assert.deepEqual(approval.decisions, []);
    const approvalId = approval.approvalId;

    const first = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalId}/approve`,
      { body: { decision: 'approve', reason: 'first look' }, headers: approver('bob@ops') },
    );
    assert.equal(first.status, 200);
    const firstApproval = approvalOf(first.json);
    assert.equal(firstApproval.state, 'pending');
    assert.equal(firstApproval.decidedBy, null);
    assert.deepEqual(firstApproval.decisions, [
      { actor: 'bob@ops', decision: 'approve', reason: 'first look', at: firstApproval.decisions[0]?.at },
    ]);

    const stillPending = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: approvalId },
    });
    assert.equal(stillPending.status, 403);
    assert.match(String(stillPending.json?.['detail']), /is still pending/);

    const repeated = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalId}/approve`,
      { body: { decision: 'approve' }, headers: approver('bob@ops') },
    );
    assert.equal(repeated.status, 200);
    assert.equal(approvalOf(repeated.json).decisions.length, 1);
    const reversed = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalId}/reject`,
      { body: { decision: 'reject' }, headers: approver('bob@ops') },
    );
    assert.equal(reversed.status, 409);
    assert.match(String(reversed.json?.['detail']), /was already approved by bob@ops/);

    const secondRequest = await http(base, 'GET', '/workbench/overview/history/export?since=0', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(secondRequest.status, 202);
    const secondApproval = approvalOf(secondRequest.json);
    const partialSecond = await http(
      base,
      'POST',
      `/workbench/download-approvals/${secondApproval.approvalId}/approve`,
      { body: { decision: 'approve' }, headers: approver('dave@ops') },
    );
    assert.equal(partialSecond.status, 200);
    assert.equal(approvalOf(partialSecond.json).state, 'pending');

    const listed = await http(base, 'GET', '/workbench/download-approvals', {
      headers: { 'x-novadb-roles': 'workbench-reader' },
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json?.['results'], {
      approvals: (listed.json?.['results'] as { approvals: WorkbenchDownloadApproval[] }).approvals,
      total: 2,
      limit: 50,
      offset: 0,
    });
    assert.equal(
      (listed.json?.['results'] as { approvals: WorkbenchDownloadApproval[] }).approvals.length,
      2,
    );

    const pendingOnly = await http(base, 'GET', '/workbench/download-approvals?state=pending', {
      headers: { 'x-novadb-roles': 'workbench-reader' },
    });
    assert.equal(
      (pendingOnly.json?.['results'] as { approvals: WorkbenchDownloadApproval[] }).approvals.length,
      2,
    );
    const page = await http(
      base,
      'GET',
      '/workbench/download-approvals?limit=1&offset=1',
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    );
    const pageResults = page.json?.['results'] as {
      approvals: WorkbenchDownloadApproval[];
      total: number;
      limit: number;
      offset: number;
    };
    assert.equal(pageResults.total, 2);
    assert.equal(pageResults.limit, 1);
    assert.equal(pageResults.offset, 1);
    assert.equal(pageResults.approvals.length, 1);
    assert.equal(pageResults.approvals[0]?.approvalId, approvalId);
    const kindOnly = await http(
      base,
      'GET',
      '/workbench/download-approvals?kind=transcript-export',
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    );
    assert.equal(
      (kindOnly.json?.['results'] as { approvals: WorkbenchDownloadApproval[] }).approvals.length,
      0,
    );
    const requesterOnly = await http(
      base,
      'GET',
      '/workbench/download-approvals?requestedBy=bob%40ops',
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    );
    assert.equal(
      (requesterOnly.json?.['results'] as { approvals: WorkbenchDownloadApproval[] }).approvals.length,
      0,
    );
    for (const [query, code, status] of [
      ['state=open', 'E_VIEW_BAD_INPUT', 422],
      ['kind=download', 'E_VIEW_BAD_INPUT', 422],
      ['limit=0', 'E_VIEW_BAD_INPUT', 422],
      ['offset=-1', 'E_VIEW_BAD_INPUT', 422],
      ['page=1', 'E_VALIDATION_FAILED', 400],
    ] as Array<[string, string, number]>) {
      const invalid = await http(base, 'GET', `/workbench/download-approvals?${query}`, {
        headers: { 'x-novadb-roles': 'workbench-reader' },
      });
      assert.equal(invalid.status, status, query);
      assert.equal(invalid.json?.['code'], code, query);
    }

    await server.close();
    server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
    ({ host, port } = await server.listen());
    base = `http://${host}:${port}`;

    const completed = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalId}/approve`,
      { body: { decision: 'approve', reason: 'second look' }, headers: approver('carol@ops') },
    );
    assert.equal(completed.status, 200);
    const approved = approvalOf(completed.json);
    assert.equal(approved.state, 'approved');
    assert.equal(approved.decidedBy, 'carol@ops');
    assert.equal(approved.reason, 'second look');
    assert.equal(approved.decisions.length, 2);

    const redeemed = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: approvalId },
    });
    assert.equal(redeemed.status, 200);
    assert.equal(JSON.parse(redeemed.text).schema, 1);

    const consumedOnly = await http(
      base,
      'GET',
      '/workbench/download-approvals?state=consumed',
      { headers: { 'x-novadb-roles': 'workbench-reader' } },
    );
    const consumedApprovals = (consumedOnly.json?.['results'] as {
      approvals: WorkbenchDownloadApproval[];
    }).approvals;
    assert.equal(consumedApprovals.length, 1);
    assert.equal(consumedApprovals[0]?.approvalId, approvalId);
    assert.equal(consumedApprovals[0]?.decisions.length, 2);

    const persisted = JSON.parse(
      readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_FILE), 'utf8'),
    ) as { schema: number; approvals: Array<{ approvalId: string; state: string }> };
    assert.equal(persisted.schema, WORKBENCH_DOWNLOAD_APPROVAL_STORE_SCHEMA);
    assert.equal(
      persisted.approvals.find((entry) => entry.approvalId === approvalId)?.state,
      'consumed',
    );
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

interface LedgerEntry {
  readonly sequence: number;
  readonly at: number;
  readonly action: string;
  readonly actor: string;
  readonly approvalId: string;
  readonly kind: string;
  readonly subject: string;
  readonly reason: string | null;
  readonly requiredApprovals: number;
}

interface LedgerPage {
  readonly entries: readonly LedgerEntry[];
  readonly total: number;
  readonly nextBefore: number | null;
}

async function expectRouteError(
  promise: Promise<HttpResult>,
  status: number,
  code: string,
): Promise<void> {
  const result = await promise;
  assert.equal(result.status, status);
  assert.equal(result.json?.['code'], code);
}

test('real HTTP: ledger routes answer null when download approvals are disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-ledger-off-'));
  const server = createNovaServer(configFor(dir));
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  try {
    const ledger = await http(base, 'GET', '/workbench/download-approvals/decisions');
    assert.equal(ledger.status, 200);
    assert.equal(ledger.json?.['results'], null);
    const exported = await http(base, 'GET', '/workbench/download-approvals/decisions/export');
    assert.equal(exported.status, 200);
    assert.equal(exported.json?.['results'], null);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real HTTP flow: decision ledger pages derived events and exports under approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-ledger-http-'));
  const approvalOptions = {
    ttlMs: 60_000,
    approverRoles: ['workbench-approver'],
    readRoles: ['workbench-reader'],
  };
  const approver = (actor: string) => ({
    'x-novadb-roles': 'workbench-approver',
    'x-novadb-principal': actor,
  });
  const reader = { 'x-novadb-roles': 'workbench-reader' };
  let server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
  let { host, port } = await server.listen();
  let base = `http://${host}:${port}`;
  try {
    await expectRouteError(
      http(base, 'GET', '/workbench/download-approvals/decisions'),
      403,
      'E_VIEW_FORBIDDEN',
    );
    await expectRouteError(
      http(base, 'GET', '/workbench/download-approvals/decisions/export'),
      403,
      'E_VIEW_FORBIDDEN',
    );

    const requestA = await http(base, 'GET', '/workbench/overview/history/export?since=0', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requestA.status, 202);
    const approvalA = approvalOf(requestA.json);
    assert.equal(approvalA.kind, 'overview-history-export');
    assert.equal(approvalA.subject, 'overview-history-export since=0');
    const requestB = await http(base, 'GET', '/workbench/overview/history/export?since=10', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requestB.status, 202);
    const approvalB = approvalOf(requestB.json);
    assert.equal(approvalB.subject, 'overview-history-export since=10');

    const approved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalA.approvalId}/approve`,
      { body: { decision: 'approve', reason: 'looks fine' }, headers: approver('bob@ops') },
    );
    assert.equal(approved.status, 200);
    const rejected = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approvalB.approvalId}/reject`,
      { body: { decision: 'reject' }, headers: approver('carol@ops') },
    );
    assert.equal(rejected.status, 200);

    const ledger = await http(base, 'GET', '/workbench/download-approvals/decisions', {
      headers: reader,
    });
    assert.equal(ledger.status, 200);
    const page = ledger.json?.['results'] as LedgerPage;
    assert.equal(page.total, 4);
    assert.equal(page.entries.length, 4);
    assert.equal(page.nextBefore, null);
    assert.deepEqual(
      page.entries.map((item) => item.sequence),
      [4, 3, 2, 1],
    );
    const bobEntry = page.entries.find((item) => item.actor === 'bob@ops');
    assert.ok(bobEntry !== undefined);
    assert.equal(bobEntry.action, 'approved');
    assert.equal(bobEntry.approvalId, approvalA.approvalId);
    assert.equal(bobEntry.kind, 'overview-history-export');
    assert.equal(bobEntry.subject, 'overview-history-export since=0');
    assert.equal(bobEntry.reason, 'looks fine');
    assert.equal(bobEntry.requiredApprovals, 1);

    const firstPage = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions?limit=2',
      { headers: reader },
    );
    const firstResults = firstPage.json?.['results'] as LedgerPage;
    assert.equal(firstResults.total, 4);
    assert.equal(firstResults.entries.length, 2);
    assert.deepEqual(
      firstResults.entries.map((item) => item.sequence),
      [4, 3],
    );
    assert.equal(firstResults.nextBefore, 3);
    const secondPage = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions?limit=2&before=3',
      { headers: reader },
    );
    const secondResults = secondPage.json?.['results'] as LedgerPage;
    assert.equal(secondResults.total, 4);
    assert.equal(secondResults.nextBefore, null);
    assert.deepEqual(
      secondResults.entries.map((item) => item.sequence),
      [2, 1],
    );

    const requestedOnly = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions?action=requested',
      { headers: reader },
    );
    assert.equal((requestedOnly.json?.['results'] as LedgerPage).total, 2);
    const rejectedOnly = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions?action=rejected',
      { headers: reader },
    );
    const rejectedPage = rejectedOnly.json?.['results'] as LedgerPage;
    assert.equal(rejectedPage.total, 1);
    assert.equal(rejectedPage.entries[0]?.actor, 'carol@ops');
    assert.equal(rejectedPage.entries[0]?.reason, null);
    const byApproval = await http(
      base,
      'GET',
      `/workbench/download-approvals/decisions?approvalId=${approvalB.approvalId}`,
      { headers: reader },
    );
    assert.equal((byApproval.json?.['results'] as LedgerPage).total, 2);

    for (const [query, status, code] of [
      ['action=nope', 422, 'E_VIEW_BAD_INPUT'],
      ['actor=', 422, 'E_VIEW_BAD_INPUT'],
      ['limit=0', 422, 'E_VIEW_BAD_INPUT'],
      ['before=0', 422, 'E_VIEW_BAD_INPUT'],
      ['page=1', 400, 'E_VALIDATION_FAILED'],
    ] as Array<[string, number, string]>) {
      const invalid = await http(
        base,
        'GET',
        `/workbench/download-approvals/decisions?${query}`,
        { headers: reader },
      );
      assert.equal(invalid.status, status, query);
      assert.equal(invalid.json?.['code'], code, query);
    }
    const invalidExport = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions/export?limit=1',
      { headers: reader },
    );
    assert.equal(invalidExport.status, 400);
    assert.equal(invalidExport.json?.['code'], 'E_VALIDATION_FAILED');

    // Exporting the ledger is itself a guarded download.
    const exportRequest = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions/export?action=approved&kind=overview-history-export',
      { headers: { ...reader, 'x-novadb-principal': 'dave@ops' } },
    );
    assert.equal(exportRequest.status, 202);
    const exportApproval = approvalOf(exportRequest.json);
    assert.equal(exportApproval.kind, 'download-approval-export');
    assert.equal(
      exportApproval.subject,
      'download-approval-export action=approved kind=overview-history-export',
    );
    const stillPending = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions/export?action=approved&kind=overview-history-export',
      {
        headers: {
          ...reader,
          'x-novadb-principal': 'dave@ops',
          [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: exportApproval.approvalId,
        },
      },
    );
    assert.equal(stillPending.status, 403);
    const exportApproved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${exportApproval.approvalId}/approve`,
      { body: { decision: 'approve' }, headers: approver('bob@ops') },
    );
    assert.equal(exportApproved.status, 200);
    const exported = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions/export?action=approved&kind=overview-history-export',
      {
        headers: {
          ...reader,
          'x-novadb-principal': 'dave@ops',
          [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: exportApproval.approvalId,
        },
      },
    );
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.match(
      exported.headers.get('content-disposition') ?? '',
      /^attachment; filename="download-approval-decisions-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json"$/,
    );
    const document = JSON.parse(exported.text) as {
      schema: number;
      exportedAt: string;
      count: number;
      entries: Array<{ action: string; actor: string; approvalId: string }>;
    };
    assert.equal(document.schema, 1);
    assert.match(document.exportedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(document.count, 1);
    assert.equal(document.entries[0]?.action, 'approved');
    assert.equal(document.entries[0]?.actor, 'bob@ops');
    assert.equal(document.entries[0]?.approvalId, approvalA.approvalId);
    const secondRedeem = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions/export?action=approved&kind=overview-history-export',
      {
        headers: {
          ...reader,
          'x-novadb-principal': 'dave@ops',
          [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: exportApproval.approvalId,
        },
      },
    );
    assert.equal(secondRedeem.status, 409);
    assert.equal(secondRedeem.json?.['code'], 'E_VIEW_CONFLICT');

    await server.close();
    server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
    ({ host, port } = await server.listen());
    base = `http://${host}:${port}`;

    const afterRestart = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions?kind=download-approval-export',
      { headers: reader },
    );
    const restartPage = afterRestart.json?.['results'] as LedgerPage;
    assert.equal(restartPage.total, 2);
    assert.deepEqual(
      restartPage.entries.map((item) => item.action).sort(),
      ['approved', 'requested'],
    );
    const total = await http(base, 'GET', '/workbench/download-approvals/decisions', {
      headers: reader,
    });
    assert.equal((total.json?.['results'] as LedgerPage).total, 6);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store withdraws a pending approval only for its requester and keeps the trail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-withdraw-store-'));
  const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_FILE);
  let now = 10_000;
  try {
    const store = new WorkbenchDownloadApprovalStore({
      filePath,
      settings: settings({ requiredApprovals: 2 }),
      now: () => now,
      newId: idGenerator(),
    });
    const pending = store.request({
      kind: 'overview-history-export',
      fingerprint: 'a'.repeat(24),
      subject: 'overview-history-export',
      actor: 'alice@ops',
    });
    expectNovaError(
      () => store.withdraw(pending.approvalId, 'not mine', 'bob@ops'),
      'E_VIEW_FORBIDDEN',
      403,
      /can only be withdrawn by its requester/,
    );
    expectNovaError(
      () => store.withdraw('dlv-ffffffffffffffff', null, 'alice@ops'),
      'E_VIEW_NOT_FOUND',
      404,
      /was not found/,
    );

    now = 10_100;
    const withdrawn = store.withdraw(pending.approvalId, 'no longer needed', 'alice@ops');
    assert.equal(withdrawn.state, 'withdrawn');
    assert.equal(withdrawn.decidedBy, 'alice@ops');
    assert.equal(withdrawn.decidedAt, 10_100);
    assert.equal(withdrawn.reason, 'no longer needed');
    assert.deepEqual(withdrawn.decisions, []);

    now = 10_200;
    const repeated = store.withdraw(pending.approvalId, 'different reason', 'alice@ops');
    assert.equal(repeated.decidedAt, 10_100);
    assert.equal(repeated.reason, 'no longer needed');
    expectNovaError(
      () => store.decide(pending.approvalId, 'approve', null, 'bob@ops'),
      'E_VIEW_CONFLICT',
      409,
      /is already withdrawn/,
    );
    expectNovaError(
      () => store.authorize(pending.approvalId, 'overview-history-export', 'a'.repeat(24)),
      'E_VIEW_FORBIDDEN',
      403,
      /was withdrawn/,
    );

    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      approvals: Array<{
        approvalId: string;
        state: string;
        decidedBy: string | null;
        reason: string | null;
      }>;
    };
    assert.equal(persisted.schema, WORKBENCH_DOWNLOAD_APPROVAL_STORE_SCHEMA);
    assert.equal(persisted.schema, 3);
    assert.equal(persisted.approvals[0]?.state, 'withdrawn');
    assert.equal(persisted.approvals[0]?.decidedBy, 'alice@ops');
    assert.equal(persisted.approvals[0]?.reason, 'no longer needed');

    const partial = store.request({
      kind: 'transcript-export',
      fingerprint: 'b'.repeat(24),
      subject: 'transcript-export viewId=v1',
      actor: 'alice@ops',
    });
    now = 10_300;
    store.decide(partial.approvalId, 'approve', 'first look', 'bob@ops');
    now = 10_400;
    const partialWithdrawn = store.withdraw(partial.approvalId, null, 'alice@ops');
    assert.equal(partialWithdrawn.state, 'withdrawn');
    assert.equal(partialWithdrawn.reason, null);
    assert.deepEqual(partialWithdrawn.decisions, [
      { actor: 'bob@ops', decision: 'approve', reason: 'first look', at: 10_300 },
    ]);

    const approved = store.request({
      kind: 'alarm-activity-export',
      fingerprint: 'c'.repeat(24),
      subject: 'alarm-activity-export',
      actor: 'alice@ops',
    });
    now = 10_500;
    store.decide(approved.approvalId, 'approve', null, 'bob@ops');
    store.decide(approved.approvalId, 'approve', null, 'carol@ops');
    expectNovaError(
      () => store.withdraw(approved.approvalId, null, 'alice@ops'),
      'E_VIEW_CONFLICT',
      409,
      /is already approved/,
    );
    store.authorize(approved.approvalId, 'alarm-activity-export', 'c'.repeat(24));
    expectNovaError(
      () => store.withdraw(approved.approvalId, null, 'alice@ops'),
      'E_VIEW_CONFLICT',
      409,
      /was already used/,
    );

    const rejected = store.request({
      kind: 'alarm-activity-export',
      fingerprint: 'd'.repeat(24),
      subject: 'alarm-activity-export',
      actor: 'alice@ops',
    });
    now = 10_600;
    store.decide(rejected.approvalId, 'reject', 'no', 'bob@ops');
    expectNovaError(
      () => store.withdraw(rejected.approvalId, null, 'alice@ops'),
      'E_VIEW_CONFLICT',
      409,
      /is already rejected/,
    );
    expectNovaError(
      () => store.withdraw(rejected.approvalId, null, 'bob@ops'),
      'E_VIEW_FORBIDDEN',
      403,
      /can only be withdrawn by its requester/,
    );

    const expiring = store.request({
      kind: 'alarm-activity-export',
      fingerprint: 'e'.repeat(24),
      subject: 'alarm-activity-export',
      actor: 'alice@ops',
    });
    now = 70_600;
    expectNovaError(
      () => store.withdraw(expiring.approvalId, null, 'alice@ops'),
      'E_VIEW_CONFLICT',
      409,
      /has expired/,
    );
    expectNovaError(
      () => store.withdraw(expiring.approvalId, null, 'bob@ops'),
      'E_VIEW_FORBIDDEN',
      403,
      /can only be withdrawn by its requester/,
    );

    const reloaded = new WorkbenchDownloadApprovalStore({
      filePath,
      settings: settings({ requiredApprovals: 2 }),
      now: () => now,
    });
    const reloadedWithdrawn = reloaded.get(pending.approvalId);
    assert.equal(reloadedWithdrawn?.state, 'withdrawn');
    assert.equal(reloadedWithdrawn?.reason, 'no longer needed');
    assert.equal(reloaded.get(expiring.approvalId)?.state, 'pending');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real HTTP flow: requester withdraws a pending download and the ledger records it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-withdraw-http-'));
  const approvalOptions = {
    ttlMs: 60_000,
    requiredApprovals: 2,
    allowSelfApproval: true,
    approverRoles: ['workbench-approver'],
    readRoles: ['workbench-reader'],
    bypassRoles: ['workbench-operator'],
  };
  const approver = (actor: string) => ({
    'x-novadb-roles': 'workbench-approver',
    'x-novadb-principal': actor,
  });
  const reader = { 'x-novadb-roles': 'workbench-reader' };
  let server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
  let { host, port } = await server.listen();
  let base = `http://${host}:${port}`;
  try {
    const requested = await http(base, 'GET', '/workbench/overview/history/export?since=5', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);
    const approval = approvalOf(requested.json);
    assert.equal(approval.state, 'pending');

    const firstApproval = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/approve`,
      { body: { decision: 'approve', reason: 'first look' }, headers: approver('bob@ops') },
    );
    assert.equal(firstApproval.status, 200);
    assert.equal(approvalOf(firstApproval.json).state, 'pending');

    const foreign = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/withdraw`,
      { headers: approver('bob@ops') },
    );
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json?.['code'], 'E_VIEW_FORBIDDEN');
    assert.match(
      String(foreign.json?.['detail']),
      /can only be withdrawn by its requester/,
    );

    const malformed = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/withdraw`,
      { body: { note: 'x' }, headers: { 'x-novadb-principal': 'alice@ops' } },
    );
    assert.equal(malformed.status, 422);
    assert.equal(malformed.json?.['code'], 'E_VIEW_BAD_INPUT');

    const withdrawn = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/withdraw`,
      { headers: { 'x-novadb-principal': 'alice@ops' } },
    );
    assert.equal(withdrawn.status, 200);
    const withdrawnApproval = approvalOf(withdrawn.json);
    assert.equal(withdrawnApproval.state, 'withdrawn');
    assert.equal(withdrawnApproval.decidedBy, 'alice@ops');
    assert.equal(withdrawnApproval.reason, null);
    assert.equal(withdrawnApproval.decisions.length, 1);

    const decidedAfter = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/approve`,
      { body: { decision: 'approve' }, headers: approver('carol@ops') },
    );
    assert.equal(decidedAfter.status, 409);
    assert.match(String(decidedAfter.json?.['detail']), /is already withdrawn/);

    const redeem = await http(base, 'GET', '/workbench/overview/history/export?since=5', {
      headers: {
        'x-novadb-principal': 'alice@ops',
        [WORKBENCH_DOWNLOAD_APPROVAL_HEADER]: approval.approvalId,
      },
    });
    assert.equal(redeem.status, 403);
    assert.match(String(redeem.json?.['detail']), /was withdrawn/);

    const filtered = await http(base, 'GET', '/workbench/download-approvals?state=withdrawn', {
      headers: reader,
    });
    assert.equal(filtered.status, 200);
    const listed = filtered.json?.['results'] as {
      approvals: WorkbenchDownloadApproval[];
      total: number;
    };
    assert.equal(listed.total, 1);
    assert.equal(listed.approvals[0]?.approvalId, approval.approvalId);
    assert.equal(listed.approvals[0]?.state, 'withdrawn');

    const ledger = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions?action=withdrawn',
      { headers: reader },
    );
    const ledgerPage = ledger.json?.['results'] as LedgerPage;
    assert.equal(ledgerPage.total, 1);
    assert.equal(ledgerPage.entries[0]?.action, 'withdrawn');
    assert.equal(ledgerPage.entries[0]?.actor, 'alice@ops');
    assert.equal(ledgerPage.entries[0]?.reason, null);
    assert.equal(ledgerPage.entries[0]?.requiredApprovals, 2);

    const exported = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions/export?action=withdrawn',
      { headers: { 'x-novadb-roles': 'workbench-operator,workbench-reader' } },
    );
    assert.equal(exported.status, 200);
    const document = JSON.parse(exported.text) as {
      count: number;
      entries: Array<{ action: string; actor: string }>;
    };
    assert.equal(document.count, 1);
    assert.equal(document.entries[0]?.action, 'withdrawn');
    assert.equal(document.entries[0]?.actor, 'alice@ops');

    await server.close();
    server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
    ({ host, port } = await server.listen());
    base = `http://${host}:${port}`;

    const afterRestart = await http(
      base,
      'GET',
      '/workbench/download-approvals?state=withdrawn',
      { headers: reader },
    );
    const restarted = afterRestart.json?.['results'] as {
      approvals: WorkbenchDownloadApproval[];
      total: number;
    };
    assert.equal(restarted.total, 1);
    assert.equal(restarted.approvals[0]?.approvalId, approval.approvalId);
    assert.equal(restarted.approvals[0]?.state, 'withdrawn');
    assert.equal(restarted.approvals[0]?.decisions.length, 1);
    const ledgerAfterRestart = await http(
      base,
      'GET',
      '/workbench/download-approvals/decisions?action=withdrawn',
      { headers: reader },
    );
    assert.equal((ledgerAfterRestart.json?.['results'] as LedgerPage).total, 1);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function notificationsOf(result: HttpResult): WorkbenchDownloadApprovalNotificationEntry[] {
  const results = result.json?.['results'] as
    | { notifications?: WorkbenchDownloadApprovalNotificationEntry[] }
    | null
    | undefined;
  assert.ok(results?.notifications !== undefined, 'expected results.notifications');
  return results.notifications;
}

test('real HTTP flow: approval notifications deliver lifecycle events and replay dead deliveries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-notify-'));
  const received: Array<{
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }> = [];
  let responseMode: 'ok' | 'fail' = 'ok';
  const receiver = createServer((req, res) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      data += chunk;
    });
    req.on('end', () => {
      received.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: data,
      });
      if (responseMode === 'ok') {
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('hook down');
      }
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as { port: number }).port;
  const notify = {
    url: `http://127.0.0.1:${receiverPort}/approval-hook`,
    token: 'approval-hook-token',
    maxAttempts: 2,
    baseDelayMs: 10,
    timeoutMs: 2_000,
  };
  assert.throws(
    () =>
      createNovaServer(configFor(dir), {
        workbenchDownloadApproval: { notify: { url: 'ftp://hook.example.com' } },
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'workbenchDownloadApproval.notify.url',
  );
  assert.throws(
    () =>
      createNovaServer(configFor(dir), {
        workbenchDownloadApproval: {},
        workbenchDownloadApprovalDeliveryIntervalMs: 25,
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'workbenchDownloadApprovalDeliveryIntervalMs',
  );
  const approvalOptions = {
    ttlMs: 60_000,
    bypassRoles: ['workbench-operator'],
    approverRoles: ['workbench-approver'],
    readRoles: ['workbench-reader'],
    notify,
  };
  let server = createNovaServer(configFor(dir), {
    workbenchDownloadApproval: approvalOptions,
    workbenchDownloadApprovalDeliveryIntervalMs: 15,
  });
  try {
    let { host, port } = await server.listen();
    let base = `http://${host}:${port}`;
    const readHeaders = { 'x-novadb-roles': 'workbench-reader' };
    const approveHeaders = { 'x-novadb-roles': 'workbench-approver' };

    const requested = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);
    const firstApproval = approvalOf(requested.json);
    const listed = await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(listed.status, 200);
    const firstPage = notificationsOf(listed);
    assert.equal(firstPage.length, 1);
    assert.equal(firstPage[0]?.event, 'requested');
    assert.equal(firstPage[0]?.state, 'delivered');
    assert.equal(firstPage[0]?.approvalId, firstApproval.approvalId);
    assert.equal(firstPage[0]?.targetId, 'default');
    assert.deepEqual(
      (listed.json?.['results'] as { targets?: string[] } | undefined)?.targets,
      ['default'],
    );
    assert.equal(received.length, 1);
    const firstRequest = received[0]!;
    assert.equal(firstRequest.method, 'POST');
    assert.equal(firstRequest.url, '/approval-hook');
    assert.equal(firstRequest.headers['authorization'], 'Bearer approval-hook-token');
    assert.equal(
      firstRequest.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER],
      'default',
    );
    assert.equal(
      firstRequest.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER],
      firstPage[0]?.deliveryId,
    );
    assert.equal(
      firstRequest.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER],
      'requested',
    );
    const firstPayload = JSON.parse(firstRequest.body) as Record<string, unknown>;
    assert.equal(firstPayload['event'], 'requested');
    assert.equal(firstPayload['approvalId'], firstApproval.approvalId);
    assert.equal(firstPayload['actor'], 'alice@ops');
    assert.equal(firstPayload['reason'], null);
    assert.equal(firstPayload['state'], 'pending');

    const approved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${firstApproval.approvalId}/approve`,
      {
        body: { decision: 'approve', reason: 'audited' },
        headers: { ...approveHeaders, 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(approved.status, 200);
    const repeated = await http(
      base,
      'POST',
      `/workbench/download-approvals/${firstApproval.approvalId}/approve`,
      {
        body: { decision: 'approve', reason: 'audited' },
        headers: { ...approveHeaders, 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(repeated.status, 200);
    const afterApprove = notificationsOf(
      await http(base, 'GET', '/workbench/download-approvals/notifications', {
        headers: readHeaders,
      }),
    );
    assert.equal(afterApprove.length, 2);
    assert.equal(afterApprove[0]?.event, 'approved');
    assert.equal(afterApprove[0]?.state, 'delivered');
    assert.equal(afterApprove[1]?.event, 'requested');
    const approvedPayload = JSON.parse(received[1]!.body) as Record<string, unknown>;
    assert.equal(approvedPayload['event'], 'approved');
    assert.equal(approvedPayload['actor'], 'bob@ops');
    assert.equal(approvedPayload['reason'], 'audited');
    assert.equal(approvedPayload['state'], 'approved');
    const approvedApproval = (
      approved.json as { results?: { approval?: WorkbenchDownloadApproval } } | null
    )?.results?.approval;
    assert.ok(approvedApproval !== undefined);
    assert.equal(typeof approvedPayload['occurredAt'], 'number');
    assert.deepEqual(approvedPayload['decisions'], approvedApproval.decisions);
    assert.deepEqual(approvedPayload['decisions'], [
      { actor: 'bob@ops', decision: 'approve', reason: 'audited', at: approvedApproval.decisions[0]!.at },
    ]);

    const withdrawnRequest = await http(base, 'GET', '/workbench/overview/history/export?since=1', {
      headers: { 'x-novadb-principal': 'carol@ops' },
    });
    assert.equal(withdrawnRequest.status, 202);
    const withdrawnApproval = approvalOf(withdrawnRequest.json);
    const withdrawn = await http(
      base,
      'POST',
      `/workbench/download-approvals/${withdrawnApproval.approvalId}/withdraw`,
      {
        body: { reason: 'changed my mind' },
        headers: { 'x-novadb-principal': 'carol@ops' },
      },
    );
    assert.equal(withdrawn.status, 200);
    const afterWithdraw = notificationsOf(
      await http(base, 'GET', '/workbench/download-approvals/notifications', {
        headers: readHeaders,
      }),
    );
    assert.equal(afterWithdraw[0]?.event, 'withdrawn');
    assert.equal(afterWithdraw[0]?.state, 'delivered');
    const withdrawPayload = JSON.parse(received[received.length - 1]!.body) as Record<string, unknown>;
    assert.equal(withdrawPayload['event'], 'withdrawn');
    assert.equal(withdrawPayload['actor'], 'carol@ops');
    assert.equal(withdrawPayload['reason'], 'changed my mind');
    assert.equal(withdrawPayload['state'], 'withdrawn');

    const rejectedRequest = await http(base, 'GET', '/workbench/overview/history/export?since=2', {
      headers: { 'x-novadb-principal': 'dave@ops' },
    });
    assert.equal(rejectedRequest.status, 202);
    const rejectedApproval = approvalOf(rejectedRequest.json);
    const rejected = await http(
      base,
      'POST',
      `/workbench/download-approvals/${rejectedApproval.approvalId}/reject`,
      {
        body: { decision: 'reject', reason: 'too broad' },
        headers: { ...approveHeaders, 'x-novadb-principal': 'erin@ops' },
      },
    );
    assert.equal(rejected.status, 200);
    const afterReject = notificationsOf(
      await http(base, 'GET', '/workbench/download-approvals/notifications', {
        headers: readHeaders,
      }),
    );
    assert.equal(afterReject[0]?.event, 'rejected');
    assert.equal(afterReject[0]?.state, 'delivered');
    const rejectedPayload = JSON.parse(received[received.length - 1]!.body) as Record<string, unknown>;
    assert.equal(rejectedPayload['event'], 'rejected');
    assert.equal(rejectedPayload['actor'], 'erin@ops');
    assert.equal(rejectedPayload['reason'], 'too broad');
    assert.equal(rejectedPayload['state'], 'rejected');

    const filtered = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?event=withdrawn&limit=1',
      { headers: readHeaders },
    );
    assert.equal(filtered.status, 200);
    const filteredPage = notificationsOf(filtered);
    assert.equal(filteredPage.length, 1);
    assert.equal(filteredPage[0]?.event, 'withdrawn');
    const byKind = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?kind=overview-history-export&limit=2',
      { headers: readHeaders },
    );
    assert.equal(byKind.status, 200);
    assert.equal(notificationsOf(byKind).length, 2);
    const otherKind = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?kind=transcript-export',
      { headers: readHeaders },
    );
    assert.equal(otherKind.status, 200);
    assert.deepEqual(notificationsOf(otherKind), []);
    const badKind = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?kind=overview-export',
      { headers: readHeaders },
    );
    assert.equal(badKind.status, 422);
    const badQuery = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?state=suppressed',
      { headers: readHeaders },
    );
    assert.equal(badQuery.status, 422);
    const byTarget = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?target=default&limit=1',
      { headers: readHeaders },
    );
    assert.equal(byTarget.status, 200);
    assert.equal(notificationsOf(byTarget).length, 1);
    assert.equal(notificationsOf(byTarget)[0]?.targetId, 'default');
    const otherTarget = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?target=security-team',
      { headers: readHeaders },
    );
    assert.equal(otherTarget.status, 200);
    assert.deepEqual(notificationsOf(otherTarget), []);
    const badTarget = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?target=Security',
      { headers: readHeaders },
    );
    assert.equal(badTarget.status, 422);
    const searched = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?q=too+broad',
      { headers: readHeaders },
    );
    assert.equal(searched.status, 200);
    const searchedPage = notificationsOf(searched);
    assert.ok(searchedPage.length >= 1);
    assert.equal(
      searchedPage.every((entry) => entry.event === 'rejected'),
      true,
    );
    const searchedByApproval = await http(
      base,
      'GET',
      `/workbench/download-approvals/notifications?q=${firstApproval.approvalId}`,
      { headers: readHeaders },
    );
    assert.equal(searchedByApproval.status, 200);
    const searchedByApprovalPage = notificationsOf(searchedByApproval);
    assert.ok(searchedByApprovalPage.length >= 2);
    assert.equal(
      searchedByApprovalPage.every((entry) => entry.approvalId === firstApproval.approvalId),
      true,
    );
    const searchedNone = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?q=zzz-no-match',
      { headers: readHeaders },
    );
    assert.equal(searchedNone.status, 200);
    assert.deepEqual(notificationsOf(searchedNone), []);
    const badSearch = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?q=',
      { headers: readHeaders },
    );
    assert.equal(badSearch.status, 422);
    const longSearch = await http(
      base,
      'GET',
      `/workbench/download-approvals/notifications?q=${'a'.repeat(129)}`,
      { headers: readHeaders },
    );
    assert.equal(longSearch.status, 422);

    responseMode = 'fail';
    const deadRequest = await http(base, 'GET', '/workbench/overview/history/export?since=3', {
      headers: { 'x-novadb-principal': 'frank@ops' },
    });
    assert.equal(deadRequest.status, 202);
    const deadApproval = approvalOf(deadRequest.json);
    let deadEntry: WorkbenchDownloadApprovalNotificationEntry | undefined;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const pageResult = await http(base, 'GET', '/workbench/download-approvals/notifications', {
        headers: readHeaders,
      });
      deadEntry = notificationsOf(pageResult).find(
        (entry) => entry.approvalId === deadApproval.approvalId,
      );
      if (deadEntry?.state === 'dead') break;
    }
    assert.equal(deadEntry?.state, 'dead');
    assert.equal(deadEntry?.attempts, 2);
    assert.equal(deadEntry?.lastStatusCode, 500);
    assert.equal(deadEntry?.lastError, 'webhook responded 500: hook down');
    const replayDenied = await http(
      base,
      'POST',
      `/workbench/download-approvals/notifications/${deadEntry!.deliveryId}/replay`,
      { headers: readHeaders },
    );
    assert.equal(replayDenied.status, 403);
    responseMode = 'ok';
    const replayed = await http(
      base,
      'POST',
      `/workbench/download-approvals/notifications/${deadEntry!.deliveryId}/replay`,
      { headers: approveHeaders },
    );
    assert.equal(replayed.status, 200);
    const replayedEntry = (
      replayed.json?.['results'] as { entry: WorkbenchDownloadApprovalNotificationEntry }
    ).entry;
    assert.equal(replayedEntry.state, 'pending');
    assert.equal(replayedEntry.attempts, 0);
    let recovered: WorkbenchDownloadApprovalNotificationEntry | undefined;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const pageResult = await http(base, 'GET', '/workbench/download-approvals/notifications', {
        headers: readHeaders,
      });
      recovered = notificationsOf(pageResult).find(
        (entry) => entry.deliveryId === deadEntry!.deliveryId,
      );
      if (recovered?.state === 'delivered') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(recovered?.state, 'delivered');
    assert.equal(recovered?.attempts, 1);
    const unknownReplay = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/dln-ffffffffffffffff/replay',
      { headers: approveHeaders },
    );
    assert.equal(unknownReplay.status, 404);
    assert.equal(unknownReplay.json?.['code'], 'E_VIEW_NOT_FOUND');
    const malformedReplay = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/dlv-ffffffffffffffff/replay',
      { headers: approveHeaders },
    );
    assert.equal(malformedReplay.status, 422);

    const outboxDocument = JSON.parse(
      readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE), 'utf8'),
    ) as { schema: number; entries: Array<{ event: string; state: string }> };
    assert.equal(outboxDocument.schema, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA);
    assert.equal(
      outboxDocument.entries.some((entry) => entry.event === 'requested' && entry.state === 'delivered'),
      true,
    );

    await server.close();
    server = createNovaServer(configFor(dir), { workbenchDownloadApproval: approvalOptions });
    ({ host, port } = await server.listen());
    base = `http://${host}:${port}`;
    const restored = await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(restored.status, 200);
    assert.equal(
      notificationsOf(restored).some((entry) => entry.deliveryId === deadEntry!.deliveryId),
      true,
    );
  } finally {
    await server.close();
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});


test('real HTTP flow: approval notifications fan out to subscribed targets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-fanout-'));
  const approverReceived: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
  const securityReceived: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
  const receiverFor = (
    sink: Array<{ headers: Record<string, string | string[] | undefined>; body: string }>,
  ) => {
    const server = createServer((req, res) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        data += chunk;
      });
      req.on('end', () => {
        sink.push({ headers: req.headers, body: data });
        res.writeHead(204);
        res.end();
      });
    });
    return server;
  };
  const approverServer = receiverFor(approverReceived);
  const securityServer = receiverFor(securityReceived);
  await new Promise<void>((resolve) => approverServer.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => securityServer.listen(0, '127.0.0.1', resolve));
  const approverPort = (approverServer.address() as { port: number }).port;
  const securityPort = (securityServer.address() as { port: number }).port;
  const approverSecret = 'approver-signing-secret';
  const approverPreviousSecret = 'approver-previous-secret';
  const securitySecret = 'security-signing-secret';
  interface ReceivedDelivery {
    readonly headers: Record<string, string | string[] | undefined>;
    readonly body: string;
  }
  const verifySignature = (
    request: ReceivedDelivery,
    secret: string,
    header: string = WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER,
  ): boolean => {
    const timestamp = parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
      request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
      Date.now(),
    );
    const signature = request.headers[header];
    if (typeof signature !== 'string') return false;
    return verifyWorkbenchDownloadApprovalNotificationSignature(
      secret,
      {
        deliveryId: request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER] as string,
        event: request.headers[
          WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER
        ] as WorkbenchDownloadApprovalNotificationEvent,
        body: request.body,
      },
      timestamp,
      signature,
    );
  };
  const notify: WorkbenchDownloadApprovalNotifyOptions = {
    url: `http://127.0.0.1:${approverPort}/approvers`,
    token: 'approver-token',
    secret: approverSecret,
    previousSecret: approverPreviousSecret,
    previousSecretExpiresAt: Date.now() + 3_600_000,
    maxAttempts: 2,
    baseDelayMs: 10,
    timeoutMs: 2_000,
    targets: [
      { id: 'approvers' },
      {
        id: 'security-team',
        url: `http://127.0.0.1:${securityPort}/security`,
        token: null,
        secret: securitySecret,
        previousSecret: null,
        maxAttempts: 3,
        baseDelayMs: 15,
        events: ['requested', 'withdrawn'],
        kinds: ['overview-history-export'],
      },
    ],
  };
  assert.throws(
    () =>
      createNovaServer(configFor(dir), {
        workbenchDownloadApproval: { notify: { targets: [{ id: 'security-team' }] } },
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'workbenchDownloadApproval.notify.targets[0].url',
  );
  const server = createNovaServer(configFor(dir), {
    workbenchDownloadApproval: {
      ttlMs: 60_000,
      bypassRoles: ['workbench-operator'],
      approverRoles: ['workbench-approver'],
      readRoles: ['workbench-reader'],
      notify,
    },
    workbenchDownloadApprovalDeliveryIntervalMs: 15,
  });
  try {
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;
    const readHeaders = { 'x-novadb-roles': 'workbench-reader' };
    const approveHeaders = { 'x-novadb-roles': 'workbench-approver' };

    const requested = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);
    const firstApproval = approvalOf(requested.json);
    const listed = await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(listed.status, 200);
    const page = notificationsOf(listed);
    assert.equal(page.length, 2);
    assert.deepEqual(
      page.map((entry) => entry.targetId).sort(),
      ['approvers', 'security-team'],
    );
    assert.deepEqual(page.map((entry) => entry.event), ['requested', 'requested']);
    assert.deepEqual(page.map((entry) => entry.state), ['delivered', 'delivered']);
    assert.deepEqual(
      (listed.json?.['results'] as { targets?: string[] } | undefined)?.targets,
      ['approvers', 'security-team'],
    );
    assert.equal(approverReceived.length, 1);
    assert.equal(securityReceived.length, 1);
    assert.equal(
      approverReceived[0]?.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER],
      'approvers',
    );
    assert.equal(approverReceived[0]?.headers['authorization'], 'Bearer approver-token');
    assert.match(
      String(
        approverReceived[0]?.headers[
          WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER
        ],
      ),
      /^[1-9][0-9]{0,15}$/,
    );
    assert.equal(verifySignature(approverReceived[0]!, approverSecret), true);
    assert.equal(
      verifySignature(
        approverReceived[0]!,
        approverPreviousSecret,
        WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER,
      ),
      true,
    );
    assert.equal(
      securityReceived[0]?.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER],
      'security-team',
    );
    assert.equal(securityReceived[0]?.headers['authorization'], undefined);
    assert.equal(verifySignature(securityReceived[0]!, securitySecret), true);
    assert.equal(
      securityReceived[0]?.headers[
        WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER
      ],
      undefined,
    );

    const securityOnly = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?target=security-team',
      { headers: readHeaders },
    );
    assert.equal(notificationsOf(securityOnly).length, 1);
    assert.equal(notificationsOf(securityOnly)[0]?.targetId, 'security-team');

    const approved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${firstApproval.approvalId}/approve`,
      {
        body: { decision: 'approve', reason: 'audited' },
        headers: { ...approveHeaders, 'x-novadb-principal': 'bob@ops' },
      },
    );
    assert.equal(approved.status, 200);
    const afterApprove = notificationsOf(
      await http(base, 'GET', '/workbench/download-approvals/notifications', {
        headers: readHeaders,
      }),
    );
    assert.equal(afterApprove.length, 3);
    assert.equal(afterApprove[0]?.event, 'approved');
    assert.equal(afterApprove[0]?.targetId, 'approvers');
    assert.equal(approverReceived.length, 2);
    assert.equal(securityReceived.length, 1);
    assert.equal(verifySignature(approverReceived[1]!, approverSecret), true);

    const secondRequest = await http(base, 'GET', '/workbench/overview/history/export?since=1', {
      headers: { 'x-novadb-principal': 'carol@ops' },
    });
    assert.equal(secondRequest.status, 202);
    const secondApproval = approvalOf(secondRequest.json);
    const withdrawn = await http(
      base,
      'POST',
      `/workbench/download-approvals/${secondApproval.approvalId}/withdraw`,
      { headers: { 'x-novadb-principal': 'carol@ops' } },
    );
    assert.equal(withdrawn.status, 200);
    const afterWithdraw = notificationsOf(
      await http(base, 'GET', '/workbench/download-approvals/notifications', {
        headers: readHeaders,
      }),
    );
    assert.equal(afterWithdraw.length, 7);
    assert.equal(approverReceived.length, 4);
    assert.equal(securityReceived.length, 3);
    const securityWithdrawn = afterWithdraw.find(
      (entry) => entry.event === 'withdrawn' && entry.targetId === 'security-team',
    );
    assert.ok(securityWithdrawn !== undefined);
    assert.equal(securityWithdrawn.state, 'delivered');

    const document = JSON.parse(
      readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE), 'utf8'),
    ) as { schema: number; entries: Array<{ targetId: string }> };
    assert.equal(document.schema, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA);
    assert.equal(
      document.entries.every((entry) => typeof entry.targetId === 'string'),
      true,
    );
  } finally {
    await server.close();
    approverServer.closeAllConnections();
    securityServer.closeAllConnections();
    await new Promise<void>((resolve) => approverServer.close(() => resolve()));
    await new Promise<void>((resolve) => securityServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});


test('real HTTP flow: approval notifications deliver Slack Block Kit and PagerDuty Events payloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-format-http-'));
  interface ReceivedDelivery {
    readonly headers: Record<string, string | string[] | undefined>;
    readonly body: string;
  }
  const slackReceived: ReceivedDelivery[] = [];
  const pagerReceived: ReceivedDelivery[] = [];
  const receiverFor = (
    sink: ReceivedDelivery[],
    status: number,
    reply: string,
  ) =>
    createServer((req, res) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        data += chunk;
      });
      req.on('end', () => {
        sink.push({ headers: req.headers, body: data });
        res.writeHead(status);
        res.end(reply);
      });
    });
  const slackServer = receiverFor(slackReceived, 200, 'ok');
  const pagerServer = receiverFor(pagerReceived, 202, '');
  await new Promise<void>((resolve) => slackServer.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => pagerServer.listen(0, '127.0.0.1', resolve));
  const slackPort = (slackServer.address() as { port: number }).port;
  const pagerPort = (pagerServer.address() as { port: number }).port;
  const routingKey = 'R0123456789ABCDEF';
  const server = createNovaServer(configFor(dir), {
    workbenchDownloadApproval: {
      ttlMs: 60_000,
      bypassRoles: ['workbench-operator'],
      approverRoles: ['workbench-approver'],
      readRoles: ['workbench-reader'],
      notify: {
        maxAttempts: 1,
        baseDelayMs: 10,
        timeoutMs: 2_000,
        targets: [
          {
            id: 'slack-ops',
            url: `http://127.0.0.1:${slackPort}/slack`,
            format: 'slack',
            slack: { channel: '#sec-ops', username: 'NovaDB', iconEmoji: ':shield:' },
          },
          {
            id: 'pager-oncall',
            url: `http://127.0.0.1:${pagerPort}/pagerduty`,
            format: 'pagerduty',
            pagerduty: { routingKey },
            secret: 'pager-secret',
          },
        ],
      },
    },
    workbenchDownloadApprovalDeliveryIntervalMs: 15,
  });
  try {
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;
    const readHeaders = { 'x-novadb-roles': 'workbench-reader' };
    const approveHeaders = {
      'x-novadb-roles': 'workbench-approver',
      'x-novadb-principal': 'bob@ops',
    };
    const listNotifications = async (): Promise<WorkbenchDownloadApprovalNotificationEntry[]> => {
      const response = await http(base, 'GET', '/workbench/download-approvals/notifications', {
        headers: readHeaders,
      });
      assert.equal(response.status, 200);
      return notificationsOf(response);
    };
    const waitForDelivered = async (
      count: number,
    ): Promise<WorkbenchDownloadApprovalNotificationEntry[]> => {
      let latest: WorkbenchDownloadApprovalNotificationEntry[] = [];
      for (let attempt = 0; attempt < 200; attempt += 1) {
        latest = await listNotifications();
        if (latest.length === count && latest.every((entry) => entry.state === 'delivered')) {
          return latest;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`deliveries not reached: ${JSON.stringify(latest)}`);
    };

    const requested = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);
    const approval = approvalOf(requested.json);
    const delivered = await waitForDelivered(2);
    const slackEntry = delivered.find((entry) => entry.targetId === 'slack-ops')!;
    const pagerEntry = delivered.find((entry) => entry.targetId === 'pager-oncall')!;
    assert.ok(slackEntry !== undefined);
    assert.ok(pagerEntry !== undefined);

    assert.equal(slackReceived.length, 1);
    assert.equal(slackReceived[0]!.body, slackEntry.body);
    const slackPayload = JSON.parse(slackReceived[0]!.body) as Record<string, unknown>;
    assert.equal(
      slackPayload['text'],
      `Download approval requested: ${approval.approvalId} (overview-history-export)`,
    );
    assert.equal(slackPayload['channel'], '#sec-ops');
    assert.equal(slackPayload['username'], 'NovaDB');
    assert.equal(slackPayload['icon_emoji'], ':shield:');
    const slackBlocks = slackPayload['blocks'] as Array<Record<string, unknown>>;
    assert.equal(slackBlocks[0]!['type'], 'header');
    assert.deepEqual(slackBlocks[0]!['text'], {
      type: 'plain_text',
      text: 'Download approval requested',
      emoji: true,
    });
    assert.equal(slackBlocks.length, 3);
    assert.equal(
      slackReceived[0]!.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER],
      'slack-ops',
    );

    assert.equal(pagerReceived.length, 1);
    assert.equal(pagerEntry.body.includes(routingKey), false);
    const pagerPayload = JSON.parse(pagerReceived[0]!.body) as Record<string, unknown>;
    assert.equal(pagerPayload['routing_key'], routingKey);
    assert.equal(pagerPayload['event_action'], 'trigger');
    assert.equal(
      pagerPayload['dedup_key'],
      `novadb-download-approval:${approval.approvalId}`,
    );
    const pagerDetails = (pagerPayload['payload'] as Record<string, unknown>)[
      'custom_details'
    ] as Record<string, unknown>;
    assert.equal(pagerDetails['approvalId'], approval.approvalId);
    assert.equal(pagerDetails['subject'], approval.subject);
    const timestamp = parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
      pagerReceived[0]!.headers[
        WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER
      ],
      Date.now(),
    );
    assert.equal(
      verifyWorkbenchDownloadApprovalNotificationSignature(
        'pager-secret',
        {
          deliveryId: pagerEntry.deliveryId,
          event: 'requested',
          body: pagerReceived[0]!.body,
        },
        timestamp,
        pagerReceived[0]!.headers[
          WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER
        ] as string,
      ),
      true,
    );
    assert.equal(
      verifyWorkbenchDownloadApprovalNotificationSignature(
        'pager-secret',
        {
          deliveryId: pagerEntry.deliveryId,
          event: 'requested',
          body: pagerEntry.body,
        },
        timestamp,
        pagerReceived[0]!.headers[
          WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER
        ] as string,
      ),
      false,
    );

    const approved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/approve`,
      { body: { decision: 'approve', reason: 'audited' }, headers: approveHeaders },
    );
    assert.equal(approved.status, 200);
    const afterApprove = await waitForDelivered(4);
    assert.equal(
      afterApprove.filter((entry) => entry.event === 'approved').length,
      2,
    );
    assert.equal(slackReceived.length, 2);
    assert.equal(pagerReceived.length, 2);
    const slackResolved = JSON.parse(slackReceived[1]!.body) as Record<string, unknown>;
    assert.equal(
      slackResolved['text'],
      `Download approval approved: ${approval.approvalId} (overview-history-export)`,
    );
    assert.deepEqual(JSON.parse(pagerReceived[1]!.body), {
      event_action: 'resolve',
      dedup_key: `novadb-download-approval:${approval.approvalId}`,
      routing_key: routingKey,
    });
    const stored = readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE), 'utf8');
    assert.equal(stored.includes(routingKey), false);
    const storedDocument = JSON.parse(stored) as {
      entries: Array<{ targetId: string; body: string }>;
    };
    assert.equal(
      storedDocument.entries
        .filter((entry) => entry.targetId === 'slack-ops')
        .every((entry) => entry.body.includes('"blocks"')),
      true,
    );
    assert.equal(
      storedDocument.entries
        .filter((entry) => entry.targetId === 'pager-oncall')
        .every((entry) => entry.body.includes('"event_action"')),
      true,
    );
  } finally {
    await server.close();
    slackServer.closeAllConnections();
    pagerServer.closeAllConnections();
    await new Promise<void>((resolve) => slackServer.close(() => resolve()));
    await new Promise<void>((resolve) => pagerServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real HTTP flow: cancels a pending delivery, replays dead deliveries per target and purges terminal entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-notify-admin-'));
  const notify: WorkbenchDownloadApprovalNotifyOptions = {
    url: 'http://127.0.0.1:1/pending-hook',
    maxAttempts: 5,
    baseDelayMs: 60_000,
    timeoutMs: 2_000,
    targets: [
      { id: 'pending-target' },
      {
        id: 'dead-target',
        url: 'http://127.0.0.1:1/dead-hook',
        maxAttempts: 1,
        baseDelayMs: 10,
      },
    ],
  };
  const server = createNovaServer(configFor(dir), {
    workbenchDownloadApproval: {
      ttlMs: 60_000,
      bypassRoles: ['workbench-operator'],
      approverRoles: ['workbench-approver'],
      readRoles: ['workbench-reader'],
      notify,
    },
    workbenchDownloadApprovalDeliveryIntervalMs: 15,
  });
  try {
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;
    const readHeaders = { 'x-novadb-roles': 'workbench-reader' };
    const approveHeaders = { 'x-novadb-roles': 'workbench-approver' };

    const requested = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);

    const listed = await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(listed.status, 200);
    const page = notificationsOf(listed);
    assert.equal(page.length, 2);
    const pendingEntry = page.find((entry) => entry.targetId === 'pending-target');
    const deadEntry = page.find((entry) => entry.targetId === 'dead-target');
    assert.ok(pendingEntry !== undefined);
    assert.ok(deadEntry !== undefined);
    assert.equal(pendingEntry.state, 'pending');
    assert.equal(pendingEntry.attempts, 1);
    assert.equal(deadEntry.state, 'dead');
    assert.equal(deadEntry.attempts, 1);
    assert.deepEqual(
      (listed.json?.['results'] as { summaries?: unknown } | undefined)?.summaries,
      [
        { targetId: 'dead-target', total: 1, pending: 0, delivered: 0, dead: 1, cancelled: 0 },
        { targetId: 'pending-target', total: 1, pending: 1, delivered: 0, dead: 0, cancelled: 0 },
      ],
    );

    const cancelDenied = await http(
      base,
      'POST',
      `/workbench/download-approvals/notifications/${pendingEntry.deliveryId}/cancel`,
      { headers: readHeaders },
    );
    assert.equal(cancelDenied.status, 403);
    const cancelUnknown = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/dln-ffffffffffffffff/cancel',
      { headers: approveHeaders },
    );
    assert.equal(cancelUnknown.status, 404);
    assert.equal(cancelUnknown.json?.['code'], 'E_VIEW_NOT_FOUND');
    const cancelMalformed = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/dlv-ffffffffffffffff/cancel',
      { headers: approveHeaders },
    );
    assert.equal(cancelMalformed.status, 422);
    const cancelDead = await http(
      base,
      'POST',
      `/workbench/download-approvals/notifications/${deadEntry.deliveryId}/cancel`,
      { headers: approveHeaders },
    );
    assert.equal(cancelDead.status, 422);
    assert.equal(cancelDead.json?.['code'], 'E_VIEW_BAD_INPUT');
    const cancelled = await http(
      base,
      'POST',
      `/workbench/download-approvals/notifications/${pendingEntry.deliveryId}/cancel`,
      { headers: approveHeaders },
    );
    assert.equal(cancelled.status, 200);
    const cancelledEntry = (
      cancelled.json?.['results'] as { entry: WorkbenchDownloadApprovalNotificationEntry }
    ).entry;
    assert.equal(cancelledEntry.state, 'cancelled');
    assert.equal(cancelledEntry.attempts, 1);
    assert.equal(cancelledEntry.nextAttemptAt, null);
    assert.equal(cancelledEntry.deliveredAt, null);

    const afterCancel = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications?state=cancelled',
      { headers: readHeaders },
    );
    assert.equal(afterCancel.status, 200);
    assert.equal(notificationsOf(afterCancel).length, 1);
    assert.equal(notificationsOf(afterCancel)[0]?.deliveryId, pendingEntry.deliveryId);

    const purgeScoped = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/purge?target=pending-target',
      { headers: approveHeaders },
    );
    assert.equal(purgeScoped.status, 200);
    assert.deepEqual(purgeScoped.json?.['results'], { removed: 1 });
    const afterPurgeScoped = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications',
      { headers: readHeaders },
    );
    assert.equal(notificationsOf(afterPurgeScoped).length, 1);
    assert.equal(notificationsOf(afterPurgeScoped)[0]?.targetId, 'dead-target');

    const replayOther = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/replay-dead?target=pending-target',
      { headers: approveHeaders },
    );
    assert.equal(replayOther.status, 200);
    assert.deepEqual(replayOther.json?.['results'], { replayed: 0 });
    const replayAll = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/replay-dead',
      { headers: approveHeaders },
    );
    assert.equal(replayAll.status, 200);
    assert.deepEqual(replayAll.json?.['results'], { replayed: 1 });
    const afterReplay = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications',
      { headers: readHeaders },
    );
    assert.equal(notificationsOf(afterReplay).length, 1);
    assert.equal(notificationsOf(afterReplay)[0]?.state, 'dead');
    assert.equal(notificationsOf(afterReplay)[0]?.attempts, 1);

    const replayScoped = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/replay-dead?target=dead-target',
      { headers: approveHeaders },
    );
    assert.equal(replayScoped.status, 200);
    assert.deepEqual(replayScoped.json?.['results'], { replayed: 1 });
    const afterReplayScoped = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications',
      { headers: readHeaders },
    );
    assert.equal(notificationsOf(afterReplayScoped)[0]?.state, 'dead');
    const purgeAll = await http(
      base,
      'POST',
      '/workbench/download-approvals/notifications/purge',
      { headers: approveHeaders },
    );
    assert.equal(purgeAll.status, 200);
    assert.deepEqual(purgeAll.json?.['results'], { removed: 1 });
    const afterPurgeAll = await http(
      base,
      'GET',
      '/workbench/download-approvals/notifications',
      { headers: readHeaders },
    );
    assert.equal(afterPurgeAll.status, 200);
    assert.deepEqual(notificationsOf(afterPurgeAll), []);
    assert.deepEqual(
      (afterPurgeAll.json?.['results'] as { summaries?: unknown } | undefined)?.summaries,
      [
        { targetId: 'dead-target', total: 0, pending: 0, delivered: 0, dead: 0, cancelled: 0 },
        { targetId: 'pending-target', total: 0, pending: 0, delivered: 0, dead: 0, cancelled: 0 },
      ],
    );

    const document = JSON.parse(
      readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE), 'utf8'),
    ) as { schema: number; entries: unknown[] };
    assert.equal(document.schema, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA);
    assert.deepEqual(document.entries, []);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('download approval notify configuration rejects every malformed target field', () => {
  const cases: Array<[unknown, string]> = [
    [{ notify: null }, 'workbenchDownloadApproval.notify'],
    [{ notify: [] }, 'workbenchDownloadApproval.notify'],
    [{ notify: { url: 'http://host', extra: 1 } }, 'workbenchDownloadApproval.notify.extra'],
    [{ notify: {} }, 'workbenchDownloadApproval.notify.url'],
    [{ notify: { url: 5 } }, 'workbenchDownloadApproval.notify.url'],
    [{ notify: { url: 'http://' } }, 'workbenchDownloadApproval.notify.url'],
    [{ notify: { url: 'http://host', token: '' } }, 'workbenchDownloadApproval.notify.token'],
    [
      { notify: { url: 'http://host', maxAttempts: 0 } },
      'workbenchDownloadApproval.notify.maxAttempts',
    ],
    [
      { notify: { url: 'http://host', baseDelayMs: 9 } },
      'workbenchDownloadApproval.notify.baseDelayMs',
    ],
    [
      { notify: { url: 'http://host', timeoutMs: 99 } },
      'workbenchDownloadApproval.notify.timeoutMs',
    ],
    [{ notify: { url: 'http://host', targets: [] } }, 'workbenchDownloadApproval.notify.targets'],
    [
      { notify: { url: 'http://host', targets: [null] } },
      'workbenchDownloadApproval.notify.targets[0]',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', extra: 1 }] } },
      'workbenchDownloadApproval.notify.targets[0].extra',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'Ops' }] } },
      'workbenchDownloadApproval.notify.targets[0].id',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops' }, { id: 'ops' }] } },
      'workbenchDownloadApproval.notify.targets[1].id',
    ],
    [
      { notify: { targets: [{ id: 'ops' }] } },
      'workbenchDownloadApproval.notify.targets[0].url',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', events: ['bogus'] }] } },
      'workbenchDownloadApproval.notify.targets[0].events',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', kinds: 'transcript-export' }] } },
      'workbenchDownloadApproval.notify.targets[0].kinds',
    ],
    [{ notify: { url: 'http://host', secret: 'has space' } }, 'workbenchDownloadApproval.notify.secret'],
    [{ notify: { url: 'http://host', secret: 5 } }, 'workbenchDownloadApproval.notify.secret'],
    [
      { notify: { url: 'http://host', secret: 'x'.repeat(513) } },
      'workbenchDownloadApproval.notify.secret',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', secret: '' }] } },
      'workbenchDownloadApproval.notify.targets[0].secret',
    ],
    [
      { notify: { url: 'http://host', targets: [{ id: 'ops', secret: 'x'.repeat(513) }] } },
      'workbenchDownloadApproval.notify.targets[0].secret',
    ],
    [
      { notify: { url: 'http://host', previousSecret: 'old' } },
      'workbenchDownloadApproval.notify.previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', secret: 'now', previousSecret: 'old', previousSecretExpiresAt: 0 } },
      'workbenchDownloadApproval.notify.previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', secret: 'now', previousSecret: 'old', previousSecretExpiresAt: 1.5 } },
      'workbenchDownloadApproval.notify.previousSecretExpiresAt',
    ],
    [
      { notify: { url: 'http://host', secret: 'now', previousSecretExpiresAt: 5 } },
      'workbenchDownloadApproval.notify.previousSecret',
    ],
    [
      { notify: { url: 'http://host', previousSecret: 'old', previousSecretExpiresAt: 5 } },
      'workbenchDownloadApproval.notify.previousSecret',
    ],
    [
      { notify: { url: 'http://host', secret: null } },
      'workbenchDownloadApproval.notify.secret',
    ],
    [
      {
        notify: {
          previousSecret: 'old',
          previousSecretExpiresAt: 5,
          targets: [{ id: 'ops', url: 'http://host/ops' }],
        },
      },
      'workbenchDownloadApproval.notify.targets[0].previousSecret',
    ],
    [{ notify: { url: 'http://host', format: 'email' } }, 'workbenchDownloadApproval.notify.format'],
    [{ notify: { url: 'http://host', format: 5 } }, 'workbenchDownloadApproval.notify.format'],
    [{ notify: { url: 'http://host', slack: [] } }, 'workbenchDownloadApproval.notify.slack'],
    [
      { notify: { url: 'http://host', format: 'slack', slack: { extra: 1 } } },
      'workbenchDownloadApproval.notify.slack.extra',
    ],
    [
      { notify: { url: 'http://host', format: 'slack', slack: { channel: 'bad channel' } } },
      'workbenchDownloadApproval.notify.slack.channel',
    ],
    [
      { notify: { url: 'http://host', format: 'slack', slack: { channel: 'x'.repeat(81) } } },
      'workbenchDownloadApproval.notify.slack.channel',
    ],
    [
      { notify: { url: 'http://host', format: 'slack', slack: { username: 5 } } },
      'workbenchDownloadApproval.notify.slack.username',
    ],
    [
      { notify: { url: 'http://host', format: 'slack', slack: { iconEmoji: 'shield' } } },
      'workbenchDownloadApproval.notify.slack.iconEmoji',
    ],
    [
      { notify: { url: 'http://host', slack: { channel: '#ops' } } },
      'workbenchDownloadApproval.notify.slack',
    ],
    [
      { notify: { url: 'http://host', format: 'pagerduty' } },
      'workbenchDownloadApproval.notify.pagerduty',
    ],
    [
      { notify: { url: 'http://host', format: 'pagerduty', pagerduty: [] } },
      'workbenchDownloadApproval.notify.pagerduty',
    ],
    [
      { notify: { url: 'http://host', format: 'pagerduty', pagerduty: { routingKey: 'short' } } },
      'workbenchDownloadApproval.notify.pagerduty.routingKey',
    ],
    [
      {
        notify: {
          url: 'http://host',
          format: 'pagerduty',
          pagerduty: { routingKey: 'R'.repeat(65) },
        },
      },
      'workbenchDownloadApproval.notify.pagerduty.routingKey',
    ],
    [
      {
        notify: {
          url: 'http://host',
          format: 'pagerduty',
          pagerduty: { routingKey: `${'R'.repeat(16)}-bad` },
        },
      },
      'workbenchDownloadApproval.notify.pagerduty.routingKey',
    ],
    [
      {
        notify: {
          url: 'http://host',
          format: 'pagerduty',
          pagerduty: { routingKey: 'R'.repeat(32), extra: 1 },
        },
      },
      'workbenchDownloadApproval.notify.pagerduty.extra',
    ],
    [
      { notify: { url: 'http://host', pagerduty: { routingKey: 'R'.repeat(32) } } },
      'workbenchDownloadApproval.notify.pagerduty',
    ],
    [
      {
        notify: {
          url: 'http://host',
          format: 'pagerduty',
          targets: [{ id: 'ops', url: 'http://host/ops' }],
        },
      },
      'workbenchDownloadApproval.notify.targets[0].pagerduty',
    ],
    [
      {
        notify: {
          url: 'http://host',
          format: 'slack',
          targets: [{ id: 'ops', url: 'http://host/ops', format: 'pagerduty' }],
        },
      },
      'workbenchDownloadApproval.notify.targets[0].pagerduty',
    ],
    [
      {
        notify: {
          url: 'http://host',
          format: 'slack',
          targets: [{ id: 'ops', url: 'http://host/ops', slack: [] }],
        },
      },
      'workbenchDownloadApproval.notify.targets[0].slack',
    ],
  ];
  for (const [value, path] of cases) {
    assert.throws(
      () => parseWorkbenchDownloadApprovalOptions(value),
      (error: unknown) => error instanceof ConfigError && error.path === path,
      `expected ConfigError at ${path}`,
    );
  }
  const configured = parseWorkbenchDownloadApprovalOptions({
    notify: { targets: [{ id: 'ops', url: 'http://host/hook' }] },
  });
  assert.throws(
    () => resolveWorkbenchDownloadApprovalDeliveryInterval(9, configured),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'workbenchDownloadApprovalDeliveryIntervalMs' &&
      /must be an integer between 10 and 3600000/.test(error.message),
  );
  assert.throws(
    () => resolveWorkbenchDownloadApprovalDeliveryInterval(50, null),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'workbenchDownloadApprovalDeliveryIntervalMs' &&
      /requires workbenchDownloadApproval\.notify to be configured/.test(error.message),
  );
});


test('download approval notify configuration resolves payload formats and inheritance', () => {
  const generic = parseWorkbenchDownloadApprovalOptions({ notify: { url: 'http://host' } })!;
  const defaultTarget = generic.notify!.targets[0]!;
  assert.equal(defaultTarget.id, 'default');
  assert.equal(defaultTarget.format, 'generic');
  assert.equal(defaultTarget.slack, null);
  assert.equal(defaultTarget.pagerduty, null);

  const slackDefault = parseWorkbenchDownloadApprovalOptions({
    notify: {
      url: 'http://host',
      format: 'slack',
      slack: { channel: '#ops', username: 'NovaDB', iconEmoji: ':shield:' },
      targets: [
        { id: 'ops', url: 'http://host/ops' },
        { id: 'plain', url: 'http://host/plain', format: 'generic' },
      ],
    },
  })!;
  const ops = slackDefault.notify!.targets[0]!;
  assert.equal(ops.format, 'slack');
  assert.deepEqual(ops.slack, { channel: '#ops', username: 'NovaDB', iconEmoji: ':shield:' });
  assert.equal(ops.pagerduty, null);
  const plain = slackDefault.notify!.targets[1]!;
  assert.equal(plain.format, 'generic');
  assert.equal(plain.slack, null);
  assert.equal(plain.pagerduty, null);

  const pagerDuty = parseWorkbenchDownloadApprovalOptions({
    notify: {
      format: 'pagerduty',
      pagerduty: { routingKey: 'R'.repeat(32) },
      targets: [
        { id: 'oncall', url: 'http://host/oncall' },
        { id: 'slack-ops', url: 'http://host/slack', format: 'slack', slack: { channel: '@ops' } },
      ],
    },
  })!;
  const oncall = pagerDuty.notify!.targets[0]!;
  assert.equal(oncall.format, 'pagerduty');
  assert.deepEqual(oncall.pagerduty, { routingKey: 'R'.repeat(32) });
  assert.equal(oncall.slack, null);
  const slackOps = pagerDuty.notify!.targets[1]!;
  assert.equal(slackOps.format, 'slack');
  assert.deepEqual(slackOps.slack, { channel: '@ops', username: null, iconEmoji: null });
  assert.equal(slackOps.pagerduty, null);

  const single = parseWorkbenchDownloadApprovalOptions({
    notify: { url: 'http://host', format: 'slack', slack: null },
  })!;
  assert.equal(single.notify!.targets[0]!.format, 'slack');
  assert.equal(single.notify!.targets[0]!.slack, null);
  assert.equal(single.notify!.targets[0]!.pagerduty, null);
});

test('real HTTP flow: receivers acknowledge delivered approval notifications with signed receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-receipt-http-'));
  const received: string[] = [];
  const receiver = createServer((req, res) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      data += chunk;
    });
    req.on('end', () => {
      received.push(data);
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const receiverPort = (receiver.address() as { port: number }).port;
  const server = createNovaServer(configFor(dir), {
    workbenchDownloadApproval: {
      ttlMs: 60_000,
      bypassRoles: ['workbench-operator'],
      approverRoles: ['workbench-approver'],
      readRoles: ['workbench-reader'],
      notify: {
        url: `http://127.0.0.1:${receiverPort}/approval-hook`,
        secret: 'receiver-secret',
        previousSecret: 'rotated-secret',
        previousSecretExpiresAt: Date.now() + 600_000,
        maxAttempts: 1,
        baseDelayMs: 10,
        timeoutMs: 2_000,
      },
    },
    workbenchDownloadApprovalDeliveryIntervalMs: 15,
  });
  try {
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;
    const readHeaders = { 'x-novadb-roles': 'workbench-reader' };
    const approveHeaders = {
      'x-novadb-roles': 'workbench-approver',
      'x-novadb-principal': 'bob@ops',
    };
    const listNotifications = async (query = ''): Promise<WorkbenchDownloadApprovalNotificationEntry[]> => {
      const response = await http(
        base,
        'GET',
        `/workbench/download-approvals/notifications${query}`,
        { headers: readHeaders },
      );
      assert.equal(response.status, 200);
      return notificationsOf(response);
    };
    const waitForDelivered = async (count: number): Promise<WorkbenchDownloadApprovalNotificationEntry[]> => {
      let latest: WorkbenchDownloadApprovalNotificationEntry[] = [];
      for (let attempt = 0; attempt < 200; attempt += 1) {
        latest = await listNotifications();
        if (
          latest.length === count &&
          latest.every((entry) => entry.state === 'delivered')
        ) {
          return latest;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`deliveries not reached: ${JSON.stringify(latest)}`);
    };
    const receiptRequest = async (
      deliveryId: string,
      body: unknown,
      secret: string,
      timestamp: number,
      options: { omitSignature?: boolean; signatureOverride?: string } = {},
    ): Promise<HttpResult> => {
      const input = body as WorkbenchDownloadApprovalNotificationReceiptInput;
      const signature =
        options.signatureOverride ??
        workbenchDownloadApprovalNotificationReceiptSignature(secret, input, timestamp);
      const headers: Record<string, string> = {
        [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER]: String(timestamp),
      };
      if (options.omitSignature !== true) {
        headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER] = signature;
      }
      return http(
        base,
        'POST',
        `/workbench/download-approvals/notifications/${deliveryId}/receipt`,
        { headers, body },
      );
    };

    const requested = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);
    const approval = approvalOf(requested.json);
    const delivered = await waitForDelivered(1);
    const first = delivered[0]!;
    assert.equal(first.event, 'requested');
    assert.equal(received.length, 1);

    const receiptBody: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: first.deliveryId,
      status: 'acknowledged',
      actor: 'ops-bot',
      note: 'ticket-99 handled',
    };
    const now = Date.now();
    const accepted = await receiptRequest(first.deliveryId, receiptBody, 'receiver-secret', now);
    assert.equal(accepted.status, 201);
    const acceptedResults = accepted.json?.['results'] as {
      receipt: { status: string; actor: string; note: string; receivedAt: string };
      duplicate: boolean;
    };
    assert.equal(acceptedResults.duplicate, false);
    assert.equal(acceptedResults.receipt.status, 'acknowledged');
    assert.equal(acceptedResults.receipt.actor, 'ops-bot');
    assert.equal(acceptedResults.receipt.note, 'ticket-99 handled');
    assert.equal(Number.isFinite(Date.parse(acceptedResults.receipt.receivedAt)), true);

    const duplicate = await receiptRequest(
      first.deliveryId,
      { ...receiptBody, actor: 'another-bot', note: 'retry' },
      'receiver-secret',
      now + 1_000,
    );
    assert.equal(duplicate.status, 200);
    assert.equal((duplicate.json?.['results'] as { duplicate: boolean }).duplicate, true);
    assert.equal(
      (duplicate.json?.['results'] as { receipt: { actor: string } }).receipt.actor,
      'ops-bot',
    );

    const conflictBody: WorkbenchDownloadApprovalNotificationReceiptInput = {
      ...receiptBody,
      status: 'rejected',
    };
    const conflict = await receiptRequest(
      first.deliveryId,
      conflictBody,
      'receiver-secret',
      now + 1_000,
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json?.['code'], 'E_VIEW_CONFLICT');
    assert.match(String(conflict.json?.['detail']), /conflicts with its acknowledged state/);

    const wrongSecret = await receiptRequest(
      first.deliveryId,
      { ...receiptBody, status: 'rejected' },
      'wrong-secret',
      now + 1_000,
    );
    assert.equal(wrongSecret.status, 401);
    assert.equal(wrongSecret.json?.['code'], 'E_UNAUTHORIZED');
    const missingSignature = await receiptRequest(
      first.deliveryId,
      { ...receiptBody, status: 'rejected' },
      'receiver-secret',
      now + 1_000,
      { omitSignature: true },
    );
    assert.equal(missingSignature.status, 401);
    assert.match(String(missingSignature.json?.['detail']), /is required/);
    const malformedSignature = await receiptRequest(
      first.deliveryId,
      { ...receiptBody, status: 'rejected' },
      'receiver-secret',
      now + 1_000,
      { signatureOverride: 'sha256=abc' },
    );
    assert.equal(malformedSignature.status, 401);
    const stale = await receiptRequest(
      first.deliveryId,
      { ...receiptBody, status: 'rejected' },
      'receiver-secret',
      now - 600_000,
    );
    assert.equal(stale.status, 401);
    assert.match(String(stale.json?.['detail']), /outside the accepted clock skew window/);

    const malformedPath = await receiptRequest(
      'dlv-0123456789abcdef',
      { ...receiptBody, deliveryId: 'dlv-0123456789abcdef' },
      'receiver-secret',
      now,
    );
    assert.equal(malformedPath.status, 422);
    const unknownBody: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: 'dln-ffffffffffffffff',
      status: 'acknowledged',
      actor: '',
      note: '',
    };
    const unknown = await receiptRequest(
      'dln-ffffffffffffffff',
      unknownBody,
      'receiver-secret',
      now,
    );
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json?.['code'], 'E_VIEW_NOT_FOUND');
    const mismatched = await receiptRequest(
      'dln-ffffffffffffffff',
      receiptBody,
      'receiver-secret',
      now,
    );
    assert.equal(mismatched.status, 422);
    assert.match(String(mismatched.json?.['detail']), /must match the request path/);
    const missingStatus = await receiptRequest(
      first.deliveryId,
      { deliveryId: first.deliveryId, actor: 'ops-bot' },
      'receiver-secret',
      now,
    );
    assert.equal(missingStatus.status, 422);

    const approved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${approval.approvalId}/approve`,
      { headers: approveHeaders, body: { decision: 'approve' } },
    );
    assert.equal(approved.status, 200);
    const both = await waitForDelivered(2);
    const second = both.find((entry) => entry.event === 'approved');
    assert.ok(second !== undefined);
    // A receipt signed with the previous secret still authenticates inside the
    // rotation window declared by the target configuration.
    const rotatedBody: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: second.deliveryId,
      status: 'acknowledged',
      actor: 'rotator-bot',
      note: '',
    };
    const rotated = await receiptRequest(
      second.deliveryId,
      rotatedBody,
      'rotated-secret',
      Date.now(),
    );
    assert.equal(rotated.status, 201);
    assert.equal(
      (rotated.json?.['results'] as { receipt: { actor: string } }).receipt.actor,
      'rotator-bot',
    );

    const listed = await listNotifications();
    assert.equal(listed.length, 2);
    assert.equal(listed.find((entry) => entry.deliveryId === first.deliveryId)?.receipt?.status, 'acknowledged');
    assert.equal(listed.find((entry) => entry.deliveryId === second.deliveryId)?.receipt?.note, '');
    const searched = await listNotifications('?q=ticket-99');
    assert.equal(searched.length, 1);
    assert.equal(searched[0]?.deliveryId, first.deliveryId);
    assert.equal((await listNotifications('?q=rotator-bot')).length, 1);

    const document = JSON.parse(
      readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE), 'utf8'),
    ) as { schema: number; entries: Array<{ deliveryId: string; receipt: unknown }> };
    assert.equal(document.schema, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_SCHEMA);
    assert.equal(document.schema, 4);
    assert.equal(document.entries.length, 2);
    assert.ok(document.entries.every((entry) => entry.receipt !== null));
  } finally {
    await server.close();
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real HTTP flow: rotates download approval notification signing secrets at runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-rotate-'));
  const received: Array<{
    readonly headers: Record<string, string | string[] | undefined>;
    readonly body: string;
  }> = [];
  const receiver = createServer((req, res) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      data += chunk;
    });
    req.on('end', () => {
      received.push({ headers: req.headers, body: data });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const port = (receiver.address() as { port: number }).port;
  const notify: WorkbenchDownloadApprovalNotifyOptions = {
    url: `http://127.0.0.1:${port}/approvers`,
    secret: 'configured-secret',
    maxAttempts: 2,
    baseDelayMs: 10,
    timeoutMs: 2_000,
    targets: [
      { id: 'approvers' },
      { id: 'unsigned', secret: null, kinds: ['transcript-export'] },
    ],
  };
  const approvalOptions = {
    ttlMs: 60_000,
    bypassRoles: ['workbench-operator'],
    approverRoles: ['workbench-approver'],
    readRoles: ['workbench-reader'],
    notify,
  };
  let server = createNovaServer(configFor(dir), {
    workbenchDownloadApproval: approvalOptions,
    workbenchDownloadApprovalDeliveryIntervalMs: 15,
  });
  const verify = (request: (typeof received)[number], secret: string, header?: string): boolean => {
    const timestamp = parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(
      request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER],
      Date.now(),
    );
    const signature = request.headers[header ?? WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_HEADER];
    if (typeof signature !== 'string') return false;
    return verifyWorkbenchDownloadApprovalNotificationSignature(
      secret,
      {
        deliveryId: String(
          request.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER],
        ),
        event: request.headers[
          WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENT_HEADER
        ] as WorkbenchDownloadApprovalNotificationEvent,
        body: request.body,
      },
      timestamp,
      signature,
    );
  };
  try {
    let { host, port: serverPort } = await server.listen();
    let base = `http://${host}:${serverPort}`;
    const readHeaders = { 'x-novadb-roles': 'workbench-reader' };
    const approveHeaders = { 'x-novadb-roles': 'workbench-approver' };
    const rotatePath = '/workbench/download-approvals/notifications/rotate-secret';

    const requested = await http(base, 'GET', '/workbench/overview/history/export', {
      headers: { 'x-novadb-principal': 'alice@ops' },
    });
    assert.equal(requested.status, 202);
    const firstApproval = approvalOf(requested.json);
    const listed = await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(listed.status, 200);
    assert.equal(received.length, 1);
    assert.equal(verify(received[0]!, 'configured-secret'), true);

    // Rotation validates roles, query, target configuration, body shape and window bounds.
    const denied = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: readHeaders,
      body: {},
    });
    assert.equal(denied.status, 403);
    const noTarget = await http(base, 'POST', rotatePath, {
      headers: approveHeaders,
      body: {},
    });
    assert.equal(noTarget.status, 422);
    assert.equal(noTarget.json?.['code'], 'E_VIEW_BAD_INPUT');
    const badTarget = await http(base, 'POST', `${rotatePath}?target=Ops`, {
      headers: approveHeaders,
      body: {},
    });
    assert.equal(badTarget.status, 422);
    const extraQuery = await http(base, 'POST', `${rotatePath}?target=approvers&extra=1`, {
      headers: approveHeaders,
      body: {},
    });
    assert.equal(extraQuery.status, 400);
    const unknownTarget = await http(base, 'POST', `${rotatePath}?target=missing`, {
      headers: approveHeaders,
      body: {},
    });
    assert.equal(unknownTarget.status, 404);
    assert.equal(unknownTarget.json?.['code'], 'E_VIEW_NOT_FOUND');
    const unsigned = await http(base, 'POST', `${rotatePath}?target=unsigned`, {
      headers: approveHeaders,
      body: {},
    });
    assert.equal(unsigned.status, 422);
    assert.match(
      String(unsigned.json?.['detail']),
      /does not sign deliveries with a secret/,
    );
    const badBody = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: approveHeaders,
      body: [],
    });
    assert.equal(badBody.status, 422);
    const extraField = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: approveHeaders,
      body: { windowMs: 60_000, extra: 1 },
    });
    assert.equal(extraField.status, 422);
    assert.match(
      String(extraField.json?.['detail']),
      /body\.extra is not a supported field/,
    );
    const badWindow = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: approveHeaders,
      body: { windowMs: 1_000 },
    });
    assert.equal(badWindow.status, 422);
    assert.match(
      String(badWindow.json?.['detail']),
      /windowMs must be an integer between 60000 and 604800000/,
    );
    const badSecret = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: approveHeaders,
      body: { secret: 'too-short' },
    });
    assert.equal(badSecret.status, 422);
    assert.match(
      String(badSecret.json?.['detail']),
      /secret must be a visible ASCII string of 32 to 512 characters/,
    );
    assert.equal(received.length, 1);

    // Rotate with an explicit window and sign the next delivery with the new secret.
    const rotateAt = Date.now();
    const rotateHeaders = { ...approveHeaders, 'x-novadb-principal': 'rotator@ops' };
    const rotated = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: rotateHeaders,
      body: { windowMs: 120_000 },
    });
    assert.equal(rotated.status, 200);
    const firstRotation = rotated.json?.['results'] as {
      target: string;
      secret: string;
      expiresAt: string;
    };
    assert.equal(firstRotation.target, 'approvers');
    assert.match(firstRotation.secret, /^dlsec_[0-9a-f]{48}$/);
    const firstExpiry = Date.parse(firstRotation.expiresAt);
    assert.ok(firstExpiry >= rotateAt + 120_000);
    assert.ok(firstExpiry <= Date.now() + 120_000);

    // The rotation audit records the acting principal and secret fingerprints, never secrets.
    const rotationsPath = '/workbench/download-approvals/notifications/rotations';
    const deniedAudit = await http(base, 'GET', rotationsPath, { headers: {} });
    assert.equal(deniedAudit.status, 403);
    const firstAudit = await http(base, 'GET', rotationsPath, { headers: readHeaders });
    assert.equal(firstAudit.status, 200);
    const firstAuditPage = firstAudit.json?.['results'] as {
      events: Array<Record<string, unknown>>;
      matched: number;
      total: number;
      nextBefore: number | null;
    };
    assert.equal(firstAuditPage.matched, 1);
    assert.equal(firstAuditPage.total, 1);
    assert.equal(firstAuditPage.nextBefore, null);
    assert.equal(firstAuditPage.events.length, 1);
    const firstEvent = firstAuditPage.events[0]!;
    assert.match(String(firstEvent['at']), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepEqual(
      {
        sequence: firstEvent['sequence'],
        action: firstEvent['action'],
        target: firstEvent['target'],
        actor: firstEvent['actor'],
        source: firstEvent['source'],
        windowMs: firstEvent['windowMs'],
        fingerprint: firstEvent['fingerprint'],
        previousFingerprint: firstEvent['previousFingerprint'],
        expiresAt: firstEvent['expiresAt'],
      },
      {
        sequence: 1,
        action: 'secret.rotated',
        target: 'approvers',
        actor: 'rotator@ops',
        source: 'generated',
        windowMs: 120_000,
        fingerprint: workbenchDownloadApprovalNotificationSecretFingerprint(
          firstRotation.secret,
        ),
        previousFingerprint: workbenchDownloadApprovalNotificationSecretFingerprint(
          'configured-secret',
        ),
        expiresAt: firstRotation.expiresAt,
      },
    );
    assert.equal(JSON.stringify(firstAudit.json).includes(firstRotation.secret), false);

    const approved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${firstApproval.approvalId}/approve`,
      {
        headers: { ...approveHeaders, 'x-novadb-principal': 'bob@ops' },
        body: { decision: 'approve', reason: 'audited' },
      },
    );
    assert.equal(approved.status, 200);
    const afterApprove = await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(afterApprove.status, 200);
    assert.equal(received.length, 2);
    assert.equal(verify(received[1]!, firstRotation.secret), true);
    assert.equal(verify(received[1]!, 'configured-secret'), false);
    assert.equal(
      verify(received[1]!, 'configured-secret', WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER),
      true,
    );
    const approvedDeliveryId = String(
      received[1]!.headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_DELIVERY_HEADER],
    );

    // A receipt signed with the replaced secret is still accepted inside the rotation window.
    const receiptInput: WorkbenchDownloadApprovalNotificationReceiptInput = {
      deliveryId: approvedDeliveryId,
      status: 'acknowledged',
      actor: 'approvers-bot',
      note: 'handled',
    };
    const receiptTimestamp = Date.now();
    const receipt = await http(
      base,
      'POST',
      `/workbench/download-approvals/notifications/${approvedDeliveryId}/receipt`,
      {
        headers: {
          [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER]: String(receiptTimestamp),
          [WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER]:
            workbenchDownloadApprovalNotificationReceiptSignature(
              'configured-secret',
              receiptInput,
              receiptTimestamp,
            ),
        },
        body: receiptInput,
      },
    );
    assert.equal(receipt.status, 201);

    // A second rotation with the default window replaces the current secret again.
    const secondRotated = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: rotateHeaders,
    });
    assert.equal(secondRotated.status, 200);
    const secondRotation = secondRotated.json?.['results'] as {
      target: string;
      secret: string;
      expiresAt: string;
    };
    assert.match(secondRotation.secret, /^dlsec_[0-9a-f]{48}$/);
    assert.notEqual(secondRotation.secret, firstRotation.secret);
    const secondExpiry = Date.parse(secondRotation.expiresAt);
    assert.ok(secondExpiry > Date.now() + 86_000_000);
    assert.ok(secondExpiry <= Date.now() + 86_400_000);
    const sameSecret = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: rotateHeaders,
      body: { secret: secondRotation.secret },
    });
    assert.equal(sameSecret.status, 422);
    assert.match(
      String(sameSecret.json?.['detail']),
      /secret must differ from the current signing secret/,
    );

    const secondRequested = await http(base, 'GET', '/workbench/overview/history/export?since=1', {
      headers: { 'x-novadb-principal': 'carol@ops' },
    });
    assert.equal(secondRequested.status, 202);
    const secondApproval = approvalOf(secondRequested.json);
    await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(received.length, 3);
    assert.equal(verify(received[2]!, secondRotation.secret), true);
    assert.equal(
      verify(received[2]!, firstRotation.secret, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER),
      true,
    );
    assert.equal(
      verify(received[2]!, 'configured-secret', WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER),
      false,
    );
    const secondApproved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${secondApproval.approvalId}/approve`,
      {
        headers: { ...approveHeaders, 'x-novadb-principal': 'dave@ops' },
        body: { decision: 'approve', reason: 'audited' },
      },
    );
    assert.equal(secondApproved.status, 200);
    await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(received.length, 4);
    assert.equal(verify(received[3]!, secondRotation.secret), true);
    assert.equal(
      verify(received[3]!, firstRotation.secret, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER),
      true,
    );

    const rotationDocument = JSON.parse(
      readFileSync(join(dir, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_FILE), 'utf8'),
    ) as {
      schema: number;
      rotations: Array<{
        target: string;
        configuredSecret: string;
        secret: string;
        previousSecret: string;
        previousSecretExpiresAt: number;
      }>;
    };
    assert.equal(rotationDocument.schema, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_SCHEMA);
    assert.deepEqual(rotationDocument.rotations, [
      {
        target: 'approvers',
        configuredSecret: 'configured-secret',
        secret: secondRotation.secret,
        previousSecret: firstRotation.secret,
        previousSecretExpiresAt: secondExpiry,
      },
    ]);

    // The rotation survives a restart: restored deliveries still use the rotated secret.
    await server.close();
    server = createNovaServer(configFor(dir), {
      workbenchDownloadApproval: approvalOptions,
      workbenchDownloadApprovalDeliveryIntervalMs: 15,
    });
    ({ host, port: serverPort } = await server.listen());
    base = `http://${host}:${serverPort}`;
    const thirdRequested = await http(base, 'GET', '/workbench/overview/history/export?since=2', {
      headers: { 'x-novadb-principal': 'erin@ops' },
    });
    assert.equal(thirdRequested.status, 202);
    const thirdApproval = approvalOf(thirdRequested.json);
    await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(received.length, 5);
    assert.equal(verify(received[4]!, secondRotation.secret), true);
    assert.equal(
      verify(received[4]!, firstRotation.secret, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER),
      true,
    );
    const thirdApproved = await http(
      base,
      'POST',
      `/workbench/download-approvals/${thirdApproval.approvalId}/approve`,
      {
        headers: { ...approveHeaders, 'x-novadb-principal': 'frank@ops' },
        body: { decision: 'approve', reason: 'audited' },
      },
    );
    assert.equal(thirdApproved.status, 200);
    await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(received.length, 6);
    assert.equal(verify(received[5]!, secondRotation.secret), true);
    assert.equal(
      verify(received[5]!, firstRotation.secret, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER),
      true,
    );

    // An operator can supply its own secret; the audit records the operator source and
    // still exposes only fingerprints.
    const operatorSecret = 'operator-supplied-signing-secret-0123456789abcdef';
    const operatorRotated = await http(base, 'POST', `${rotatePath}?target=approvers`, {
      headers: { ...approveHeaders, 'x-novadb-principal': 'grace@ops' },
      body: { secret: operatorSecret, windowMs: 60_000 },
    });
    assert.equal(operatorRotated.status, 200);
    const thirdRotation = operatorRotated.json?.['results'] as {
      target: string;
      secret: string;
      expiresAt: string;
    };
    assert.equal(thirdRotation.secret, operatorSecret);
    const fourthRequested = await http(base, 'GET', '/workbench/overview/history/export?since=3', {
      headers: { 'x-novadb-principal': 'henry@ops' },
    });
    assert.equal(fourthRequested.status, 202);
    await http(base, 'GET', '/workbench/download-approvals/notifications', {
      headers: readHeaders,
    });
    assert.equal(received.length, 7);
    assert.equal(verify(received[6]!, operatorSecret), true);
    assert.equal(
      verify(received[6]!, secondRotation.secret, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_PREVIOUS_HEADER),
      true,
    );

    const allAudit = await http(base, 'GET', `${rotationsPath}?limit=10`, { headers: readHeaders });
    assert.equal(allAudit.status, 200);
    const allAuditPage = allAudit.json?.['results'] as {
      events: Array<Record<string, unknown>>;
      matched: number;
      total: number;
      nextBefore: number | null;
    };
    assert.equal(allAuditPage.total, 3);
    assert.equal(allAuditPage.matched, 3);
    assert.equal(allAuditPage.nextBefore, null);
    assert.deepEqual(
      allAuditPage.events.map((entry) => entry['sequence']),
      [3, 2, 1],
    );
    assert.equal(allAuditPage.events[0]!['source'], 'operator');
    assert.equal(allAuditPage.events[0]!['actor'], 'grace@ops');
    assert.equal(
      allAuditPage.events[0]!['fingerprint'],
      workbenchDownloadApprovalNotificationSecretFingerprint(operatorSecret),
    );
    assert.equal(
      allAuditPage.events[0]!['previousFingerprint'],
      workbenchDownloadApprovalNotificationSecretFingerprint(secondRotation.secret),
    );
    assert.equal(allAuditPage.events[0]!['expiresAt'], thirdRotation.expiresAt);

    const firstPage = await http(base, 'GET', `${rotationsPath}?limit=1`, { headers: readHeaders });
    const firstPageResults = firstPage.json?.['results'] as {
      events: Array<Record<string, unknown>>;
      matched: number;
      total: number;
      nextBefore: number | null;
    };
    assert.deepEqual(
      firstPageResults.events.map((entry) => entry['sequence']),
      [3],
    );
    assert.equal(firstPageResults.nextBefore, 3);
    assert.equal(firstPageResults.matched, 3);
    const nextPage = await http(
      base,
      'GET',
      `${rotationsPath}?limit=1&before=${firstPageResults.nextBefore}`,
      { headers: readHeaders },
    );
    const nextPageResults = nextPage.json?.['results'] as {
      events: Array<Record<string, unknown>>;
      nextBefore: number | null;
    };
    assert.deepEqual(
      nextPageResults.events.map((entry) => entry['sequence']),
      [2],
    );
    assert.equal(nextPageResults.nextBefore, 2);
    const bySource = await http(base, 'GET', `${rotationsPath}?source=operator`, {
      headers: readHeaders,
    });
    const bySourceResults = bySource.json?.['results'] as {
      events: Array<Record<string, unknown>>;
      matched: number;
      total: number;
    };
    assert.deepEqual(
      bySourceResults.events.map((entry) => entry['sequence']),
      [3],
    );
    assert.equal(bySourceResults.matched, 1);
    assert.equal(bySourceResults.total, 3);
    const byActor = await http(
      base,
      'GET',
      `${rotationsPath}?actor=rotator%40ops&source=generated&target=approvers`,
      { headers: readHeaders },
    );
    const byActorResults = byActor.json?.['results'] as {
      events: Array<Record<string, unknown>>;
    };
    assert.deepEqual(
      byActorResults.events.map((entry) => entry['sequence']),
      [2, 1],
    );
    const auditText = readFileSync(
      join(dir, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_FILE),
      'utf8',
    );
    assert.equal(auditText.includes(operatorSecret), false);
    assert.equal(auditText.includes(firstRotation.secret), false);
    assert.equal(auditText.includes(secondRotation.secret), false);
    assert.equal(auditText.includes('configured-secret'), false);
  } finally {
    await server.close();
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
