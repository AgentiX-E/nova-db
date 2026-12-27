import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_LOCK_STALE_MS,
  DEFAULT_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS,
  DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS,
  EXTENSION_APPROVAL_STORE_SCHEMA,
  ExtensionApprovalLedger,
  ExtensionApprovalSweeper,
  MAX_EXTENSION_APPROVAL_LOCK_STALE_MS,
  MAX_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS,
  MIN_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS,
  type ExtensionApprovalLedgerOptions,
} from '../src/http/extension-approvals.ts';
import { withExtensionLedgerLock } from '../src/http/extension-ledger-lock.ts';
import {
  ExtensionLifecycleSurface,
  type ExtensionLifecycleSettings,
} from '../src/http/extension-lifecycle.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-approvals-shared-'));
}

function inputFor(
  id: string,
  requestedAt: number,
  extra: Readonly<Record<string, unknown>> = {},
): Parameters<ExtensionApprovalLedger['open']>[0] {
  return {
    id,
    slotId: 'ai',
    action: 'install',
    version: '1.0.0',
    nodeId: 'node-a',
    details: { version: '1.0.0' },
    requestedAt,
    ...extra,
  } as Parameters<ExtensionApprovalLedger['open']>[0];
}

function storedRecords(file: string): readonly Record<string, unknown>[] {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    records: readonly Record<string, unknown>[];
  };
  return parsed.records;
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

test('shared approval ledger reloads across processes and serializes quorum decisions', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'approvals.json');
    const lock = `${file}.lock`;
    const first = new ExtensionApprovalLedger({ file, ttlMs: 5_000, now: () => 1_000 });
    const second = new ExtensionApprovalLedger({ file, ttlMs: 5_000, now: () => 1_000 });
    assert.equal(first.list().length, 0);
    assert.equal(existsSync(lock), false);

    first.open(inputFor('one', 1_000, { requiredApprovals: 2 }));
    assert.equal(existsSync(lock), false);
    assert.deepEqual(
      second.list().map((record) => record.id),
      ['one'],
    );
    second.open(inputFor('two', 1_010));
    assert.deepEqual(
      first.list().map((record) => record.id),
      ['one', 'two'],
    );
    assert.deepEqual(
      storedRecords(file).map((record) => record['id']),
      ['one', 'two'],
    );

    const firstVote = first.decide('one', {
      state: 'approved',
      decidedAt: 1_020,
      decidedBy: 'alice',
    });
    assert.equal(firstVote.state, 'pending');
    assert.deepEqual(
      firstVote.signatures.map((signature) => signature.approver),
      ['alice'],
    );
    const seen = second.get('one');
    assert.equal(seen?.signatures.length, 1);
    const secondVote = second.decide('one', {
      state: 'approved',
      decidedAt: 1_030,
      decidedBy: 'bob',
    });
    assert.equal(secondVote.state, 'approved');
    assert.deepEqual(
      secondVote.signatures.map((signature) => signature.approver),
      ['alice', 'bob'],
    );
    assert.equal(first.get('one')?.state, 'approved');
    assert.throws(
      () =>
        first.decide('one', {
          state: 'approved',
          decidedAt: 1_040,
          decidedBy: 'carol',
        }),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );
    second.complete('one', 1_050);
    assert.equal(first.get('one')?.executedAt, 1_050);

    first.open(inputFor('three', 1_060));
    const decided = first.decide('three', {
      state: 'approved',
      decidedAt: 1_061,
      decidedBy: 'alice',
    });
    assert.equal(decided.state, 'approved');
    assert.throws(
      () =>
        second.decide('three', {
          state: 'rejected',
          decidedAt: 1_062,
          decidedBy: 'bob',
        }),
      isCode('E_EXTENSION_APPROVAL_STATE'),
    );
    assert.deepEqual(
      second.list().map((record) => record.id),
      ['one', 'two', 'three'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sweep persists expired approvals without losing concurrent records or decided ones', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'approvals.json');
    let now = 2_000;
    const writer = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => now });
    const reader = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => now });
    writer.open(inputFor('old', 2_000));
    writer.open(inputFor('done', 2_000));
    writer.decide('done', { state: 'approved', decidedAt: 2_010, decidedBy: 'alice' });
    writer.open(inputFor('fresh', 2_500));
    reader.open(inputFor('other', 2_900));

    now = 3_000;
    assert.equal(writer.sweepExpired(), 1);
    let records = storedRecords(file);
    assert.deepEqual(
      records.map((record) => record['id']),
      ['old', 'done', 'fresh', 'other'],
    );
    assert.equal(records[0]?.['state'], 'expired');
    assert.equal(records[0]?.['expiredAt'], 3_000);
    assert.equal(records[1]?.['state'], 'approved');
    assert.equal(records[2]?.['state'], 'pending');
    assert.equal(records[3]?.['state'], 'pending');
    assert.equal(writer.get('old')?.state, 'expired');
    assert.equal(reader.get('fresh')?.state, 'pending');

    const before = readFileSync(file, 'utf8');
    assert.equal(writer.sweepExpired(), 0);
    assert.equal(readFileSync(file, 'utf8'), before);

    now = 3_500;
    assert.equal(reader.sweepExpired(), 1);
    records = storedRecords(file);
    assert.equal(records[2]?.['state'], 'expired');
    assert.equal(records[2]?.['expiredAt'], 3_500);
    assert.equal(records[3]?.['state'], 'pending');

    let memoryNow = 10_000;
    const memory = new ExtensionApprovalLedger({ ttlMs: 1_000, now: () => memoryNow });
    memory.open(inputFor('mem-old', 10_000));
    memory.open(inputFor('mem-new', 10_500));
    memory.decide('mem-new', { state: 'approved', decidedAt: 10_510 });
    memoryNow = 11_000;
    assert.equal(memory.sweepExpired(), 1);
    assert.equal(memory.get('mem-old')?.state, 'expired');
    assert.equal(memory.get('mem-new')?.state, 'approved');
    assert.equal(memory.sweepExpired(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sweep leaves pending records intact when the shared document cannot be written', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'approvals.json');
    let now = 1_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => now });
    ledger.open(inputFor('pending', 1_000));
    const before = readFileSync(file, 'utf8');
    const blocker = `${file}.tmp`;
    mkdirSync(blocker);
    now = 2_500;
    assert.throws(() => ledger.sweepExpired(), isCode('E_EXTENSION_APPROVAL_STORE_FAILED'));
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(`${file}.lock`), false);
    rmSync(blocker, { recursive: true, force: true });
    assert.equal(ledger.sweepExpired(), 1);
    assert.equal(storedRecords(file)[0]?.['state'], 'expired');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('approval ledger validates lock options and honours held, stale and unreleasable locks', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'approvals.json');
    const lock = `${file}.lock`;
    const invalid: readonly (readonly [Record<string, unknown>, string])[] = [
      [{ lockTimeoutMs: 0 }, 'extensionApprovals.lockTimeoutMs'],
      [{ lockTimeoutMs: 1.5 }, 'extensionApprovals.lockTimeoutMs'],
      [{ lockTimeoutMs: '5' }, 'extensionApprovals.lockTimeoutMs'],
      [
        { lockTimeoutMs: MAX_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS + 1 },
        'extensionApprovals.lockTimeoutMs',
      ],
      [{ lockStaleMs: 0 }, 'extensionApprovals.lockStaleMs'],
      [{ lockStaleMs: -1 }, 'extensionApprovals.lockStaleMs'],
      [{ lockStaleMs: '5' }, 'extensionApprovals.lockStaleMs'],
      [
        { lockStaleMs: MAX_EXTENSION_APPROVAL_LOCK_STALE_MS + 1 },
        'extensionApprovals.lockStaleMs',
      ],
    ];
    for (const [options, path] of invalid) {
      assert.throws(
        () =>
          new ExtensionApprovalLedger({
            ...options,
            now: () => 10,
          } as unknown as ExtensionApprovalLedgerOptions),
        (error: unknown) => error instanceof ConfigError && error.path === path,
      );
    }
    assert.ok(DEFAULT_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS > 0);
    assert.ok(DEFAULT_EXTENSION_APPROVAL_LOCK_STALE_MS > DEFAULT_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS);

    const ledger = new ExtensionApprovalLedger({
      file,
      now: () => 10,
      lockTimeoutMs: 25,
      lockStaleMs: 5_000,
    });
    writeFileSync(lock, 'held\n');
    assert.throws(
      () => ledger.open(inputFor('x', 1)),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_STORE_FAILED' &&
        typeof error.context?.['lock'] === 'string',
    );
    assert.equal(existsSync(file), false);
    rmSync(lock);
    assert.equal(ledger.open(inputFor('x', 1)).state, 'pending');
    assert.equal(existsSync(lock), false);

    writeFileSync(lock, 'stale\n');
    utimesSync(lock, new Date(0), new Date(0));
    assert.equal(ledger.open(inputFor('y', 2)).state, 'pending');
    assert.equal(existsSync(lock), false);

    symlinkSync(join(dir, 'missing-target'), lock);
    assert.equal(ledger.open(inputFor('z', 3)).state, 'pending');
    assert.equal(existsSync(lock), false);

    mkdirSync(lock);
    utimesSync(lock, new Date(0), new Date(0));
    assert.throws(
      () => ledger.open(inputFor('w', 4)),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_STORE_FAILED' &&
        (error.detail ?? '').includes('could not be removed'),
    );
    rmSync(lock, { recursive: true, force: true });
    assert.equal(ledger.open(inputFor('w', 4)).state, 'pending');

    const longFile = join(dir, 'a'.repeat(251));
    const longLedger = new ExtensionApprovalLedger({ file: longFile, now: () => 10 });
    assert.throws(
      () => longLedger.open(inputFor('v', 5)),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_STORE_FAILED' &&
        typeof error.context?.['lock'] === 'string',
    );

    ledger.list();
    ledger.get('x');
    assert.equal(existsSync(lock), false);

    const regularFile = join(dir, 'not-a-directory');
    writeFileSync(regularFile, 'x');
    assert.throws(
      () =>
        withExtensionLedgerLock(
          {
            file: join(regularFile, 'approvals.json'),
            lockTimeoutMs: 10,
            lockStaleMs: 100,
            errorCode: 'E_EXTENSION_APPROVAL_STORE_FAILED',
            label: 'extension approval ledger',
          },
          () => 1,
        ),
      isCode('E_EXTENSION_APPROVAL_STORE_FAILED'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('approval sweeper validates options, sweeps on demand and on its interval', async () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'approvals.json');
    let now = 1_000;
    const ledger = new ExtensionApprovalLedger({ file, ttlMs: 1_000, now: () => now });
    const invalid: readonly unknown[] = [
      null,
      [],
      { ledger, extra: true },
      { ledger: {} },
      { ledger, intervalMs: 99 },
      { ledger, intervalMs: 1.5 },
      { ledger, intervalMs: MAX_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS + 1 },
      { ledger, onError: 'x' },
    ];
    for (const options of invalid) {
      assert.throws(
        () => new ExtensionApprovalSweeper(options as never),
        (error: unknown) => error instanceof ConfigError,
      );
    }
    const defaults = new ExtensionApprovalSweeper({ ledger });
    assert.equal(defaults.intervalMs, DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS);
    assert.equal(defaults.running, false);
    defaults.stop();

    ledger.open(inputFor('old', 1_000));
    now = 2_500;
    const errors: unknown[] = [];
    const sweeper = new ExtensionApprovalSweeper({
      ledger,
      intervalMs: 100,
      onError: (error: unknown) => {
        errors.push(error);
      },
    });
    assert.equal(sweeper.sweepNow(), 1);
    assert.equal(sweeper.sweepNow(), 0);
    assert.equal(errors.length, 0);
    assert.equal(ledger.get('old')?.state, 'expired');

    writeFileSync(file, '{bad');
    assert.equal(sweeper.sweepNow(), null);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof NovaError);
    assert.equal((errors[0] as NovaError).code, 'E_EXTENSION_APPROVAL_STORE_CORRUPT');
    const silent = new ExtensionApprovalSweeper({ ledger });
    assert.equal(silent.sweepNow(), null);

    writeFileSync(file, JSON.stringify({ schema: EXTENSION_APPROVAL_STORE_SCHEMA, alarmActivity: [], records: [] }));
    ledger.open(inputFor('tick', 2_500));
    now = 4_000;
    const ticking = new ExtensionApprovalSweeper({
      ledger,
      intervalMs: MIN_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS,
    });
    assert.equal(ticking.intervalMs, MIN_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS);
    assert.equal(ticking.running, false);
    ticking.start();
    assert.equal(ticking.running, true);
    ticking.start();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    ticking.stop();
    ticking.stop();
    assert.equal(ticking.running, false);
    const tick = storedRecords(file).find((record) => record['id'] === 'tick');
    assert.equal(tick?.['state'], 'expired');
    assert.equal(tick?.['expiredAt'], 3_500);
    const bounded = new ExtensionApprovalSweeper({
      ledger,
      intervalMs: MAX_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS,
    });
    assert.equal(bounded.intervalMs, MAX_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface sweeps expired approvals through its control handle and stops its sweeper', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'approvals.json');
    const requestedAt = Date.now() - 5_000;
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_APPROVAL_STORE_SCHEMA,        alarmActivity: [],        records: [
          {
            id: 'expired-soon',
            slotId: 'ai',
            action: 'install',
            version: '1.0.0',
            nodeId: 'node-s',
            details: { version: '1.0.0' },
            state: 'pending',
            requestedAt,
            requiredApprovals: 1,
            signatures: [],
          },
        ],
      }),
    );
    const settings: ExtensionLifecycleSettings = {
      nodeId: 'node-s',
      rootDirectory: join(dir, 'root'),
      downloader: {
        download: async () => {
          throw new Error('unused');
        },
      },
      approvals: {
        gate: { authorize: () => ({ decision: 'pending' }) },
        ttlMs: 1_000,
      },
    };
    const surface = new ExtensionLifecycleSurface(settings, join(dir, 'default'), {
      approvalFile: file,
      approvalSweepIntervalMs: DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS,
    });
    assert.equal(surface.approval('expired-soon')?.state, 'expired');
    const swept = surface.sweepExpiredApprovals();
    assert.equal(swept.swept, 1);
    assert.equal(swept.approvals.length, 1);
    assert.equal(swept.approvals[0]?.state, 'expired');
    assert.equal(swept.approvals[0]?.expiredAt, requestedAt + 1_000);
    assert.equal(storedRecords(file)[0]?.['state'], 'expired');
    assert.equal(surface.sweepExpiredApprovals().swept, 0);
    surface.close();
    surface.close();

    const plain = new ExtensionLifecycleSurface(settings, join(dir, 'default-plain'), {
      approvalFile: file,
    });
    plain.close();
    assert.throws(
      () =>
        new ExtensionLifecycleSurface(settings, join(dir, 'default-bad'), {
          approvalFile: file,
          approvalSweepIntervalMs: 99,
        }),
      (error: unknown) => error instanceof ConfigError,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
