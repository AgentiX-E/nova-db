import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AWS_CONNECTOR_APPROVAL_FILE } from '../src/http/aws-connector-approvals.ts';
import { AWS_CONNECTOR_REGISTRY_FILE } from '../src/http/aws-connector-registry.ts';
import { WorkbenchAwsStreamSignalWatcher } from '../src/http/workbench-aws-signals.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition was not reached in time');
    await sleep(10);
  }
}

test('aws stream signal watcher publishes plane file changes and ignores noise', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-signals-'));
  const dataDir = join(root, 'data');
  const watcher = new WorkbenchAwsStreamSignalWatcher({ dataDir });
  try {
    assert.equal(watcher.watching, true);
    assert.equal(watcher.subscriberCount, 0);
    assert.equal(watcher.publish(), 0);

    let signals = 0;
    const coalescedAtDelivery: number[] = [];
    const detach = watcher.subscribe((signal) => {
      coalescedAtDelivery.push(signal.coalesced);
      signals += 1;
      signal.release();
    });
    assert.equal(watcher.subscriberCount, 1);

    // Unrelated files in the watched directory never wake subscribers.
    writeFileSync(join(dataDir, 'unrelated.txt'), 'noise', 'utf8');
    await sleep(60);
    assert.equal(signals, 0);

    // An atomic replace of the connector registry wakes the subscriber.
    const registryTemp = join(dataDir, `${AWS_CONNECTOR_REGISTRY_FILE}.tmp`);
    writeFileSync(registryTemp, '{}', 'utf8');
    renameSync(registryTemp, join(dataDir, AWS_CONNECTOR_REGISTRY_FILE));
    await waitFor(() => signals >= 1);
    assert.equal(coalescedAtDelivery[0], 0);

    // The push-approval ledger publishes as well.
    const beforeLedger = signals;
    const ledgerTemp = join(dataDir, `${AWS_CONNECTOR_APPROVAL_FILE}.tmp`);
    writeFileSync(ledgerTemp, '{}', 'utf8');
    renameSync(ledgerTemp, join(dataDir, AWS_CONNECTOR_APPROVAL_FILE));
    await waitFor(() => signals > beforeLedger);

    // Detaching stops delivery even while the watcher stays attached.
    detach();
    assert.equal(watcher.subscriberCount, 0);
    const quiet = signals;
    writeFileSync(join(dataDir, AWS_CONNECTOR_REGISTRY_FILE), '{"changed":true}', 'utf8');
    await sleep(60);
    assert.equal(signals, quiet);
  } finally {
    watcher.close();
    watcher.close();
    assert.equal(watcher.watching, false);
    rmSync(root, { recursive: true, force: true });
  }
});

test('aws stream signal watcher degrades on a blocked path and honours custom files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novadb-wb-aws-signals-blocked-'));
  try {
    const blocked = join(root, 'blocked');
    writeFileSync(blocked, 'file', 'utf8');
    const blockedWatcher = new WorkbenchAwsStreamSignalWatcher({ dataDir: blocked });
    assert.equal(blockedWatcher.watching, false);
    assert.equal(blockedWatcher.publish(), 0);
    let manual = 0;
    const detach = blockedWatcher.subscribe((signal) => {
      manual += 1;
      signal.release();
    });
    assert.equal(blockedWatcher.publish(), 1);
    assert.equal(manual, 1);
    blockedWatcher.close();
    blockedWatcher.close();
    assert.equal(blockedWatcher.watching, false);
    detach();
    assert.equal(blockedWatcher.subscriberCount, 0);
    assert.equal(blockedWatcher.publish(), 0);

    const dataDir = join(root, 'custom');
    const watcher = new WorkbenchAwsStreamSignalWatcher({
      dataDir,
      fileNames: ['custom-state.json'],
    });
    try {
      assert.equal(watcher.watching, true);
      let custom = 0;
      watcher.subscribe((signal) => {
        custom += 1;
        signal.release();
      });
      writeFileSync(join(dataDir, AWS_CONNECTOR_REGISTRY_FILE), '{}', 'utf8');
      await sleep(60);
      assert.equal(custom, 0);
      writeFileSync(join(dataDir, 'custom-state.json'), '{}', 'utf8');
      await waitFor(() => custom >= 1);
    } finally {
      watcher.close();
      assert.equal(watcher.watching, false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
