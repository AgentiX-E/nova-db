import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionRolloutError } from '@agentix-e/db-node/extension';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_ROLLOUT_LOCK_STALE_MS,
  DEFAULT_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS,
  EXTENSION_ROLLOUT_FILE,
  EXTENSION_ROLLOUT_STORE_SCHEMA,
  ExtensionRolloutLedger,
  MAX_EXTENSION_ROLLOUT_LOCK_STALE_MS,
  MAX_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS,
  type ExtensionRolloutLedgerOptions,
} from '../src/http/extension-rollout-ledger.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-extrollout-'));
}

function isNovaCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NovaError && error.code === code;
}

function isRolloutCode(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof ExtensionRolloutError && error.code === code;
}

function readDocument(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

const VALID_VERDICT = {
  slotId: 'ai',
  version: '1.0.0',
  policy: 'all',
  phase: 'collecting',
  nodes: ['a'],
  confirmed: [],
  failed: [],
  missing: ['a'],
  ready: false,
};

test('persists rollouts across instances and promotes once the policy holds', () => {
  const dir = tempDir();
  try {
    const file = join(dir, EXTENSION_ROLLOUT_FILE);
    const ledger = new ExtensionRolloutLedger({ file });
    assert.equal(ledger.file, file);
    assert.equal(existsSync(file), false);
    assert.deepEqual(ledger.list(), []);
    assert.equal(ledger.verdict('ai', '1.0.0'), null);

    const opened = ledger.open({
      slotId: 'ai',
      version: '1.0.0',
      nodes: ['n1', 'n2'],
      policy: 'all',
    });
    assert.equal(opened.phase, 'collecting');
    assert.equal(opened.policy, 'all');
    assert.deepEqual(opened.nodes, ['n1', 'n2']);
    assert.deepEqual(opened.confirmed, []);
    assert.deepEqual(opened.failed, []);
    assert.deepEqual(opened.missing, ['n1', 'n2']);
    assert.equal(opened.ready, false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readDocument(file), {
      schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
      rollouts: [
        {
          slotId: 'ai',
          version: '1.0.0',
          policy: 'all',
          phase: 'collecting',
          nodes: ['n1', 'n2'],
          confirmed: [],
          failed: [],
          missing: ['n1', 'n2'],
          ready: false,
        },
      ],
    });

    const first = ledger.report('ai', '1.0.0', 'n1', true);
    assert.deepEqual(first.confirmed, ['n1']);
    assert.deepEqual(first.missing, ['n2']);
    assert.equal(first.phase, 'collecting');

    const restarted = new ExtensionRolloutLedger({ file });
    const restored = restarted.verdict('ai', '1.0.0');
    assert.ok(restored !== null);
    assert.deepEqual(restored.confirmed, ['n1']);
    assert.deepEqual(restored.missing, ['n2']);
    assert.equal(restored.phase, 'collecting');

    const ready = restarted.report('ai', '1.0.0', 'n2', true);
    assert.equal(ready.phase, 'ready');
    assert.equal(ready.ready, true);
    assert.equal(ledger.verdict('ai', '1.0.0')?.phase, 'ready');

    const promoted = restarted.promote('ai', '1.0.0');
    assert.equal(promoted.phase, 'promoted');
    assert.deepEqual(promoted.confirmed, ['n1', 'n2']);
    assert.equal(promoted.ready, true);
    assert.equal(restarted.promote('ai', '1.0.0').phase, 'promoted');

    const afterPromotion = new ExtensionRolloutLedger({ file });
    const persisted = afterPromotion.verdict('ai', '1.0.0');
    assert.ok(persisted !== null);
    assert.equal(persisted.phase, 'promoted');
    assert.deepEqual(persisted.confirmed, ['n1', 'n2']);
    assert.equal(afterPromotion.list().length, 1);

    const beforeClosed = readDocument(file);
    assert.throws(
      () => restarted.report('ai', '1.0.0', 'n1', true),
      isRolloutCode('E_ROLLOUT_CLOSED'),
    );
    assert.throws(
      () => restarted.fail('ai', '1.0.0', 'too late'),
      isRolloutCode('E_ROLLOUT_CLOSED'),
    );
    assert.deepEqual(readDocument(file), beforeClosed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('persists quorum failures, explicit failures and closes across restarts', () => {
  const dir = tempDir();
  try {
    const file = join(dir, EXTENSION_ROLLOUT_FILE);
    const ledger = new ExtensionRolloutLedger({ file });
    const opened = ledger.open({
      slotId: 'ai',
      version: '2.0.0',
      nodes: ['n1', 'n2', 'n3'],
      policy: 'quorum',
    });
    assert.equal(opened.policy, 'quorum');
    ledger.report('ai', '2.0.0', 'n1', true);
    const withFailure = ledger.report('ai', '2.0.0', 'n2', false, 'load threw');
    assert.equal(withFailure.phase, 'collecting');
    assert.deepEqual(withFailure.confirmed, ['n1']);
    assert.deepEqual(withFailure.failed, [{ nodeId: 'n2', reason: 'load threw' }]);
    assert.deepEqual(withFailure.missing, ['n3']);

    const impossible = ledger.report('ai', '2.0.0', 'n3', false);
    assert.equal(impossible.phase, 'failed');
    assert.equal(impossible.ready, false);
    assert.deepEqual(impossible.failed, [
      { nodeId: 'n2', reason: 'load threw' },
      { nodeId: 'n3' },
    ]);
    assert.equal(impossible.reason, undefined);

    const reopened = new ExtensionRolloutLedger({ file });
    const restored = reopened.verdict('ai', '2.0.0');
    assert.ok(restored !== null);
    assert.equal(restored.phase, 'failed');
    assert.deepEqual(restored.failed, [
      { nodeId: 'n2', reason: 'load threw' },
      { nodeId: 'n3' },
    ]);
    const restoredJson = JSON.stringify(readDocument(file));
    assert.equal(restoredJson.includes('"reason":"load threw"'), true);
    assert.equal(restoredJson.includes('"nodeId":"n3"'), true);
    assert.throws(
      () => reopened.promote('ai', '2.0.0'),
      isRolloutCode('E_ROLLOUT_NOT_READY'),
    );

    reopened.open({ slotId: 'dvs', version: '1.0.0', nodes: ['a', 'b'], policy: 'all' });
    reopened.report('dvs', '1.0.0', 'a', true);
    const aborted = reopened.fail('dvs', '1.0.0', 'operator abort');
    assert.equal(aborted.phase, 'failed');
    assert.equal(aborted.reason, 'operator abort');
    assert.deepEqual(aborted.confirmed, ['a']);
    assert.deepEqual(aborted.missing, ['b']);
    assert.equal(reopened.fail('dvs', '1.0.0', 'operator abort').reason, 'operator abort');

    const abortedAgain = new ExtensionRolloutLedger({ file });
    assert.equal(abortedAgain.verdict('dvs', '1.0.0')?.reason, 'operator abort');

    reopened.open({ slotId: 'gcp', version: '1.0.0', nodes: ['a'] });
    reopened.report('gcp', '1.0.0', 'a', false, 'boom');
    const explicit = reopened.fail('gcp', '1.0.0', 'manual hold');
    assert.equal(explicit.phase, 'failed');
    assert.equal(explicit.reason, 'manual hold');
    const explicitRestored = new ExtensionRolloutLedger({ file });
    assert.equal(explicitRestored.verdict('gcp', '1.0.0')?.reason, 'manual hold');

    reopened.close('gcp', '1.0.0');
    assert.equal(reopened.verdict('gcp', '1.0.0'), null);
    assert.equal(new ExtensionRolloutLedger({ file }).list().length, 2);
    reopened.close('gcp', 'missing-version');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses invalid coordinator calls with the upstream error codes', () => {
  const dir = tempDir();
  try {
    const file = join(dir, EXTENSION_ROLLOUT_FILE);
    const ledger = new ExtensionRolloutLedger({ file });
    assert.throws(
      () => ledger.open({ slotId: 'ai', version: '1.0.0', nodes: [] }),
      isRolloutCode('E_ROLLOUT_INVALID_TARGET'),
    );
    assert.throws(
      () => ledger.open({ slotId: 'ai', version: '1.0.0', nodes: ['a', 'a'] }),
      isRolloutCode('E_ROLLOUT_INVALID_TARGET'),
    );
    assert.equal(existsSync(file), false);

    ledger.open({ slotId: 'ai', version: '1.0.0', nodes: ['a', 'b'] });
    assert.throws(
      () => ledger.open({ slotId: 'ai', version: '1.0.0', nodes: ['a', 'b'] }),
      isRolloutCode('E_ROLLOUT_DUPLICATE'),
    );
    assert.throws(
      () => ledger.report('ai', '9.9.9', 'a', true),
      isRolloutCode('E_ROLLOUT_UNKNOWN'),
    );
    assert.throws(
      () => ledger.report('ai', '1.0.0', 'zz', true),
      isRolloutCode('E_ROLLOUT_NODE_UNKNOWN'),
    );
    assert.throws(
      () => ledger.promote('ai', '1.0.0'),
      isRolloutCode('E_ROLLOUT_NOT_READY'),
    );
    assert.throws(
      () => ledger.fail('ai', '9.9.9', 'reason'),
      isRolloutCode('E_ROLLOUT_UNKNOWN'),
    );
    ledger.report('ai', '1.0.0', 'a', true);
    ledger.report('ai', '1.0.0', 'b', true);
    assert.equal(ledger.promote('ai', '1.0.0').phase, 'promoted');
    const beforeClosed = readDocument(file);
    assert.throws(
      () => ledger.report('ai', '1.0.0', 'a', true),
      isRolloutCode('E_ROLLOUT_CLOSED'),
    );
    assert.throws(
      () => ledger.fail('ai', '1.0.0', 'late'),
      isRolloutCode('E_ROLLOUT_CLOSED'),
    );
    assert.deepEqual(readDocument(file), beforeClosed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails startup on invalid or unreadable rollout documents', () => {
  const dir = tempDir();
  try {
    const write = (name: string, value: unknown): string => {
      const target = join(dir, name);
      writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
      return target;
    };
    const invalid: readonly unknown[] = [
      '{',
      'null',
      [],
      { schema: 2, rollouts: [] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: {} },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [null] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, extra: true }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, slotId: '' }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, slotId: 5 }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, version: 5 }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, version: '' }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, policy: 'majority' }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, phase: 'paused' }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, nodes: [] }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, nodes: 'a' }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, nodes: [''] }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, confirmed: 'a' }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, missing: [7] }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, failed: {} }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, failed: [null] }] },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [{ ...VALID_VERDICT, failed: [{ nodeId: 'a', extra: 1 }] }],
      },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [{ ...VALID_VERDICT, failed: [{ nodeId: 5 }] }],
      },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [{ ...VALID_VERDICT, failed: [{ nodeId: '' }] }],
      },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [{ ...VALID_VERDICT, failed: [{ nodeId: 'a', reason: 5 }] }],
      },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, ready: 'yes' }] },
      { schema: EXTENSION_ROLLOUT_STORE_SCHEMA, rollouts: [{ ...VALID_VERDICT, reason: 5 }] },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [{ ...VALID_VERDICT, nodes: ['a', 'a'], missing: ['a', 'a'] }],
      },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [
          {
            ...VALID_VERDICT,
            phase: 'ready',
            confirmed: ['b'],
            missing: [],
            ready: true,
          },
        ],
      },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [{ ...VALID_VERDICT, phase: 'promoted', missing: ['a'], ready: true }],
      },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [{ ...VALID_VERDICT, confirmed: ['a'], missing: [] }],
      },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [{ ...VALID_VERDICT, phase: 'failed', ready: false }],
      },
      {
        schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
        rollouts: [VALID_VERDICT, VALID_VERDICT],
      },
    ];
    invalid.forEach((document, index) => {
      const file = write(`invalid-${index}.json`, document);
      assert.throws(
        () => new ExtensionRolloutLedger({ file }),
        isNovaCode('E_EXTENSION_ROLLOUT_STORE_CORRUPT'),
        `document ${index} should be rejected`,
      );
    });

    const validFile = write('valid-failed.json', {
      schema: EXTENSION_ROLLOUT_STORE_SCHEMA,
      rollouts: [{ ...VALID_VERDICT, phase: 'failed', reason: 'manual' }],
    });
    const restored = new ExtensionRolloutLedger({ file: validFile });
    assert.equal(restored.verdict('ai', '1.0.0')?.reason, 'manual');

    const asDirectory = join(dir, 'as-directory');
    mkdirSync(asDirectory);
    assert.throws(
      () => new ExtensionRolloutLedger({ file: asDirectory }),
      isNovaCode('E_EXTENSION_ROLLOUT_STORE_FAILED'),
    );

    const missing = join(dir, 'missing.json');
    const empty = new ExtensionRolloutLedger({ file: missing });
    assert.deepEqual(empty.list(), []);
    assert.equal(existsSync(missing), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validates ledger options', () => {
  const dir = tempDir();
  try {
    const file = join(dir, EXTENSION_ROLLOUT_FILE);
    const cases: readonly (readonly [unknown, string])[] = [
      [undefined, 'extensionRollouts'],
      [null, 'extensionRollouts'],
      ['path', 'extensionRollouts'],
      [{}, 'extensionRollouts.file'],
      [{ file: '' }, 'extensionRollouts.file'],
      [{ file: 5 }, 'extensionRollouts.file'],
      [{ file: 'a\0b' }, 'extensionRollouts.file'],
      [{ file, lockTimeoutMs: 0 }, 'extensionRollouts.lockTimeoutMs'],
      [{ file, lockTimeoutMs: 1.5 }, 'extensionRollouts.lockTimeoutMs'],
      [{ file, lockTimeoutMs: '10' }, 'extensionRollouts.lockTimeoutMs'],
      [
        { file, lockTimeoutMs: MAX_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS + 1 },
        'extensionRollouts.lockTimeoutMs',
      ],
      [{ file, lockStaleMs: 0 }, 'extensionRollouts.lockStaleMs'],
      [{ file, lockStaleMs: -1 }, 'extensionRollouts.lockStaleMs'],
      [{ file, lockStaleMs: '5' }, 'extensionRollouts.lockStaleMs'],
      [
        { file, lockStaleMs: MAX_EXTENSION_ROLLOUT_LOCK_STALE_MS + 1 },
        'extensionRollouts.lockStaleMs',
      ],
    ];
    cases.forEach(([options, path]) => {
      assert.throws(
        () => new ExtensionRolloutLedger(options as ExtensionRolloutLedgerOptions),
        (error: unknown) => error instanceof ConfigError && error.path === path,
      );
    });
    assert.ok(DEFAULT_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS > 0);
    assert.ok(DEFAULT_EXTENSION_ROLLOUT_LOCK_STALE_MS > DEFAULT_EXTENSION_ROLLOUT_LOCK_TIMEOUT_MS);

    const boundary = new ExtensionRolloutLedger({
      file,
      lockTimeoutMs: 1,
      lockStaleMs: 1,
    });
    assert.deepEqual(boundary.list(), []);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('leaves the previous document intact when a write fails', () => {
  const dir = tempDir();
  try {
    const file = join(dir, EXTENSION_ROLLOUT_FILE);
    const seed = new ExtensionRolloutLedger({ file });
    seed.open({ slotId: 'ai', version: '1.0.0', nodes: ['a'] });
    const before = readFileSync(file, 'utf8');

    const blocker = `${file}.${process.pid}.0.tmp`;
    mkdirSync(blocker);
    const failing = new ExtensionRolloutLedger({ file });
    assert.throws(
      () => failing.open({ slotId: 'gcp', version: '1.0.0', nodes: ['a'] }),
      isNovaCode('E_EXTENSION_ROLLOUT_STORE_FAILED'),
    );
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(`${file}.lock`), false);

    const reopened = new ExtensionRolloutLedger({ file });
    assert.equal(reopened.verdict('ai', '1.0.0')?.phase, 'collecting');
    assert.equal(reopened.verdict('gcp', '1.0.0'), null);

    rmSync(blocker, { recursive: true, force: true });
    assert.equal(
      failing.open({ slotId: 'gcp', version: '1.0.0', nodes: ['a'] }).phase,
      'collecting',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reports a store failure when the lock path cannot be created', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'a'.repeat(251));
    const ledger = new ExtensionRolloutLedger({ file });
    assert.throws(
      () => ledger.open({ slotId: 'ai', version: '1.0.0', nodes: ['a'] }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_ROLLOUT_STORE_FAILED' &&
        typeof error.context?.['lock'] === 'string',
    );
    assert.equal(existsSync(`${file}.lock`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('waits for a held lock, reclaims stale locks and refuses an unremovable lock', () => {
  const dir = tempDir();
  try {
    const file = join(dir, EXTENSION_ROLLOUT_FILE);
    const lock = `${file}.lock`;
    const ledger = new ExtensionRolloutLedger({ file, lockTimeoutMs: 25, lockStaleMs: 5000 });

    writeFileSync(lock, 'held\n');
    assert.throws(
      () => ledger.open({ slotId: 'ai', version: '1.0.0', nodes: ['a'] }),
      isNovaCode('E_EXTENSION_ROLLOUT_STORE_FAILED'),
    );
    assert.equal(existsSync(file), false);
    rmSync(lock);

    assert.equal(
      ledger.open({ slotId: 'ai', version: '1.0.0', nodes: ['a'] }).phase,
      'collecting',
    );
    assert.equal(readdirSync(dir).includes(`${EXTENSION_ROLLOUT_FILE}.lock`), false);

    writeFileSync(lock, 'stale\n');
    utimesSync(lock, new Date(0), new Date(0));
    assert.equal(
      ledger.open({ slotId: 'gcp', version: '1.0.0', nodes: ['a'] }).phase,
      'collecting',
    );
    assert.equal(readdirSync(dir).includes(`${EXTENSION_ROLLOUT_FILE}.lock`), false);

    symlinkSync(join(dir, 'dangling-target'), lock);
    assert.equal(
      ledger.open({ slotId: 'dvs', version: '1.0.0', nodes: ['a'] }).phase,
      'collecting',
    );
    assert.equal(readdirSync(dir).includes(`${EXTENSION_ROLLOUT_FILE}.lock`), false);

    mkdirSync(lock);
    utimesSync(lock, new Date(0), new Date(0));
    assert.throws(
      () => ledger.open({ slotId: 'mqs', version: '1.0.0', nodes: ['a'] }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_ROLLOUT_STORE_FAILED' &&
        (error.detail ?? '').includes('could not be removed'),
    );
    rmSync(lock, { recursive: true, force: true });

    assert.equal(
      ledger.open({ slotId: 'mqs', version: '1.0.0', nodes: ['a'] }).phase,
      'collecting',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
