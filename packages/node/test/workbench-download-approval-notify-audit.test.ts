import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS,
} from '@agentix-e/novadb-extension-workbench';
import { NovaError } from '../src/errors.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_FILE,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_SCHEMA,
  WorkbenchDownloadApprovalNotifyAuditStore,
  type WorkbenchDownloadApprovalNotifyAuditRecordInput,
} from '../src/http/workbench-download-approval-notify-audit.ts';

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function auditInput(
  overrides: Partial<WorkbenchDownloadApprovalNotifyAuditRecordInput> = {},
): WorkbenchDownloadApprovalNotifyAuditRecordInput {
  return {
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

function validEvent(sequence: number, overrides: Record<string, unknown> = {}): unknown {
  return {
    sequence,
    at: `2027-01-01T00:00:0${sequence}.000Z`,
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

test('rotation audit store records, persists, trims and lists bounded events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-notify-audit-'));
  try {
    const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_FILE);
    const store = new WorkbenchDownloadApprovalNotifyAuditStore({ filePath });
    assert.equal(store.size, 0);
    assert.deepEqual(store.list(5), []);
    const first = store.record(auditInput(), 1_000);
    assert.deepEqual(first, {
      sequence: 1,
      at: '1970-01-01T00:00:01.000Z',
      action: 'secret.rotated',
      target: 'ops',
      actor: 'root@platform',
      source: 'generated',
      windowMs: 60_000,
      fingerprint: 'sha256:0123456789abcdef',
      previousFingerprint: 'sha256:fedcba9876543210',
      expiresAt: '2027-01-01T00:01:00.000Z',
    });
    assert.equal(Object.isFrozen(first), true);
    const second = store.record(
      auditInput({ target: 'billing', actor: 'ops@platform', source: 'operator' }),
      2_000,
    );
    assert.equal(second.sequence, 2);
    assert.equal(store.size, 2);
    assert.deepEqual(
      store.list(2).map((entry) => entry.sequence),
      [2, 1],
    );
    assert.deepEqual(
      store.list(1).map((entry) => entry.sequence),
      [2],
    );
    assert.deepEqual(
      store.list(5).map((entry) => entry.sequence),
      [2, 1],
    );
    for (const bad of [0, -1, 1.5, MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS + 1, Number.NaN]) {
      assert.throws(() => store.list(bad), RangeError);
    }
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      sequence: number;
      events: unknown[];
    };
    assert.equal(document.schema, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_SCHEMA);
    assert.equal(document.sequence, 2);
    assert.equal(document.events.length, 2);
    assert.equal(JSON.stringify(document).includes('dlsec_'), false);

    const restored = new WorkbenchDownloadApprovalNotifyAuditStore({ filePath });
    assert.equal(restored.size, 2);
    assert.equal(restored.record(auditInput(), 3_000).sequence, 3);

    // Trimming keeps the most recent bounded events.
    const bounded = new WorkbenchDownloadApprovalNotifyAuditStore();
    for (let index = 1; index <= MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS + 2; index += 1) {
      bounded.record(auditInput(), index);
    }
    assert.equal(bounded.size, MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS);
    const newest = bounded.list(1);
    assert.equal(newest[0]!.sequence, MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS + 2);
    const all = bounded.list(MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS);
    assert.equal(all.length, MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_EVENTS);
    assert.equal(all[all.length - 1]!.sequence, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation audit store pages and filters events through validated queries', () => {
  const store = new WorkbenchDownloadApprovalNotifyAuditStore();
  store.record(auditInput(), 1);
  store.record(auditInput({ target: 'billing', source: 'operator' }), 2);
  store.record(auditInput({ actor: 'ops@platform' }), 3);
  const all = store.page({});
  assert.deepEqual(
    all.events.map((entry) => entry.sequence),
    [3, 2, 1],
  );
  assert.equal(all.matched, 3);
  assert.equal(all.total, 3);
  assert.equal(all.nextBefore, null);
  const page = store.page({ limit: 1 });
  assert.deepEqual(
    page.events.map((entry) => entry.sequence),
    [3],
  );
  assert.equal(page.nextBefore, 3);
  const next = store.page({ limit: 1, before: page.nextBefore });
  assert.deepEqual(
    next.events.map((entry) => entry.sequence),
    [2],
  );
  assert.equal(next.nextBefore, 2);
  const filtered = store.page({ target: 'ops', actor: 'ops@platform', source: 'generated' });
  assert.deepEqual(
    filtered.events.map((entry) => entry.sequence),
    [3],
  );
  assert.equal(filtered.matched, 1);
  assert.equal(filtered.total, 3);
  assert.throws(
    () => store.page({ limit: '0' }),
    (error: unknown) => isBadInput(error),
  );
  assert.equal(store.size, 3);
  const empty = store.page({ target: 'missing' });
  assert.deepEqual(empty.events, []);
  assert.equal(empty.matched, 0);
  assert.equal(empty.nextBefore, null);
});

test('rotation audit store tolerates corrupt documents and unwritable paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-notify-audit-corrupt-'));
  try {
    const events = [validEvent(1), validEvent(2)];
    const documents: unknown[] = [
      'not json',
      null,
      [],
      { schema: 2, sequence: 0, events: [] },
      { schema: 1, sequence: 0, events: [], extra: true },
      { schema: 1, sequence: -1, events: [] },
      { schema: 1, sequence: '0', events: [] },
      { schema: 1, sequence: 0, events: 'nope' },
      { schema: 1, sequence: 0, events: [{}] },
      { schema: 1, sequence: 3, events: [] },
      { schema: 1, sequence: 2, events: events.slice(0, 1) },
      { schema: 1, sequence: 3, events },
      {
        schema: 1,
        sequence: 3,
        events: [events[0], { ...(events[0] as object), sequence: 1 }, validEvent(3)],
      },
    ];
    for (const [index, document] of documents.entries()) {
      const filePath = join(dir, `corrupt-${index}.json`);
      writeFileSync(filePath, typeof document === 'string' ? document : JSON.stringify(document));
      const store = new WorkbenchDownloadApprovalNotifyAuditStore({ filePath });
      assert.equal(store.size, 0, `document ${index}`);
      assert.deepEqual(store.list(5), [], `document ${index}`);
    }
    const emptyPath = join(dir, 'empty.json');
    writeFileSync(emptyPath, JSON.stringify({ schema: 1, sequence: 0, events: [] }));
    assert.equal(new WorkbenchDownloadApprovalNotifyAuditStore({ filePath: emptyPath }).size, 0);

    // Rename failure: the document path is an existing directory.
    const blocked = join(dir, 'blocked');
    mkdirSync(blocked);
    const blockedStore = new WorkbenchDownloadApprovalNotifyAuditStore({ filePath: blocked });
    assert.equal(blockedStore.record(auditInput(), 1_000).sequence, 1);
    assert.equal(blockedStore.size, 1);

    // Directory creation failure: the parent path is an existing file.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const parentBlocked = new WorkbenchDownloadApprovalNotifyAuditStore({
      filePath: join(blocker, 'audit.json'),
    });
    assert.equal(parentBlocked.record(auditInput(), 1_000).sequence, 1);
    assert.equal(parentBlocked.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation audit store rejects malformed records without changing the trail', () => {
  const store = new WorkbenchDownloadApprovalNotifyAuditStore();
  assert.throws(
    () => store.record(auditInput({ target: 'bad target' }), 1_000),
    (error: unknown) => isBadInput(error),
  );
  assert.throws(
    () => store.record(auditInput({ windowMs: 10 }), 1_000),
    (error: unknown) => isBadInput(error),
  );
  assert.throws(
    () => store.record(auditInput({ expiresAt: 'tomorrow' }), 1_000),
    (error: unknown) => isBadInput(error),
  );
  assert.equal(store.size, 0);
  assert.equal(store.record(auditInput(), 1_000).sequence, 1);
});
