import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovaError } from '../src/errors.ts';
import type { WorkbenchDownloadApprovalNotifyTargetSettings } from '../src/http/workbench-download-approvals.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_FILE,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_SCHEMA,
  WorkbenchDownloadApprovalNotifySecretRotationStore,
  applyWorkbenchDownloadApprovalNotifySecretRotations,
  type WorkbenchDownloadApprovalNotifySecretRotation,
  type WorkbenchDownloadApprovalNotifySecretRotationInput,
} from '../src/http/workbench-download-approval-notify-rotations.ts';

function isBadInput(error: unknown): boolean {
  return error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT' && error.status === 422;
}

function target(
  id: string,
  secret: string | null,
): WorkbenchDownloadApprovalNotifyTargetSettings {
  return Object.freeze({
    id,
    url: `http://127.0.0.1:1/${id}`,
    token: null,
    secret,
    previousSecret: null,
    previousSecretExpiresAt: null,
    maxAttempts: 3,
    baseDelayMs: 10,
    timeoutMs: 1_000,
    events: null,
    kinds: null,
    format: 'generic',
    slack: null,
    pagerduty: null,
  });
}

function rotationInput(
  overrides: Partial<WorkbenchDownloadApprovalNotifySecretRotationInput> = {},
): WorkbenchDownloadApprovalNotifySecretRotationInput {
  return {
    target: 'ops',
    configuredSecret: 'configured-ops',
    secret: 'dlsec_first',
    previousSecret: 'configured-ops',
    expiresAt: 5_000,
    ...overrides,
  };
}

test('rotation store sorts, replaces, prunes and validates rotations', () => {
  const memory = new WorkbenchDownloadApprovalNotifySecretRotationStore();
  assert.deepEqual(memory.list(0), []);
  const ops = rotationInput();
  const stored = memory.set(ops, 1_000);
  assert.deepEqual(stored, [
    {
      target: 'ops',
      configuredSecret: 'configured-ops',
      secret: 'dlsec_first',
      previousSecret: 'configured-ops',
      previousSecretExpiresAt: 5_000,
    },
  ]);
  assert.equal(Object.isFrozen(stored), true);
  assert.equal(Object.isFrozen(stored[0]), true);
  const approvers = rotationInput({
    target: 'approvers',
    configuredSecret: 'configured-approvers',
    secret: 'dlsec_approvers',
    previousSecret: 'configured-approvers',
    expiresAt: 9_000,
  });
  const sorted = memory.set(approvers, 1_000);
  assert.deepEqual(
    sorted.map((rotation) => rotation.target),
    ['approvers', 'ops'],
  );
  const replaced = memory.set(
    rotationInput({ secret: 'dlsec_second', previousSecret: 'dlsec_first', expiresAt: 6_000 }),
    1_000,
  );
  assert.deepEqual(
    replaced.map((rotation) => [rotation.target, rotation.secret, rotation.previousSecret]),
    [
      ['approvers', 'dlsec_approvers', 'configured-approvers'],
      ['ops', 'dlsec_second', 'dlsec_first'],
    ],
  );

  // Expired previous secrets collapse at the boundary and stay sorted.
  assert.deepEqual(memory.list(6_000), [
    {
      target: 'approvers',
      configuredSecret: 'configured-approvers',
      secret: 'dlsec_approvers',
      previousSecret: 'configured-approvers',
      previousSecretExpiresAt: 9_000,
    },
    {
      target: 'ops',
      configuredSecret: 'configured-ops',
      secret: 'dlsec_second',
      previousSecret: null,
      previousSecretExpiresAt: null,
    },
  ]);
  assert.deepEqual(memory.list(9_000), [
    {
      target: 'approvers',
      configuredSecret: 'configured-approvers',
      secret: 'dlsec_approvers',
      previousSecret: null,
      previousSecretExpiresAt: null,
    },
    {
      target: 'ops',
      configuredSecret: 'configured-ops',
      secret: 'dlsec_second',
      previousSecret: null,
      previousSecretExpiresAt: null,
    },
  ]);

  const invalid: unknown[] = [
    null,
    rotationInput({ target: 'Ops' }),
    rotationInput({ configuredSecret: '' }),
    rotationInput({ configuredSecret: 'has space' }),
    rotationInput({ secret: 5 as never }),
    rotationInput({ secret: 'x'.repeat(513) }),
    rotationInput({ secret: 'has space' }),
    rotationInput({ previousSecret: '' }),
    rotationInput({ previousSecret: 'has space' }),
    rotationInput({ expiresAt: 0 }),
    rotationInput({ expiresAt: 1.5 }),
    rotationInput({ expiresAt: 'tomorrow' as never }),
  ];
  for (const input of invalid) {
    assert.throws(
      () => memory.set(input as never, 1_000),
      (error: unknown) =>
        isBadInput(error) && /rotation[. ]/.test((error as NovaError).detail ?? ''),
    );
  }

  const bounded = new WorkbenchDownloadApprovalNotifySecretRotationStore();
  for (let index = 0; index < 8; index += 1) {
    bounded.set(rotationInput({ target: `target-${index}` }), 1_000);
  }
  assert.equal(bounded.list(1_000).length, 8);
  assert.throws(
    () => bounded.set(rotationInput({ target: 'target-8' }), 1_000),
    (error: unknown) => isBadInput(error) && (error as NovaError).detail === 'too many notification secret rotations',
  );
  // Replacing an existing target never trips the entry bound.
  assert.equal(bounded.set(rotationInput({ target: 'target-0' }), 1_000).length, 8);
});

test('rotation store persists, restores and rejects malformed documents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-download-approval-rotations-'));
  try {
    const filePath = join(dir, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_FILE);
    const store = new WorkbenchDownloadApprovalNotifySecretRotationStore({ filePath });
    assert.deepEqual(store.list(1_000), []);
    const first = rotationInput();
    store.set(first, 1_000);
    assert.equal(existsSync(filePath), true);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    const document = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      rotations: WorkbenchDownloadApprovalNotifySecretRotation[];
    };
    assert.equal(document.schema, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_SCHEMA);
    assert.deepEqual(document.rotations, [
      {
        target: 'ops',
        configuredSecret: 'configured-ops',
        secret: 'dlsec_first',
        previousSecret: 'configured-ops',
        previousSecretExpiresAt: 5_000,
      },
    ]);

    const reloaded = new WorkbenchDownloadApprovalNotifySecretRotationStore({ filePath });
    assert.deepEqual(reloaded.list(4_999), document.rotations);
    // Pruning an expired previous secret rewrites the document without it.
    reloaded.list(5_000);
    const pruned = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schema: number;
      rotations: WorkbenchDownloadApprovalNotifySecretRotation[];
    };
    assert.deepEqual(pruned.rotations, [
      {
        target: 'ops',
        configuredSecret: 'configured-ops',
        secret: 'dlsec_first',
        previousSecret: null,
        previousSecretExpiresAt: null,
      },
    ]);
    const afterPrune = new WorkbenchDownloadApprovalNotifySecretRotationStore({ filePath });
    assert.deepEqual(afterPrune.list(5_000), pruned.rotations);

    const valid = { ...document.rotations[0]! };
    const corrupt: unknown[] = [
      'not json',
      null,
      [],
      { schema: 2, rotations: [] },
      { schema: 1, rotations: [], extra: true },
      { schema: 1, rotations: 'nope' },
      {
        schema: 1,
        rotations: Array.from({ length: 9 }, (_, index) => ({
          ...valid,
          target: `target-${index}`,
        })),
      },
      { schema: 1, rotations: [null] },
      { schema: 1, rotations: [{ ...valid, extra: 1 }] },
      { schema: 1, rotations: [{ ...valid, target: 'BAD' }] },
      { schema: 1, rotations: [{ ...valid, configuredSecret: '' }] },
      { schema: 1, rotations: [{ ...valid, configuredSecret: 'has space' }] },
      { schema: 1, rotations: [{ ...valid, secret: 5 }] },
      { schema: 1, rotations: [{ ...valid, secret: 'x'.repeat(513) }] },
      { schema: 1, rotations: [{ ...valid, previousSecret: null }] },
      { schema: 1, rotations: [{ ...valid, previousSecretExpiresAt: null }] },
      { schema: 1, rotations: [{ ...valid, previousSecret: 'has space' }] },
      { schema: 1, rotations: [{ ...valid, previousSecretExpiresAt: 0 }] },
      { schema: 1, rotations: [{ ...valid, previousSecretExpiresAt: 1.5 }] },
      { schema: 1, rotations: [valid, valid] },
    ];
    for (const [index, documentValue] of corrupt.entries()) {
      const corruptPath = join(dir, `corrupt-${index}.json`);
      writeFileSync(
        corruptPath,
        typeof documentValue === 'string' ? documentValue : JSON.stringify(documentValue),
      );
      const corruptStore = new WorkbenchDownloadApprovalNotifySecretRotationStore({
        filePath: corruptPath,
      });
      assert.deepEqual(corruptStore.list(0), [], `document ${index}`);
      // A malformed document is replaced by the next recorded rotation.
      assert.equal(corruptStore.set(first, 1_000).length, 1);
    }

    const blocked = join(dir, 'blocked');
    mkdirSync(blocked);
    const blockedStore = new WorkbenchDownloadApprovalNotifySecretRotationStore({
      filePath: blocked,
    });
    blockedStore.set(first, 1_000);
    assert.equal(blockedStore.list(1_000).length, 1);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const parentBlocked = new WorkbenchDownloadApprovalNotifySecretRotationStore({
      filePath: join(blocker, 'rotations.json'),
    });
    parentBlocked.set(first, 1_000);
    assert.equal(parentBlocked.list(1_000).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('target overlay applies only rotations that match a configured signing secret', () => {
  const targets: readonly WorkbenchDownloadApprovalNotifyTargetSettings[] = Object.freeze([
    target('approvers', 'configured-approvers'),
    target('ops', 'configured-ops'),
    target('unsigned', null),
  ]);
  assert.equal(applyWorkbenchDownloadApprovalNotifySecretRotations(targets, []), targets);
  const rotation: WorkbenchDownloadApprovalNotifySecretRotation = Object.freeze({
    target: 'approvers',
    configuredSecret: 'configured-approvers',
    secret: 'dlsec_new',
    previousSecret: 'configured-approvers',
    previousSecretExpiresAt: 5_000,
  });
  const applied = applyWorkbenchDownloadApprovalNotifySecretRotations(targets, [rotation]);
  assert.equal(Object.isFrozen(applied), true);
  assert.equal(applied[0]!.secret, 'dlsec_new');
  assert.equal(Object.isFrozen(applied[0]), true);
  assert.equal(applied[0]!.previousSecret, 'configured-approvers');
  assert.equal(applied[0]!.previousSecretExpiresAt, 5_000);
  assert.equal(applied[0]!.url, 'http://127.0.0.1:1/approvers');
  assert.equal(applied[1], targets[1]);
  assert.equal(applied[2], targets[2]);

  // A rotation for a superseded configured secret or an unsigned target is stale and ignored.
  const stale = applyWorkbenchDownloadApprovalNotifySecretRotations(targets, [
    { ...rotation, configuredSecret: 'older-secret' },
    { ...rotation, target: 'unsigned', configuredSecret: 'configured-unsigned' },
    { ...rotation, target: 'missing' },
  ]);
  assert.equal(stale[0], targets[0]);
  assert.equal(stale[2], targets[2]);

  // A pruned rotation clears both previous-secret fields on the effective target.
  const pruned = applyWorkbenchDownloadApprovalNotifySecretRotations(targets, [
    { ...rotation, previousSecret: null, previousSecretExpiresAt: null },
  ]);
  assert.equal(pruned[0]!.secret, 'dlsec_new');
  assert.equal(pruned[0]!.previousSecret, null);
  assert.equal(pruned[0]!.previousSecretExpiresAt, null);
});
