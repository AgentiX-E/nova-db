import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  acquireExtensionLedgerLease,
  releaseExtensionLedgerLease,
} from '../src/http/extension-ledger-lease.ts';
import {
  DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEASE_MS,
  MAX_SNAPSHOT_SCHEDULE_RUN_LEASE_MS,
  MIN_SNAPSHOT_SCHEDULE_RUN_LEASE_MS,
  SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY,
  SnapshotScheduleRunLeaseStore,
  defaultSnapshotScheduleRunHolderId,
  parseSnapshotScheduleRunLeaseOptions,
  snapshotScheduleRunLeaseFile,
} from '../src/http/snapshot-schedule-runs.ts';

const HOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

function expectConfigError(fn: () => unknown, path: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.ok(error.message.includes(path), error.message);
    return true;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error('timed out waiting for condition');
}

test('parseSnapshotScheduleRunLeaseOptions resolves defaults and validates every field', () => {
  const defaults = parseSnapshotScheduleRunLeaseOptions(undefined);
  assert.equal(defaults.leaseMs, DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEASE_MS);
  assert.equal(defaults.heartbeatMs, Math.floor(DEFAULT_SNAPSHOT_SCHEDULE_RUN_LEASE_MS / 3));
  assert.match(defaults.holderId, HOLDER_PATTERN);
  assert.ok(defaults.holderId.endsWith(`:${process.pid}`));
  assert.deepEqual(parseSnapshotScheduleRunLeaseOptions({}), defaults);
  const custom = parseSnapshotScheduleRunLeaseOptions({
    leaseMs: 900,
    heartbeatMs: 100,
    holderId: 'node-a',
  });
  assert.deepEqual(custom, { leaseMs: 900, heartbeatMs: 100, holderId: 'node-a' });
  assert.equal(
    parseSnapshotScheduleRunLeaseOptions({ leaseMs: MIN_SNAPSHOT_SCHEDULE_RUN_LEASE_MS }).leaseMs,
    MIN_SNAPSHOT_SCHEDULE_RUN_LEASE_MS,
  );
  assert.equal(
    parseSnapshotScheduleRunLeaseOptions({ leaseMs: MAX_SNAPSHOT_SCHEDULE_RUN_LEASE_MS }).leaseMs,
    MAX_SNAPSHOT_SCHEDULE_RUN_LEASE_MS,
  );
  expectConfigError(() => parseSnapshotScheduleRunLeaseOptions(null), 'snapshotSchedules.runLease');
  expectConfigError(
    () => parseSnapshotScheduleRunLeaseOptions([]),
    'snapshotSchedules.runLease',
  );
  expectConfigError(
    () => parseSnapshotScheduleRunLeaseOptions('fast'),
    'snapshotSchedules.runLease',
  );
  expectConfigError(
    () => parseSnapshotScheduleRunLeaseOptions({ unknown: true }),
    'snapshotSchedules.runLease',
  );
  for (const leaseMs of [
    MIN_SNAPSHOT_SCHEDULE_RUN_LEASE_MS - 1,
    MAX_SNAPSHOT_SCHEDULE_RUN_LEASE_MS + 1,
    150.5,
    '1000',
    null,
  ]) {
    expectConfigError(
      () => parseSnapshotScheduleRunLeaseOptions({ leaseMs }),
      'snapshotSchedules.runLease.leaseMs',
    );
  }
  for (const heartbeatMs of [0, 1000, 1001, 12.5, '10']) {
    expectConfigError(
      () => parseSnapshotScheduleRunLeaseOptions({ leaseMs: 1000, heartbeatMs }),
      'snapshotSchedules.runLease.heartbeatMs',
    );
  }
  for (const holderId of ['', ' leading', 'bad id', 'x'.repeat(129), 5]) {
    expectConfigError(
      () => parseSnapshotScheduleRunLeaseOptions({ holderId }),
      'snapshotSchedules.runLease.holderId',
    );
  }
});

test('default run lease holder id matches the lease pattern and encodes tenants in file names', () => {
  assert.match(defaultSnapshotScheduleRunHolderId(), HOLDER_PATTERN);
  const directory = join('/tmp', SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
  assert.equal(
    snapshotScheduleRunLeaseFile(directory, 'default', 'c1'),
    join(directory, 'c1.default.lease'),
  );
  assert.equal(
    snapshotScheduleRunLeaseFile(directory, 'team/alpha', 'c2'),
    join(directory, 'c2.team%2Falpha.lease'),
  );
});

test('a run lease serialises stores per schedule, shares local claims and fences with a higher token', () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-run-leases-'));
  const directory = join(root, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
  try {
    const first = new SnapshotScheduleRunLeaseStore({
      directory,
      holderId: 'node-a',
      leaseMs: 60_000,
      heartbeatMs: 20_000,
    });
    const second = new SnapshotScheduleRunLeaseStore({
      directory,
      holderId: 'node-b',
      leaseMs: 60_000,
      heartbeatMs: 20_000,
      now: () => Date.now(),
    });
    const claimed = first.acquire('default', 'c1');
    assert.equal(claimed.acquired, true);
    if (!claimed.acquired) return;
    assert.equal(claimed.lease.holderId, 'node-a');
    assert.equal(claimed.lease.token, 1);
    assert.equal(claimed.lease.isLost(), false);
    assert.ok(claimed.lease.expiresAt > Date.now());
    assert.equal(first.heldCount(), 1);

    const blocked = second.acquire('default', 'c1');
    assert.equal(blocked.acquired, false);
    if (blocked.acquired) return;
    assert.equal(blocked.holderId, 'node-a');
    assert.ok(blocked.remainingMs > 0 && blocked.remainingMs <= 60_000);

    const otherSchedule = second.acquire('default', 'c2');
    assert.equal(otherSchedule.acquired, true);
    if (otherSchedule.acquired) otherSchedule.lease.release();
    const otherTenant = second.acquire('beta', 'c1');
    assert.equal(otherTenant.acquired, true);
    if (otherTenant.acquired) otherTenant.lease.release();

    const shared = first.acquire('default', 'c1');
    assert.equal(shared.acquired, true);
    if (!shared.acquired) return;
    assert.equal(shared.lease.token, claimed.lease.token);
    claimed.lease.release();
    assert.equal(first.heldCount(), 1);
    assert.equal(second.acquire('default', 'c1').acquired, false);
    shared.lease.release();
    shared.lease.release();
    assert.equal(first.heldCount(), 0);

    const taken = second.acquire('default', 'c1');
    assert.equal(taken.acquired, true);
    if (!taken.acquired) return;
    assert.equal(taken.lease.token, 2);
    taken.lease.release();
    assert.equal(second.heldCount(), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a heartbeat renews a short run lease until release', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-run-lease-heartbeat-'));
  const directory = join(root, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
  const file = snapshotScheduleRunLeaseFile(directory, 'default', 'c1');
  const readExpiresAt = (): number => {
    try {
      const document = JSON.parse(readFileSync(file, 'utf8')) as {
        holder: { expiresAt: number } | null;
      };
      return document.holder?.expiresAt ?? 0;
    } catch {
      return 0;
    }
  };
  try {
    // The lease is short enough to prove real heartbeats yet long enough that
    // a loaded CI scheduler pausing the event loop cannot expire it.
    const holder = new SnapshotScheduleRunLeaseStore({
      directory,
      holderId: 'node-a',
      leaseMs: 1_200,
      heartbeatMs: 20,
    });
    const peer = new SnapshotScheduleRunLeaseStore({
      directory,
      holderId: 'node-b',
      leaseMs: 1_200,
      heartbeatMs: 20,
    });
    const outcome = holder.acquire('default', 'c1');
    assert.equal(outcome.acquired, true);
    if (!outcome.acquired) return;
    const initialExpiresAt = outcome.lease.expiresAt;
    await waitFor(() => readExpiresAt() > initialExpiresAt + 200, 3_000);
    assert.equal(outcome.lease.isLost(), false);
    const document = JSON.parse(readFileSync(file, 'utf8')) as {
      holder: { id: string; expiresAt: number };
    };
    assert.equal(document.holder.id, 'node-a');
    assert.ok(document.holder.expiresAt > initialExpiresAt);
    const blocked = peer.acquire('default', 'c1');
    assert.equal(blocked.acquired, false);
    outcome.lease.release();
    const taken = peer.acquire('default', 'c1');
    assert.equal(taken.acquired, true);
    if (taken.acquired) {
      assert.equal(taken.lease.token, 2);
      taken.lease.release();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missed renewal marks the claim lost and a stale holder cannot release the new claim', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-run-lease-lost-'));
  const directory = join(root, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
  let nowMs = 1_000_000;
  try {
    const holder = new SnapshotScheduleRunLeaseStore({
      directory,
      holderId: 'node-a',
      leaseMs: 100,
      heartbeatMs: 15,
      now: () => nowMs,
    });
    const outcome = holder.acquire('default', 'c1');
    assert.equal(outcome.acquired, true);
    if (!outcome.acquired) return;
    const file = snapshotScheduleRunLeaseFile(directory, 'default', 'c1');
    nowMs += 200;
    const takeover = acquireExtensionLedgerLease({
      file,
      holderId: 'node-b',
      leaseMs: 60_000,
      now: () => nowMs,
    });
    assert.equal(takeover.acquired, true);
    await waitFor(() => outcome.lease.isLost());
    outcome.lease.release();
    assert.equal(
      (JSON.parse(readFileSync(file, 'utf8')) as { holder: { id: string } }).holder.id,
      'node-b',
    );
    const reacquire = holder.acquire('default', 'c1');
    assert.equal(reacquire.acquired, false);
    if (!reacquire.acquired) assert.equal(reacquire.holderId, 'node-b');
    assert.equal(holder.heldCount(), 0);
    assert.equal(
      releaseExtensionLedgerLease({ file, holderId: 'node-b', token: 2, errorCode: 'E_SNAPSHOT_SCHEDULE_STATE_FAILED' }),
      true,
    );
    const fresh = holder.acquire('default', 'c1');
    assert.equal(fresh.acquired, true);
    if (fresh.acquired) {
      assert.equal(fresh.lease.token, 3);
      fresh.lease.release();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('failed renewals lose the claim and release failures are swallowed while acquire reports them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-run-lease-fault-'));
  const directory = join(root, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
  try {
    const holder = new SnapshotScheduleRunLeaseStore({
      directory,
      holderId: 'node-a',
      leaseMs: 60_000,
      heartbeatMs: 15,
      lockTimeoutMs: 20,
    });
    const outcome = holder.acquire('default', 'c1');
    assert.equal(outcome.acquired, true);
    if (!outcome.acquired) return;
    const file = snapshotScheduleRunLeaseFile(directory, 'default', 'c1');
    const lockPath = `${file}.lock`;
    mkdirSync(lockPath);
    await waitFor(() => outcome.lease.isLost());
    outcome.lease.release();
    rmSync(lockPath, { recursive: true, force: true });
    assert.equal(holder.heldCount(), 0);

    mkdirSync(lockPath);
    assert.throws(
      () => holder.acquire('default', 'c1'),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
    );
    rmSync(lockPath, { recursive: true, force: true });
    const recovered = holder.acquire('default', 'c1');
    assert.equal(recovered.acquired, true);
    if (recovered.acquired) recovered.lease.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a separate process holds a run lease that blocks this process until released', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-run-lease-child-'));
  const directory = join(root, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
  const moduleUrl = new URL('../src/http/snapshot-schedule-runs.ts', import.meta.url).href;
  const script = `
    import { SnapshotScheduleRunLeaseStore } from ${JSON.stringify(moduleUrl)};
    const store = new SnapshotScheduleRunLeaseStore({
      directory: ${JSON.stringify(directory)},
      holderId: 'child-node',
      leaseMs: 30000,
      heartbeatMs: 1000,
    });
    const outcome = store.acquire('default', 'c1');
    if (!outcome.acquired) {
      process.stdout.write('BUSY\\n');
      process.exit(2);
    }
    process.stdout.write('HELD\\n');
    process.stdin.once('data', () => {
      outcome.lease.release();
      process.stdout.write('RELEASED\\n');
      process.exit(0);
    });
  `;
  const child = spawn(
    process.execPath,
    ['--conditions=development', '--input-type=module', '--eval', script],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  try {
    await waitFor(() => stdout.includes('HELD'), 15_000);
    const local = new SnapshotScheduleRunLeaseStore({
      directory,
      holderId: 'parent-node',
      leaseMs: 30_000,
      heartbeatMs: 10_000,
    });
    const blocked = local.acquire('default', 'c1');
    assert.equal(blocked.acquired, false, stderr);
    if (!blocked.acquired) {
      assert.equal(blocked.holderId, 'child-node');
      assert.ok(blocked.remainingMs > 0);
    }
    child.stdin.write('release\n');
    assert.equal(await exited, 0, stderr);
    assert.match(stdout, /RELEASED/);
    const taken = local.acquire('default', 'c1');
    assert.equal(taken.acquired, true);
    if (taken.acquired) {
      assert.equal(taken.lease.token, 2);
      taken.lease.release();
    }
  } finally {
    child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
});
